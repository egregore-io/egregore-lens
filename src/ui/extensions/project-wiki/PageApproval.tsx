import { useEffect, useState } from "react";
import { Button } from "@/ui/design/primitives";
import {
  approveProjectPage, readProjectPageReview, projectPageRefusalOf,
  type ProjectPageRevision, type ProjectPageReview,
} from "@/ui/extensions/host";

export type PageApprovalStatus =
  | "unavailable"
  | "loading"
  | "ready"
  | "confirm"
  | "saving"
  | "approved"
  | "stale"
  | "failed";

type Props = ProjectPageRevision & {
  blocked: boolean;
  label?: string;
  primary?: boolean;
  onStatusChange?: (status: PageApprovalStatus) => void;
};

function matches(page: ProjectPageRevision, review: ProjectPageReview) {
  return page.project_id === review.project_id && page.kind === review.kind
    && page.slug === review.slug && page.sha256 === review.sha256;
}

// A new scope discards both an old confirmation and any late read or receipt.
export function PageApproval(props: Props) {
  const { project_id, kind, slug, sha256 } = props;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 120) return null;
  if (!["plans", "docs", "reports"].includes(kind) || (kind === "plans" && slug === "index")) return null;
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;
  return <Revision key={JSON.stringify([project_id, kind, slug, sha256, props.blocked])} {...props} />;
}

function Revision({
  blocked,
  project_id,
  kind,
  slug,
  sha256,
  label = "Approve current revision",
  primary = false,
  onStatusChange,
}: Props) {
  const [status, setStatus] = useState<PageApprovalStatus>("loading");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    onStatusChange?.(status);
  }, [onStatusChange, status]);
  function refused(error: unknown) {
    // A renderer hot reload can precede the matching native host update.
    if (/unknown command ['"]?projects\.project_page_review/i.test(String(error))) {
      setStatus("unavailable");
      return;
    }
    const code = projectPageRefusalOf(error)?.code;
    setStatus(code === "not_a_page" ? "unavailable" : code === "page_changed" ? "stale" : "failed");
  }
  useEffect(() => {
    const page = { project_id, kind, slug, sha256 };
    let live = true;
    setStatus("loading");
    void readProjectPageReview(page).then(result => {
      if (live) setStatus(!matches(page, result) ? "stale" : result.approved ? "approved" : "ready");
    }).catch(error => { if (live) refused(error); });
    return () => { live = false; };
  }, [project_id, kind, slug, sha256, retry]);

  async function approve() {
    if (blocked || status !== "confirm") return;
    setStatus("saving");
    const page = { project_id, kind, slug, sha256 };
    try {
      const receipt = await approveProjectPage({ ...page, confirmed: true });
      setStatus(!matches(page, receipt) ? "stale" : receipt.approved ? "approved" : "failed");
    } catch (error) { refused(error); }
  }

  if (status === "loading" || status === "unavailable") return null;
  const id = sha256.slice(0, 8);
  if (status === "approved") return <span role="status">Approved · {id}</span>;
  if (status === "stale") return <span role="alert">Page changed. Reload to review the latest version.</span>;
  if (status === "failed") return <span>Review unavailable. <Button size="sm" onClick={() => setRetry(n => n + 1)}>Retry review</Button></span>;
  if (blocked) return null;
  return status === "ready"
    ? <Button size="sm" variant={primary ? "primary" : undefined} onClick={() => setStatus("confirm")}>{label}</Button>
    : <span>Approve saved revision <code>{id}</code>?{" "}
      <Button size="sm" disabled={status === "saving"} onClick={() => setStatus("ready")}>Cancel</Button>{" "}
      <Button size="sm" variant="primary" disabled={status === "saving"} onClick={approve}>Confirm approval</Button>
    </span>;
}

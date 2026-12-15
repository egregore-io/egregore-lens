import { useEffect, useMemo, useState } from "react";
import { Button } from "@/ui/design/primitives";
import { readProjectPageDiff, type GuideRecord, type CoverageRow } from "@/ui/extensions/host";
import { PageSourcePreview } from "./PageSourcePreview";
import { parsePage } from "./pageFormat/parse";
import { sha256Hex } from "./ProjectPageSource";
import { Evidence } from "./CoverageEvidence";

export async function readPinnedGuide(project_id: string, guide: GuideRecord) {
  const { kind, slug, sha256, commit } = guide;
  if (!commit || !sha256 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error("Missing revision");
  const result = await readProjectPageDiff({ project_id, kind, slug, commit });
  if (result.commit !== commit || result.path !== kind + "/" + slug + ".md" ||
      result.truncated !== false || result.content === null || await sha256Hex(result.content) !== sha256) {
    throw new Error("Unverified revision");
  }
  return result.content;
}

function Passage({ block, text }: { text: string; block: GuideRecord["blocks"][number] }) {
  const [verified, setVerified] = useState<boolean>();
  useEffect(() => {
    let live = true;
    void sha256Hex(text).then(hash => { if (live) setVerified(hash === block.sha256); })
      .catch(() => { if (live) setVerified(false); });
    return () => { live = false; };
  }, [text, block.sha256]);
  if (!verified) return verified === false ? <p>Could not verify this passage.</p> : null;
  return <details>
    <summary>Lines {block.start_line}–{block.end_line} · {block.block_id}</summary>
    <pre>{text}</pre>
    <Evidence items={block.evidence} />
  </details>;
}

export function PinnedGuide({ projectId, guide, row, back }: {
  projectId: string; guide: GuideRecord; row: CoverageRow; back(): void;
}) {
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void readPinnedGuide(projectId, guide).then(content => { if (live) setText(content); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [projectId, guide]);
  const page = useMemo(() => text === undefined ? undefined : parsePage(text).page, [text]);
  const lines = useMemo(() => text?.split(/(?<=\n)|(?<=\r)(?!\n)/), [text]);
  return <div className="nc-coverage">
    <Button size="sm" onClick={back} autoFocus>Back to records</Button>
    <h2>{guide.slug.replaceAll("-", " ")}</h2>
    <small>{row.ticket_ref} · {row.release} · {guide.commit?.slice(0, 8)}</small>
    {failed ? <p role="alert">This saved revision could not be verified.</p> : page && lines ? <>
      <PageSourcePreview page={page} label="Saved guide" />
      {guide.agent && <p>{guide.agent} · {guide.verification_ref}</p>}
      {guide.blocks.length > 0 && <h3>Passage evidence</h3>}
      {guide.blocks.map(block => <Passage key={block.block_id} block={block}
        text={lines.slice(block.start_line - 1, block.end_line).join("").replace(/(?:\r\n|\r|\n)$/, "")} />)}
    </> : <p role="status">Verifying guide…</p>}
  </div>;
}

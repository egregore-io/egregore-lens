// Machines & peer-link pages (Access rows 87–90, 96; owner-only pin over /api/v1/links):
//   1. Machines (This machine, linked machines, pending invitations)
//   2. Invite a machine and Join a machine (centred step pages)
//   3. One machine's page (staged shared threads, remote agents) and Remove machine link
// Strictly honest data only — zero fabricated owner names, key marks, or occupancy.
import "./nexusAccess.css";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  Copy,
  Laptop,
  Mail,
  MailOpen,
  Monitor,
  Network,
  Plus,
  Unlink,
  Unplug,
} from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  isRemoteMember,
  memberShortName,
  remoteNodeOf,
  visibleMembers,
} from "../model";
import { formatSinceTimestamp } from "../machinesDevicesModel";
import {
  classifyAcceptError,
  cleanNexusVersion,
  currentPeerLinksScopeId,
  decodePeerInviteCode,
  formatPeerLinkError,
  formatTimeLeft,
  nexusVersionsDiffer,
  subscribePeerLinksChanged,
  usePeerLinks,
  type PeerInvite,
  type PeerInviteCreateResult,
  type PeerLink,
  type PeerLinkMode,
} from "../linksApi";
import { Identicon } from "../identicon";
import { avatarForMember } from "../store";
import { RemoteMachineMark } from "../shared";
import { GatewayOfflineMark } from "./StatusBanner";
import {
  DetailPage,
  ListRow,
  PageHeader,
  Panel,
  StatePanel,
  StatusPill,
} from "./kit";
import {
  AccessLead,
  AccessTabs,
  BackButton,
  CenteredStepPanel,
  ChoiceLine,
  ConfirmCard,
  countWord,
  InsetBox,
  NodeDiagram,
  type AccessTab,
} from "./access/AccessKit";

const EXPIRY_OPTIONS: ReadonlyArray<{ label: string; ms: number }> = [
  { label: "15 minutes", ms: 15 * 60 * 1000 },
  { label: "1 hour", ms: 60 * 60 * 1000 },
  { label: "24 hours", ms: 24 * 60 * 60 * 1000 },
];

export type PeerLinksPage = "invite" | "accept";

/** page=invite or page=accept from surface params. */
export function peerLinksPageFromParams(
  params: Record<string, unknown> | undefined,
): PeerLinksPage | null {
  return params?.page === "invite" || params?.page === "accept" ? params.page : null;
}

/** "12 minutes", "2 hours", "3 days". */
function expiresInWords(expiresAt: number, now = Date.now()): string {
  const mins = Math.max(1, Math.ceil((expiresAt - now) / 60_000));
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"}`;
  const hours = Math.ceil(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.ceil(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

function modeLabel(mode: PeerLinkMode): string {
  return mode === "talk" ? "Talk only" : "My machine";
}

export function linkStatusInfo(link: Pick<PeerLink, "status" | "rosterSynced">): {
  label: string;
  tone: "good" | "warning" | "danger";
} {
  if (link.status === "connected") {
    return link.rosterSynced
      ? { label: "Connected", tone: "good" }
      : { label: "Syncing", tone: "warning" };
  }
  if (link.status === "connecting") {
    return { label: "Connecting", tone: "warning" };
  }
  if (link.status === "error") {
    return { label: "Error", tone: "danger" };
  }
  return { label: "Disconnected", tone: "warning" };
}

/** DMs waiting for this peer, or 0 when the Gateway reports none. */
function queuedDmCountOf(link: Pick<PeerLink, "queuedDmCount">): number {
  return typeof link.queuedDmCount === "number" && link.queuedDmCount > 0
    ? Math.floor(link.queuedDmCount)
    : 0;
}

function queuedLabel(count: number): string {
  return `${count} queued`;
}

/** The peer's version and ours, plus a quiet warning pill when both are known and differ. */
export function LinkVersionPills({
  link,
  localVersion,
}: {
  link: Pick<PeerLink, "node" | "remoteNexusVersion">;
  localVersion: string | null;
}) {
  const remote = cleanNexusVersion(link.remoteNexusVersion);
  const differs = nexusVersionsDiffer(remote, localVersion);
  return differs ? (
    <StatusPill
      tone="warning"
      data-testid={`nexus-link-version-mismatch-${link.node}`}
      title={`${link.node} runs Nexus ${remote}; this machine runs Nexus ${localVersion}`}
    >
      Version differs
    </StatusPill>
  ) : null;
}

function isInviteActive(invite: PeerInvite, now = Date.now()): boolean {
  return !invite.revokedAt && !invite.consumedAt && invite.expiresAt > now;
}

/** After an invite is used, look for its exact link this long before showing Used unnamed. */
const USED_INVITE_RECONCILE_MS = 60_000;

export function PeerLinksView({
  ui,
  initialNode = null,
  initialPage = null,
  onBack,
  onOpenDevices,
}: {
  ui: NexusUi;
  initialNode?: string | null;
  /** Open Invite a machine or Join a machine first. */
  initialPage?: PeerLinksPage | null;
  onBack: () => void;
  /** Open the Devices view (Devices tab, Remote access tab, This machine…). */
  onOpenDevices?: (page?: string) => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const gatewayUrl = snapshot.status?.connected
    ? snapshot.status.gatewayUrl ?? null
    : null;
  const linksScopeKey = [
    gatewayUrl ?? "",
    snapshot.sourceEpoch ?? 0,
    snapshot.status?.sourceGeneration?.trim() ?? "",
    snapshot.status?.writeAuthenticated === true ? "1" : "0",
    snapshot.status?.localOperatorName?.trim() ?? "",
    ui.store.cacheAuthority ?? "",
  ].join("\0");
  const {
    scopeId,
    localNode,
    localOwnerName,
    localNexusVersion,
    links,
    invites,
    sharedThreadsByNode,
    loading,
    error,
    ready,
    api,
    refresh,
  } = usePeerLinks(ui.ctx.backend, gatewayUrl, linksScopeKey);
  const expectedScopeId = currentPeerLinksScopeId(gatewayUrl, linksScopeKey);
  const scopeReady = Boolean(gatewayUrl) && ready && scopeId === expectedScopeId;

  const allMembers = useMemo(
    () => visibleMembers(snapshot.members),
    [snapshot.members],
  );
  const localAgents = useMemo(
    () =>
      allMembers.filter(
        (member) =>
          !isRemoteMember(member) &&
          member.agent !== "human" &&
          Boolean(member.agentId),
      ),
    [allMembers],
  );
  const channels = snapshot.threads;

  const [selectedNode, setSelectedNode] = useState<string | null>(initialNode);
  const appliedInitialNodeRef = useRef<string | null>(
    initialNode?.trim().toLowerCase() || null,
  );
  useEffect(() => {
    const trimmed = initialNode?.trim() ?? "";
    const normalized = trimmed.toLowerCase() || null;
    if (normalized === appliedInitialNodeRef.current) return;
    appliedInitialNodeRef.current = normalized;
    if (trimmed) setSelectedNode(trimmed);
  }, [initialNode]);
  const [modal, setModal] = useState<
    | null
    | { kind: "add"; tab: "create" | "accept" }
    | { kind: "remove"; node: string }
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Staged thread sharing on a machine's page (Save sharing applies it).
  const [shareDraft, setShareDraft] = useState<{ node: string; shared: Record<string, boolean> } | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // Create invite modal state. Talk is the 0.2.2 default (as `nexus link invite`).
  const [inviteMode, setInviteMode] = useState<PeerLinkMode>("talk");
  const [inviteNode, setInviteNode] = useState("");
  const [inviteExpiryMs, setInviteExpiryMs] = useState<number>(
    EXPIRY_OPTIONS[1]!.ms,
  );
  const [invitePublicUrl, setInvitePublicUrl] = useState("");
  const [createdInvite, setCreatedInvite] =
    useState<PeerInviteCreateResult | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Accept invite modal state (owner-only pin)
  const [acceptManual, setAcceptManual] = useState(false);
  const [acceptCode, setAcceptCode] = useState("");
  const [acceptNode, setAcceptNode] = useState("");
  const [acceptUrl, setAcceptUrl] = useState("");
  const [acceptToken, setAcceptToken] = useState("");
  const [acceptError, setAcceptError] = useState<{
    kind: string;
    message: string;
  } | null>(null);

  const latestScopeIdRef = useRef(expectedScopeId);
  latestScopeIdRef.current = expectedScopeId;
  const mountedScopeIdRef = useRef(expectedScopeId);
  useEffect(() => {
    if (mountedScopeIdRef.current === expectedScopeId) return;
    mountedScopeIdRef.current = expectedScopeId;
    setSelectedNode(null);
    setModal(null);
    setCreatedInvite(null);
    setShareDraft(null);
    setActionError(null);
    setAcceptError(null);
    setBusy(false);
    setInviteMode("talk");
    setInviteNode("");
    setInvitePublicUrl("");
    setCopiedField(null);
    setAcceptManual(false);
    setAcceptCode("");
    setAcceptNode("");
    setAcceptUrl("");
    setAcceptToken("");
  }, [expectedScopeId]);

  useEffect(() => {
    if (error || (!loading && !scopeReady)) {
      setSelectedNode(null);
      setModal(null);
      setCreatedInvite(null);
      setShareDraft(null);
      setBusy(false);
    } else if (
      scopeReady &&
      selectedNode &&
      !links.some((l) => l.node.toLowerCase() === selectedNode.toLowerCase())
    ) {
      setSelectedNode(null);
      setModal((prev) =>
        prev?.kind === "remove" &&
        prev.node.toLowerCase() === selectedNode.toLowerCase()
          ? null
          : prev,
      );
    }
  }, [error, loading, scopeReady, selectedNode, links]);

  const visibleLinks = useMemo(
    () => (scopeReady ? links : []),
    [scopeReady, links],
  );
  const visibleInvites = scopeReady
    ? invites.filter((invite) => isInviteActive(invite))
    : [];
  // The created invite's own receipt (read from the invite list), and the link its redemption
  // created. The Gateway redeems in one transaction: it stamps the receipt with the admitted
  // local node label and consumedAt, and inserts that inbound link with createdAt = consumedAt.
  // Only that exact row names the machine; any other link (another invite's, or a later
  // re-created link with the same label) never does.
  const createdReceipt = scopeReady && createdInvite
    ? invites.find((invite) => invite.inviteId === createdInvite.invite.inviteId)
    : undefined;
  const consumedAt = createdReceipt?.consumedAt ?? null;
  const createdUsed = consumedAt != null;
  const witnessedLink = createdUsed && createdInvite && createdReceipt && createdReceipt.node !== "*"
    ? visibleLinks.find((link) =>
        link.node === createdReceipt.node &&
        link.direction === "inbound" &&
        link.mode === createdInvite.invite.mode &&
        link.createdAt === consumedAt)
    : undefined;
  // Bounded: if the exact link never shows (removed, or an older Gateway), stop looking a
  // while after Lens first saw the used receipt (Lens's own clock, not the Gateway's).
  const usedSeenRef = useRef<{ inviteId: string; at: number } | null>(null);
  if (createdUsed && createdReceipt && usedSeenRef.current?.inviteId !== createdReceipt.inviteId) {
    usedSeenRef.current = { inviteId: createdReceipt.inviteId, at: Date.now() };
  }
  const usedLookupExpired = createdUsed && usedSeenRef.current !== null &&
    Date.now() - usedSeenRef.current.at > USED_INVITE_RECONCILE_MS;
  // Unchanged reads do not re-render; each read re-renders once so the time-based bounds above
  // (the used lookup and an unread receipt's expiry) are re-evaluated for this invite alone.
  const [, setPollRender] = useState(0);
  const resultOpen = Boolean(
    scopeReady && createdInvite && modal?.kind === "add" && modal.tab === "create");
  // An unread receipt (the invite list can fail independently of links) is bounded by the
  // invite's own expiry; it never keeps the view listening by itself.
  const resultUnfinished = resultOpen && !witnessedLink && !usedLookupExpired &&
    (createdReceipt
      ? createdUsed || isInviteActive(createdReceipt)
      : Boolean(createdInvite && createdInvite.invite.expiresAt > Date.now()));
  const awaitingLink = scopeReady && (visibleInvites.length > 0 || resultUnfinished);
  useEffect(() => {
    if (!awaitingLink) return;
    // audit B7: while an invite waits, re-read when the Gateway pushes a peer-links
    // change (members/events, routed onto lens.nexus/link), not on a timer. One read at a
    // time: a change that arrives mid-read re-reads once after it settles.
    let stopped = false;
    let reading = false;
    let again = false;
    const read = async () => {
      if (stopped) return;
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        await refresh();
      } catch {
        // usePeerLinks surfaces its own read errors; the next change reads again.
      }
      reading = false;
      if (stopped) return;
      setPollRender((n) => n + 1);
      if (again) {
        again = false;
        void read();
      }
    };
    const unsubscribe = subscribePeerLinksChanged(() => void read());
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [awaitingLink, refresh]);
  // The time bounds (the used-link lookup, the invites' and the receipt's expiry) are re-checked
  // once at the next one: a single timer, never a read.
  const now = Date.now();
  const deadlines = [
    ...visibleInvites.map((invite) => invite.expiresAt),
    resultOpen && createdUsed && usedSeenRef.current && !usedLookupExpired
      ? usedSeenRef.current.at + USED_INVITE_RECONCILE_MS + 1 : Number.NaN,
    resultUnfinished && !createdUsed
      ? (createdReceipt ? createdReceipt.expiresAt : createdInvite?.invite.expiresAt ?? Number.NaN) : Number.NaN,
  ].filter((at) => Number.isFinite(at) && at > now);
  const nextDeadline = deadlines.length > 0 ? Math.min(...deadlines) : null;
  useEffect(() => {
    if (nextDeadline === null) return;
    const timer = setTimeout(() => setPollRender((n) => n + 1), Math.max(0, nextDeadline - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [nextDeadline]);
  const visibleLocalNode = scopeReady ? localNode : null;
  const visibleLocalOwnerName = scopeReady ? localOwnerName : null;
  const visibleLocalVersion = scopeReady ? cleanNexusVersion(localNexusVersion) : null;
  const visibleSharedThreadsByNode = scopeReady ? sharedThreadsByNode : {};
  const visibleModal = scopeReady ? modal : null;
  const visibleCreatedInvite = scopeReady ? createdInvite : null;

  const selectedLink = useMemo(
    () =>
      scopeReady && selectedNode && visibleLinks.length > 0
        ? visibleLinks.find(
            (l) => l.node.toLowerCase() === selectedNode.toLowerCase(),
          ) ?? null
        : null,
    [scopeReady, selectedNode, visibleLinks],
  );
  const invitePreview = useMemo(
    () => decodePeerInviteCode(acceptCode),
    [acceptCode],
  );

  function openAddModal(tab: "create" | "accept") {
    if (!scopeReady) return;
    setActionError(null);
    setAcceptError(null);
    if (tab === "create") {
      setCreatedInvite(null);
    }
    setModal({ kind: "add", tab });
  }

  function closeModal() {
    setModal(null);
    setAcceptError(null);
  }

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(key);
      setTimeout(() => {
        setCopiedField((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      setActionError("Could not copy to clipboard.");
    }
  }

  async function handleCreateInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!scopeReady) return;
    const capturedScopeId = expectedScopeId;
    const cleanNode = inviteNode.trim().toLowerCase();
    if (!cleanNode && inviteMode === "owner") {
      setActionError("Enter the peer machine name (lowercase slug, e.g. laptop).");
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      const ownerName =
        snapshot.status?.localOperatorName?.trim() ||
        visibleLocalOwnerName?.trim() ||
        undefined;
      const result = await api.createInvite({
        // A Talk invite without a name works for any machine (the CLI's wildcard invite).
        ...(cleanNode ? { node: cleanNode } : {}),
        mode: inviteMode,
        ...(ownerName ? { ownerName } : {}),
        expiresInMs: inviteExpiryMs,
        ...(invitePublicUrl.trim() ? { publicUrl: invitePublicUrl.trim() } : {}),
      });
      if (latestScopeIdRef.current !== capturedScopeId) return;
      if (result.invite.mode === "talk" && !result.inviteCode) {
        // Without a reachable address the Gateway returns only a raw token. A Talk invite is
        // accepted by code alone, so this one is unusable: withdraw it and ask for an address.
        await api.revokeInvite(result.invite.inviteId).catch(() => undefined);
        if (latestScopeIdRef.current !== capturedScopeId) return;
        setActionError(
          "This machine has no address the other machine can reach, so there is no invite code to send. " +
            "Enter a Reachable Gateway URL (for example its Tailscale address) and create the invite again.",
        );
        await refresh();
        return;
      }
      setCreatedInvite(result);
      await refresh();
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setActionError(formatPeerLinkError(err));
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  async function handleAcceptInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!scopeReady) return;
    const capturedScopeId = expectedScopeId;
    setBusy(true);
    setAcceptError(null);
    setActionError(null);
    try {
      const result = acceptManual
        ? await api.acceptInvite({
            node: acceptNode.trim().toLowerCase(),
            url: acceptUrl.trim(),
            token: acceptToken.trim(),
            mode: "owner",
          })
        : await api.acceptInvite({ inviteCode: acceptCode.trim() });
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setAcceptCode("");
      setAcceptNode("");
      setAcceptUrl("");
      setAcceptToken("");
      setModal(null);
      setSelectedNode(result.link.node);
      await Promise.all([refresh(), ui.store.refresh()]);
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setAcceptError(classifyAcceptError(err));
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  async function handleRevokeInvite(inviteId: string) {
    if (!scopeReady) return;
    const capturedScopeId = expectedScopeId;
    setBusy(true);
    setActionError(null);
    try {
      await api.revokeInvite(inviteId);
      if (latestScopeIdRef.current !== capturedScopeId) return;
      if (createdInvite?.invite.inviteId === inviteId) {
        setCreatedInvite(null);
        setModal(null);
      }
      await refresh();
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setActionError(formatPeerLinkError(err));
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  async function handleRemoveLink(node: string) {
    if (!scopeReady) return;
    const capturedScopeId = expectedScopeId;
    setBusy(true);
    setActionError(null);
    try {
      await api.removeLink(node);
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setModal(null);
      if (selectedNode === node) setSelectedNode(null);
      setShareDraft(null);
      setUnlinkOpen(false);
      await Promise.all([refresh(), ui.store.refresh()]);
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setActionError(formatPeerLinkError(err));
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  /** Apply the staged sharing for one machine: share or stop sharing each changed thread. */
  async function handleSaveSharing(node: string, changes: Record<string, boolean>) {
    if (!scopeReady) return;
    const capturedScopeId = expectedScopeId;
    setBusy(true);
    setActionError(null);
    try {
      for (const [threadName, share] of Object.entries(changes)) {
        if (share) await api.shareThread(node, threadName);
        else await api.unshareThread(node, threadName);
        if (latestScopeIdRef.current !== capturedScopeId) return;
      }
      setShareDraft(null);
      await refresh();
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setActionError(formatPeerLinkError(err));
      await refresh().catch(() => undefined);
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  // Deep link: page=invite / page=accept opens once the list is ready.
  const pendingInitialPageRef = useRef(initialPage);
  useEffect(() => {
    const wanted = pendingInitialPageRef.current;
    if (!wanted || !scopeReady) return;
    pendingInitialPageRef.current = null;
    openAddModal(wanted === "invite" ? "create" : "accept");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeReady]);

  const localName = visibleLocalNode?.trim() || "This machine";

  const openTab = (tab: AccessTab) => {
    if (tab === "devices") onOpenDevices?.();
    else if (tab === "reach") onOpenDevices?.("reach");
    else {
      setModal(null);
      setSelectedNode(null);
      setShareDraft(null);
      setUnlinkOpen(false);
    }
  };

  const frame = (body: ReactNode, opts: { testId: string; width?: "wide" | "narrow" }) => (
    <DetailPage width={opts.width} className="nx-ax-page" data-testid={opts.testId}>
      {snapshot.gatewayOffline && (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      )}
      {body}
    </DetailPage>
  );

  const errorNote = (message: string | null, testId: string) =>
    message ? (
      <p className="nx-ax-err" role="alert" data-testid={testId}>
        {message}
      </p>
    ) : null;

  const pendingInvites = visibleInvites.filter(
    (invite) => invite.inviteId !== visibleCreatedInvite?.invite.inviteId,
  );

  // ── Invite a machine (89) ─────────────────────────────────────────────────
  if (scopeReady && visibleModal?.kind === "add" && visibleModal.tab === "create") {
    const created = visibleCreatedInvite;
    return frame(
      <CenteredStepPanel
        testId="nexus-links-invite-page"
        step={created ? "created" : "form"}
        icon={<Network size={25} />}
        title="Invite a machine"
        note="Send a single-use invitation to the owner of the other Gateway."
        footer={
          created ? null : (
            <>
              <Button variant="default" onClick={closeModal}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={busy || (inviteMode === "owner" && !inviteNode.trim())}
                data-testid="nexus-links-create-submit"
                onClick={(event) => void handleCreateInvite(event)}
              >
                {busy ? "Creating…" : "Create invite"}
              </Button>
            </>
          )
        }
      >
        {created ? (
          <InsetBox testId="nexus-links-created-invite">
            {created.inviteCode ? (
              <p>
                Send this to the other machine ({modeLabel(created.invite.mode)}). It works once
                and expires in {expiresInWords(created.invite.expiresAt)}. On that machine, open
                Join a machine and paste it.
              </p>
            ) : (
              <p data-testid="nexus-links-manual-token-help">
                This is a pairing token, not an invite code. It works once and expires in{" "}
                {expiresInWords(created.invite.expiresAt)}. On the other machine, open Join a
                machine, choose Use a pairing token, and enter this machine&apos;s name
                {visibleLocalNode ? ` (${visibleLocalNode})` : ""}, its Gateway URL and this
                token.
              </p>
            )}
            <span
              className="nx-ax-code"
              data-testid={created.inviteCode ? "nexus-links-invite-code" : "nexus-links-invite-token"}
            >
              {created.inviteCode ?? created.token}
            </span>
            <p role="status" data-testid={createdUsed ? "nexus-links-invite-used" : undefined}>
              {createdUsed ? (
                <>
                  Used.{" "}
                  {witnessedLink ? (
                    <>
                      <b>{witnessedLink.node}</b> is now in the Machines list.
                    </>
                  ) : usedLookupExpired ? null : (
                    "Waiting for the new machine to show in the Machines list."
                  )}
                </>
              ) : (
                "Waiting for it to be used. You can leave this page; the invite stays under Pending invitations until it is used, expires, or you cancel it."
              )}
            </p>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void copyText("created", created.inviteCode ?? created.token)}
            >
              {copiedField === "created" ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copiedField === "created" ? "Copied" : "Copy"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              data-testid="nexus-links-modal-cancel-invite"
              onClick={() => void handleRevokeInvite(created.invite.inviteId)}
            >
              Cancel invite
            </Button>
            <Button variant="default" size="sm" onClick={closeModal}>
              Done
            </Button>
          </InsetBox>
        ) : (
          <form
            className="nx-stack"
            data-testid="nexus-links-create-form"
            onSubmit={(event) => void handleCreateInvite(event)}
          >
            <label className="nx-ax-field">
              Link type
              <Select
                value={inviteMode}
                data-testid="nexus-links-invite-mode"
                onChange={(event) => setInviteMode(event.currentTarget.value as PeerLinkMode)}
              >
                <option value="talk">{modeLabel("talk")}</option>
                <option value="owner">{modeLabel("owner")}</option>
              </Select>
            </label>
            <p className="nx-ax-note">
              {inviteMode === "owner"
                ? "Your own machines share everything with each other: agents, threads, and permission prompts."
                : "Agents on both machines can message each other and share channels. Each machine keeps its own sessions and settings."}
            </p>
            {inviteMode === "owner" ? (
              <label className="nx-ax-field">
                Machine name
                <Input
                  value={inviteNode}
                  placeholder="e.g. laptop"
                  required
                  data-testid="nexus-links-invite-node"
                  onChange={(event) => setInviteNode(event.target.value)}
                />
              </label>
            ) : null}
            <label className="nx-ax-field">
              Expires after
              <Select
                value={String(inviteExpiryMs)}
                aria-label="Invite expiry"
                onChange={(event) => setInviteExpiryMs(Number(event.currentTarget.value))}
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.ms} value={String(opt.ms)}>
                    {opt.label}
                  </option>
                ))}
              </Select>
            </label>
            <label className="nx-ax-field">
              Reachable Gateway URL (optional)
              <Input
                value={invitePublicUrl}
                placeholder="https://"
                onChange={(event) => setInvitePublicUrl(event.target.value)}
              />
            </label>
            {errorNote(actionError, "nexus-links-action-error")}
          </form>
        )}
        {created ? null : (
          <Button variant="default" onClick={() => openAddModal("accept")}>
            I have an invite
          </Button>
        )}
        {pendingInvites.length > 0 ? (
          <div data-testid="nexus-links-pending-invites">
            <div className="nx-page-eyebrow">Pending invitations</div>
            {pendingInvites.map((invite) => (
              <ListRow
                key={invite.inviteId}
                testId={`nexus-link-invite-${invite.inviteId}`}
                leading={<Mail size={18} aria-hidden="true" />}
                title={invite.node === "*" ? `${modeLabel(invite.mode)} invite` : `Invite for ${invite.node}`}
                subtitle={`Expires in ${expiresInWords(invite.expiresAt)} · single use`}
                trailing={
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    data-testid={`nexus-link-revoke-invite-${invite.inviteId}`}
                    onClick={() => void handleRevokeInvite(invite.inviteId)}
                  >
                    Cancel
                  </Button>
                }
              />
            ))}
          </div>
        ) : null}
      </CenteredStepPanel>,
      { testId: "nexus-links-view", width: "narrow" },
    );
  }

  // ── Join a machine (90) ───────────────────────────────────────────────────
  if (scopeReady && visibleModal?.kind === "add" && visibleModal.tab === "accept") {
    const manual = acceptManual;
    const canSubmitAccept = manual
      ? Boolean(acceptNode.trim() && acceptUrl.trim() && acceptToken.trim().length >= 16)
      : invitePreview.status === "valid";
    const preview = invitePreview.status === "valid" ? invitePreview.preview : null;
    return frame(
      <CenteredStepPanel
        testId="nexus-links-accept-page"
        icon={<MailOpen size={25} />}
        title="Join a machine"
        note="Paste the invitation issued by the other Gateway."
        footer={
          <>
            <Button variant="default" onClick={closeModal}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy || !canSubmitAccept}
              data-testid="nexus-links-accept-submit"
              onClick={(event) => void handleAcceptInvite(event)}
            >
              {busy ? "Linking…" : "Link machine"}
            </Button>
          </>
        }
      >
        <form
          className="nx-stack"
          data-testid="nexus-links-accept-form"
          onSubmit={(event) => void handleAcceptInvite(event)}
        >
          {manual ? null : (
            <label className="nx-ax-field">
              Invitation
              <Input
                value={acceptCode}
                placeholder="nxinvite_…"
                spellCheck={false}
                data-testid="nexus-links-accept-code-input"
                onChange={(event) => {
                  setAcceptCode(event.target.value);
                  setAcceptError(null);
                }}
              />
            </label>
          )}
          <Button
            variant="default"
            type="button"
            aria-expanded={manual}
            onClick={() => {
              setAcceptManual((prev) => !prev);
              setAcceptError(null);
            }}
          >
            {manual ? "Use an invitation instead" : "Use a pairing token"}
          </Button>
          {manual ? (
            <InsetBox>
              <div className="nx-stack">
                <label className="nx-ax-field">
                  Machine name
                  <Input
                    value={acceptNode}
                    placeholder="e.g. workstation"
                    required
                    onChange={(event) => setAcceptNode(event.target.value)}
                  />
                </label>
                <label className="nx-ax-field">
                  Gateway URL
                  <Input
                    value={acceptUrl}
                    placeholder="https://"
                    required
                    onChange={(event) => setAcceptUrl(event.target.value)}
                  />
                </label>
                <label className="nx-ax-field">
                  Pairing token
                  <Input
                    type="password"
                    value={acceptToken}
                    placeholder="nxinv_… or nxlink_…"
                    required
                    onChange={(event) => setAcceptToken(event.target.value)}
                  />
                </label>
              </div>
            </InsetBox>
          ) : null}
        </form>
        {!manual && preview ? (
          <div data-testid="nexus-links-accept-preview">
            <ListRow
              leading={<Monitor size={18} aria-hidden="true" />}
              title={preview.node}
              subtitle={[
                "Review before linking",
                preview.owner ? preview.owner : null,
                modeLabel(preview.mode),
                preview.expiresAt ? formatTimeLeft(preview.expiresAt) : null,
                preview.fingerprint ? `key mark ${preview.fingerprint}` : null,
                preview.url,
              ]
                .filter(Boolean)
                .join(" · ")}
              trailing={<StatusPill tone="good">Available</StatusPill>}
            />
            <p className="nx-ax-note">
              {preview.mode === "owner"
                ? "Both machines share agents, threads, and permission prompts."
                : "Agents on both machines can message each other; each machine keeps its own sessions."}
            </p>
          </div>
        ) : null}
        {!manual && invitePreview.status === "expired"
          ? errorNote(invitePreview.message, "nexus-links-accept-preview-expired")
          : null}
        {!manual && invitePreview.status === "malformed"
          ? errorNote(invitePreview.message, "nexus-links-accept-preview-malformed")
          : null}
        {errorNote(acceptError?.message ?? null, "nexus-links-accept-error")}
      </CenteredStepPanel>,
      { testId: "nexus-links-view", width: "narrow" },
    );
  }

  // ── Remove machine link (96) ──────────────────────────────────────────────
  if (
    scopeReady &&
    visibleModal?.kind === "remove" &&
    visibleLinks.some((link) => link.node === visibleModal.node)
  ) {
    const node = visibleModal.node;
    return frame(
      <>
        <PageHeader
          before={<BackButton label="Machine details" onClick={closeModal} />}
          title="Remove machine link"
          subtitle="Review which connection will end."
        />
        <ConfirmCard
          testId={`nexus-link-remove-page-${node}`}
          icon={<Unplug size={24} />}
          title={`Disconnect ${localName} from ${node}?`}
          body={`Agents on ${node} will disappear from this rail. To reconnect later, send a new invitation.`}
          actions={
            <>
              <Button variant="default" onClick={closeModal}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={busy}
                data-testid={`nexus-link-confirm-remove-${node}`}
                onClick={() => void handleRemoveLink(node)}
              >
                {busy ? "Removing…" : "Remove link"}
              </Button>
            </>
          }
        />
        {errorNote(actionError, "nexus-links-action-error")}
      </>,
      { testId: `nexus-machine-remove-${node}`, width: "narrow" },
    );
  }

  // ── One machine (88) ──────────────────────────────────────────────────────
  if (scopeReady && selectedLink) {
    const node = selectedLink.node;
    const savedShared = new Set(
      (visibleSharedThreadsByNode[node] ?? []).map((t) => t.threadName),
    );
    const draft = shareDraft?.node === node ? shareDraft.shared : {};
    const isShared = (name: string) => (name in draft ? draft[name]! : savedShared.has(name));
    const changes = Object.fromEntries(
      Object.entries(draft).filter(([name, share]) => share !== savedShared.has(name)),
    );
    const peerSharedAgents = allMembers.filter((member) => remoteNodeOf(member) === node);
    const isUnreachable =
      selectedLink.status === "disconnected" || selectedLink.status === "error";
    const detailStatus = linkStatusInfo(selectedLink);
    const detailQueued = queuedDmCountOf(selectedLink);
    const remoteVersion = cleanNexusVersion(selectedLink.remoteNexusVersion);
    const versionsDiffer = nexusVersionsDiffer(remoteVersion, visibleLocalVersion);
    const waitingFor = selectedLink.ownerName?.trim()
      ? `${selectedLink.ownerName.trim()}'s machine`
      : node;
    const unreachableSince = isUnreachable
      ? formatSinceTimestamp(
          selectedLink.lastDisconnectedAt ?? selectedLink.lastConnectedAt,
          Date.now(),
        )
      : null;
    return frame(
      <>
        <PageHeader
          eyebrow="Access"
          title={node}
          subtitle={`Choose what this machine shares with ${node}.`}
        />
        <AccessTabs value="machines" onChange={openTab} reselectable />
        {isUnreachable ? (
          <InsetBox role="status" testId="nexus-machine-unreachable-note">
            <p>
              {unreachableSince
                ? `Can't be reached since ${unreachableSince}.`
                : `Can't reach ${node}.`}{" "}
              Lens keeps trying. What you share stays as set and applies again when it is back.
              {detailQueued > 0
                ? ` ${detailQueued === 1 ? "One message is" : `${detailQueued} messages are`} waiting for ${waitingFor} and will send when it reconnects.`
                : ""}
            </p>
          </InsetBox>
        ) : null}
        {errorNote(actionError, "nexus-links-action-error")}
        <Panel title="Connection" data-testid={`nexus-machine-connection-${node}`}>
          <ListRow
            testId={`nexus-machine-connection-status-${node}`}
            title="Status"
            subtitle={
              selectedLink.status === "error" && selectedLink.lastError?.trim()
                ? selectedLink.lastError.trim()
                : undefined
            }
            trailing={
              <>
                {detailQueued > 0 ? (
                  <StatusPill data-testid={`nexus-machine-queued-${node}`}>
                    {queuedLabel(detailQueued)}
                  </StatusPill>
                ) : null}
                <StatusPill tone={detailStatus.tone} data-testid={`nexus-machine-status-${node}`}>
                  {detailStatus.label}
                </StatusPill>
              </>
            }
          />
          <ListRow
            testId={`nexus-machine-version-remote-${node}`}
            title={`Nexus on ${node}`}
            trailing={
              <>
                {versionsDiffer ? (
                  <StatusPill tone="warning" data-testid={`nexus-link-version-mismatch-${node}`}>
                    Version differs
                  </StatusPill>
                ) : null}
                <span className="nx-link-version" data-testid={`nexus-machine-remote-version-${node}`}>
                  {remoteVersion ?? "unknown"}
                </span>
              </>
            }
          />
          <ListRow
            testId={`nexus-machine-version-local-${node}`}
            title="Nexus on this machine"
            trailing={
              <span className="nx-link-version" data-testid={`nexus-machine-local-version-${node}`}>
                {visibleLocalVersion ?? "unknown"}
              </span>
            }
          />
          {versionsDiffer ? (
            <p className="nx-panel-note" data-testid={`nexus-machine-version-note-${node}`}>
              {node} runs Nexus {remoteVersion}; this machine runs Nexus {visibleLocalVersion}. If
              this link misbehaves, update the older one first.
            </p>
          ) : null}
        </Panel>
        <div className="nx-split" data-testid={`nexus-machine-detail-${node}`}>
          <Panel title="Shared threads" data-testid="nexus-machine-thread-grants">
            {channels.length === 0 ? (
              <p className="nx-panel-note">No channels on this machine yet.</p>
            ) : (
              channels.map((thread) => (
                <ChoiceLine
                  key={thread.name}
                  type="checkbox"
                  testId={`nexus-link-thread-${thread.name}`}
                  title={`# ${thread.name}`}
                  description={`${thread.members.length} member${thread.members.length === 1 ? "" : "s"}`}
                  checked={isShared(thread.name)}
                  disabled={busy}
                  onChange={(on) =>
                    setShareDraft((prev) => ({
                      node,
                      shared: { ...(prev?.node === node ? prev.shared : {}), [thread.name]: on },
                    }))
                  }
                />
              ))
            )}
            {channels.length > 0 ? (
              <Button
                variant="default"
                className="nx-ax-panel-action"
                disabled={busy || Object.keys(changes).length === 0}
                data-testid="nexus-link-save-sharing"
                onClick={() => void handleSaveSharing(node, changes)}
              >
                {busy ? "Saving…" : "Save sharing"}
              </Button>
            ) : null}
          </Panel>
          <Panel title="Remote agents">
            {peerSharedAgents.length === 0 ? (
              <p className="nx-panel-note">
                No remote agents projected from {node} right now.
              </p>
            ) : (
              peerSharedAgents.map((agent) => (
                <ListRow
                  key={`${agent.agentId ?? agent.sessionId}:${agent.name}`}
                  leading={
                    <span className="nx-agent-av nx-remote-av-wrap">
                      <Identicon name={avatarForMember(agent, snapshot.avatars).seed} />
                      <RemoteMachineMark node={node} />
                    </span>
                  }
                  title={memberShortName(agent)}
                  subtitle={`Running on ${node}`}
                  trailing={
                    <Button
                      variant="default"
                      onClick={() =>
                        ui.openConversation(
                          selectedLink.mode === "owner" ? "session" : "dm",
                          agent.name,
                          agent.agentId && agent.sessionId
                            ? {
                                agentId: agent.agentId,
                                sessionId: agent.sessionId,
                                ...(gatewayUrl ? { gatewayUrl } : {}),
                                node,
                              }
                            : undefined,
                        )
                      }
                    >
                      Open
                    </Button>
                  }
                />
              ))
            )}
            <Button
              variant="default"
              className="nx-ax-panel-action"
              aria-expanded={unlinkOpen}
              data-testid={`nexus-link-remove-${node}`}
              onClick={() => setUnlinkOpen((open) => !open)}
            >
              <Unlink size={16} aria-hidden="true" />
              Remove link
            </Button>
            {unlinkOpen ? (
              <InsetBox testId={`nexus-link-unlink-${node}`}>
                <p>Stop sharing with {node}?</p>
                <Button
                  variant="default"
                  data-testid={`nexus-link-open-remove-${node}`}
                  onClick={() => setModal({ kind: "remove", node })}
                >
                  Remove link
                </Button>
              </InsetBox>
            ) : null}
          </Panel>
        </div>
      </>,
      { testId: "nexus-links-view" },
    );
  }

  // ── Machines (87) ─────────────────────────────────────────────────────────
  const featured =
    visibleLinks.find((link) => link.status === "connected") ?? visibleLinks[0] ?? null;
  const machineCount = 1 + visibleLinks.length;
  const sharedCount = (node: string) => (visibleSharedThreadsByNode[node] ?? []).length;
  const leadBody = !featured
    ? "No linked machines yet. Invite a machine to share selected channels and reach its agents."
    : visibleLinks.length === 1
      ? `${countWord(featured.remoteAgentCount, true)} agent${featured.remoteAgentCount === 1 ? "" : "s"} and ${countWord(sharedCount(featured.node))} shared channel${sharedCount(featured.node) === 1 ? "" : "s"} are reachable on ${featured.node}.`
      : `${countWord(
          visibleLinks.reduce((sum, link) => sum + link.remoteAgentCount, 0),
          true,
        )} agents are reachable across ${countWord(visibleLinks.length)} linked machines.`;

  return frame(
    <>
      <PageHeader
        before={<BackButton label="Nexus" onClick={onBack} />}
        eyebrow="Access"
        title="Machines"
        subtitle="Link Gateways to share selected channels and reach remote agents."
        actions={
          scopeReady ? (
            <>
              <Button
                variant="default"
                data-testid="nexus-links-open-accept"
                disabled={!gatewayUrl}
                onClick={() => openAddModal("accept")}
              >
                I have an invite
              </Button>
              <Button
                variant="primary"
                data-testid="nexus-links-open-add"
                disabled={!gatewayUrl}
                onClick={() => openAddModal("create")}
              >
                <Plus size={16} aria-hidden="true" />
                Add a machine
              </Button>
            </>
          ) : null
        }
      />
      <AccessTabs value="machines" onChange={openTab} />
      {error ? (
        <StatePanel
          tone="error"
          data-testid="nexus-links-error"
          title="Couldn't load machines"
          body={error}
          actions={
            <Button variant="default" disabled={loading} onClick={() => void refresh()}>
              Try again
            </Button>
          }
        />
      ) : null}
      {errorNote(actionError, "nexus-links-action-error")}
      {scopeReady ? (
        <AccessLead
          testId="nexus-links-lead"
          eyebrow={
            featured ? `${countWord(machineCount, true)} machines` : "This machine"
          }
          title={
            featured
              ? visibleLinks.length === 1
                ? `${localName} ↔ ${featured.node}`
                : `${localName} ↔ ${countWord(visibleLinks.length)} machines`
              : localName
          }
          body={leadBody}
          action={
            featured && visibleLinks.length === 1 ? (
              <Button
                variant="default"
                data-testid="nexus-links-open-featured"
                onClick={() => {
                  setActionError(null);
                  setShareDraft(null);
                  setUnlinkOpen(false);
                  setSelectedNode(featured.node);
                }}
              >
                Open {featured.node}
              </Button>
            ) : undefined
          }
          diagram={
            <NodeDiagram
              live={Boolean(featured && featured.status === "connected")}
              nodes={[
                <Laptop key="local" size={24} />,
                <Network key="link" size={24} />,
                <Monitor key="peer" size={24} />,
              ]}
            />
          }
        />
      ) : null}
      <Panel title="Your machines" data-testid="nexus-links-list">
        {visibleLocalNode ? (
          <ListRow
            testId="nexus-links-local-node"
            leading={<Monitor size={18} aria-hidden="true" />}
            title={visibleLocalNode}
            subtitle={`This machine · ${localAgents.length} ${localAgents.length === 1 ? "agent" : "agents"} · Nexus ${visibleLocalVersion ?? "unknown"}`}
            trailing={<StatusPill>Local</StatusPill>}
            onClick={onOpenDevices ? () => onOpenDevices("machine") : undefined}
          />
        ) : null}
        {loading && visibleLinks.length === 0 ? (
          <StatePanel tone="loading" title="Loading linked machines…" />
        ) : null}
        {scopeReady && !loading && visibleLinks.length === 0 && visibleInvites.length === 0 ? (
          <StatePanel
            data-testid="nexus-links-empty"
            title="No linked machines yet"
            body="Use Add a machine to create an invite, or I have an invite to paste one you received."
          />
        ) : null}
        {visibleLinks.map((link) => {
          const status = linkStatusInfo(link);
          const shared = sharedCount(link.node);
          const queued = queuedDmCountOf(link);
          const remoteVersion = cleanNexusVersion(link.remoteNexusVersion);
          return (
            <ListRow
              key={link.node}
              testId={`nexus-link-card-${link.node}`}
              data-status={link.status}
              onClick={() => {
                if (!scopeReady) return;
                setActionError(null);
                setShareDraft(null);
                setUnlinkOpen(false);
                setSelectedNode(link.node);
              }}
              leading={<Monitor size={18} aria-hidden="true" />}
              title={link.node}
              subtitle={`${link.ownerName?.trim() ? `${link.ownerName.trim()} · ` : ""}${link.remoteAgentCount} ${link.remoteAgentCount === 1 ? "agent" : "agents"} · ${shared} ${shared === 1 ? "channel" : "channels"} · ${modeLabel(link.mode)} · Nexus ${remoteVersion ?? "unknown"}`}
              trailing={
                <>
                  <LinkVersionPills link={link} localVersion={visibleLocalVersion} />
                  {queued > 0 ? (
                    <StatusPill data-testid={`nexus-link-queued-${link.node}`}>
                      {queuedLabel(queued)}
                    </StatusPill>
                  ) : null}
                  <StatusPill tone={status.tone} data-testid={`nexus-link-status-${link.node}`}>
                    {status.label}
                  </StatusPill>
                </>
              }
            />
          );
        })}
        {visibleInvites.length > 0 ? (
          <ListRow
            testId="nexus-links-pending-row"
            leading={<Mail size={18} aria-hidden="true" />}
            title="Pending invitations"
            subtitle={
              visibleInvites.length === 1
                ? `One invite expires in ${expiresInWords(visibleInvites[0]!.expiresAt)}`
                : `${countWord(visibleInvites.length, true)} invites · the next expires in ${expiresInWords(Math.min(...visibleInvites.map((invite) => invite.expiresAt)))}`
            }
            chevron
            onClick={() => openAddModal("create")}
          />
        ) : null}
      </Panel>
    </>,
    { testId: "nexus-links-view" },
  );
}

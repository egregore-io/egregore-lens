// Machines & peer-link management UI (owner-only pin over /api/v1/links).
// Covers:
//   1. Machines list page (This machine, linked machines, active unused invites)
//   2. Two-tab "Add a machine" modal (Invite a machine / I have an invite with client-side preview)
//   3. One machine's page (shared threads toggle with Undo, what the peer shares with you, Remove link modal)
// Strictly honest data only — zero fabricated owner names, key marks, or occupancy.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Clock, Copy, Hash, Monitor, Plus, RefreshCw } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import {
  isRemoteMember,
  memberShortName,
  remoteNodeOf,
  visibleMembers,
} from "../model";
import {
  classifyAcceptError,
  currentPeerLinksScopeId,
  decodePeerInviteCode,
  formatPeerLinkError,
  formatRelativeSeen,
  formatTimeLeft,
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

const EXPIRY_OPTIONS: ReadonlyArray<{ label: string; ms: number }> = [
  { label: "15 min", ms: 15 * 60 * 1000 },
  { label: "1 hour", ms: 60 * 60 * 1000 },
  { label: "24 hours", ms: 24 * 60 * 60 * 1000 },
];

type UndoRecord = {
  label: string;
  restore: () => Promise<void>;
};

function modeLabel(mode: PeerLinkMode): string {
  return mode === "talk" ? "Talk only" : "My machine";
}

function linkStatusInfo(link: PeerLink): {
  label: string;
  tone: "linked" | "warn" | "bad";
} {
  if (link.status === "connected") {
    return {
      label: link.rosterSynced ? "Linked" : "Syncing",
      tone: "linked",
    };
  }
  if (link.status === "connecting") {
    return { label: "Connecting", tone: "warn" };
  }
  return { label: "Unreachable", tone: "warn" };
}

function displayKeyMark(link: Pick<PeerLink, "fingerprint" | "remoteNodeId">): string | null {
  const fp = link.fingerprint?.trim();
  if (fp) return fp;
  return shortKeyMark(link.remoteNodeId);
}

function shortKeyMark(remoteNodeId: string | null | undefined): string | null {
  const clean = remoteNodeId?.trim();
  if (!clean) return null;
  const alnum = clean.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  if (alnum.length >= 8) {
    return `${alnum.slice(0, 4)}·${alnum.slice(4, 8)}`;
  }
  return clean.slice(0, 12);
}

function isInviteActive(invite: PeerInvite, now = Date.now()): boolean {
  return !invite.revokedAt && !invite.consumedAt && invite.expiresAt > now;
}

/** After an invite is used, look for its exact link this long before showing Used unnamed. */
const USED_INVITE_RECONCILE_MS = 60_000;

export function PeerLinksView({
  ui,
  initialNode = null,
  onBack,
  onOpenDevices,
}: {
  ui: NexusUi;
  initialNode?: string | null;
  onBack: () => void;
  onOpenDevices?: () => void;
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
    localFingerprint,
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
  const [modal, setModal] = useState<
    | null
    | { kind: "add"; tab: "create" | "accept" }
    | { kind: "remove"; node: string }
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [undo, setUndo] = useState<UndoRecord | null>(null);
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
    setUndo(null);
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
      setUndo(null);
      setBusy(false);
    } else if (scopeReady && selectedNode && !links.some((l) => l.node === selectedNode)) {
      setSelectedNode(null);
      setModal((prev) =>
        prev?.kind === "remove" && prev.node === selectedNode ? null : prev,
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
    // T-1170 audit B7: while an invite waits, re-read when the Gateway pushes a peer-links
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
  const visibleLocalFingerprint = scopeReady ? localFingerprint : null;
  const visibleSharedThreadsByNode = scopeReady ? sharedThreadsByNode : {};
  const visibleUndo = scopeReady ? undo : null;
  const visibleModal = scopeReady ? modal : null;
  const visibleCreatedInvite = scopeReady ? createdInvite : null;

  const selectedLink = useMemo(
    () =>
      scopeReady && selectedNode && visibleLinks.length > 0
        ? visibleLinks.find((l) => l.node === selectedNode) ?? null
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
      setUndo(null);
      await Promise.all([refresh(), ui.store.refresh()]);
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setActionError(formatPeerLinkError(err));
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  async function handleToggleSharedThread(
    node: string,
    threadName: string,
    currentlyShared: boolean,
  ) {
    if (!scopeReady) return;
    const capturedScopeId = expectedScopeId;
    setBusy(true);
    setActionError(null);
    try {
      if (currentlyShared) {
        await api.unshareThread(node, threadName);
        if (latestScopeIdRef.current !== capturedScopeId) return;
        setUndo({
          label: `Stopped sharing #${threadName} with ${node}.`,
          restore: async () => {
            if (latestScopeIdRef.current !== capturedScopeId) return;
            await api.shareThread(node, threadName);
            if (latestScopeIdRef.current === capturedScopeId) await refresh();
          },
        });
      } else {
        await api.shareThread(node, threadName);
        if (latestScopeIdRef.current !== capturedScopeId) return;
        setUndo(null);
      }
      await refresh();
    } catch (err) {
      if (latestScopeIdRef.current !== capturedScopeId) return;
      setActionError(formatPeerLinkError(err));
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  async function runUndo() {
    if (!scopeReady || !undo) return;
    const capturedScopeId = expectedScopeId;
    const action = undo;
    setBusy(true);
    setActionError(null);
    try {
      await action.restore();
      if (latestScopeIdRef.current === capturedScopeId) setUndo(null);
    } catch (err) {
      if (latestScopeIdRef.current === capturedScopeId) {
        setActionError(formatPeerLinkError(err));
      }
    } finally {
      if (latestScopeIdRef.current === capturedScopeId) setBusy(false);
    }
  }

  function renderAddMachineModal() {
    if (!scopeReady || !visibleModal || visibleModal.kind !== "add") return null;
    const tab = visibleModal.tab;
    const canSubmitAccept = acceptManual
      ? Boolean(acceptNode.trim() && acceptUrl.trim() && acceptToken.trim().length >= 16)
      : invitePreview.status === "valid";
    const resolvedPreview =
      invitePreview.status === "valid"
        ? {
            machine: invitePreview.preview.node,
            owner: invitePreview.preview.owner,
            mode: invitePreview.preview.mode,
            fingerprint: invitePreview.preview.fingerprint,
            url: invitePreview.preview.url,
            expiresAt: invitePreview.preview.expiresAt,
          }
        : null;

    return createPortal(
      <ModalDialog
        open
        title="Add a machine"
        onClose={closeModal}
        footer={
          tab === "create" ? (
            visibleCreatedInvite ? (
              <div className="nx-modal-actions">
                <button
                  type="button"
                  className="nx-btn nx-btn-ghost"
                  disabled={busy}
                  data-testid="nexus-links-modal-cancel-invite"
                  onClick={() => void handleRevokeInvite(visibleCreatedInvite.invite.inviteId)}
                >
                  Cancel invite
                </button>
                <button
                  type="button"
                  className="nx-btn nx-btn-ghost"
                  onClick={() =>
                    void copyText(
                      "created",
                      visibleCreatedInvite.inviteCode ?? visibleCreatedInvite.token,
                    )
                  }
                >
                  {copiedField === "created" ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                  <span>{copiedField === "created" ? "Copied" : "Copy"}</span>
                </button>
                <button
                  type="button"
                  className="nx-btn nx-btn-primary"
                  onClick={closeModal}
                >
                  Done
                </button>
              </div>
            ) : (
              <div className="nx-modal-actions">
                <button
                  type="button"
                  className="nx-btn nx-btn-ghost"
                  onClick={closeModal}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="nx-btn nx-btn-primary"
                  disabled={busy || (inviteMode === "owner" && !inviteNode.trim())}
                  data-testid="nexus-links-create-submit"
                  onClick={(event) => void handleCreateInvite(event)}
                >
                  {busy ? "Creating…" : "Create invite"}
                </button>
              </div>
            )
          ) : (
            <div className="nx-modal-actions">
              <button
                type="button"
                className="nx-btn nx-btn-ghost"
                onClick={closeModal}
              >
                Cancel
              </button>
              <button
                type="button"
                className="nx-btn nx-btn-primary"
                disabled={busy || !canSubmitAccept}
                data-testid="nexus-links-accept-submit"
                onClick={(event) => void handleAcceptInvite(event)}
              >
                {busy ? "Linking…" : "Accept"}
              </button>
            </div>
          )
        }
      >
        <div
          className="nx-seg"
          role="tablist"
          aria-label="Add a machine"
          data-testid="nexus-links-modal-tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "create"}
            data-on={tab === "create" ? "true" : undefined}
            onClick={() => openAddModal("create")}
          >
            Invite a machine
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "accept"}
            data-on={tab === "accept" ? "true" : undefined}
            onClick={() => openAddModal("accept")}
          >
            I have an invite
          </button>
        </div>

        {tab === "create" ? (
          visibleCreatedInvite ? (
            <div
              className="nx-links-modal-body"
              data-testid="nexus-links-created-invite"
            >
              {visibleCreatedInvite.inviteCode ? (
                <p className="nx-links-modal-copy">
                  Send this to the other machine ({modeLabel(visibleCreatedInvite.invite.mode)}). It
                  works once and expires in{" "}
                  <b>{formatTimeLeft(visibleCreatedInvite.invite.expiresAt)}</b>. On that machine,
                  paste it under I have an invite, or run <code>nexus link accept</code> with it.
                </p>
              ) : (
                <p className="nx-links-modal-copy" data-testid="nexus-links-manual-token-help">
                  This is a pairing token, not an invite code. It works once and expires in{" "}
                  <b>{formatTimeLeft(visibleCreatedInvite.invite.expiresAt)}</b>. On the other
                  machine, choose I have an invite, then Enter URL and pairing token manually, with
                  this machine&apos;s name{visibleLocalNode ? <> (<b>{visibleLocalNode}</b>)</> : null},
                  its Gateway URL, and this token.
                </p>
              )}
              {visibleCreatedInvite.inviteCode ? (
                <div
                  className="nx-codebox"
                  data-testid="nexus-links-invite-code"
                >
                  {visibleCreatedInvite.inviteCode}
                </div>
              ) : (
                <div
                  className="nx-codebox"
                  data-testid="nexus-links-invite-token"
                >
                  {visibleCreatedInvite.token}
                </div>
              )}
              {createdUsed ? (
                <div className="nx-links-note" role="status" data-testid="nexus-links-invite-used">
                  <Check size={14} aria-hidden="true" />
                  <span>
                    Used.{" "}
                    {witnessedLink ? (
                      <>
                        <b>{witnessedLink.node}</b> is now in the Machines list.
                      </>
                    ) : usedLookupExpired ? null : (
                      "Waiting for the new machine to show in the Machines list."
                    )}
                  </span>
                </div>
              ) : (
                <div className="nx-links-note" role="status">
                  <Clock size={14} aria-hidden="true" />
                  <span>
                    Waiting for it to be used. You can close this; the invite stays in the Machines list until it is used, expires, or you cancel it.
                  </span>
                </div>
              )}
            </div>
          ) : (
            <form
              className="nx-links-modal-body"
              data-testid="nexus-links-create-form"
              onSubmit={(event) => void handleCreateInvite(event)}
            >
              <div className="nx-links-field">
                <span>Link type</span>
                <div
                  className="nx-seg"
                  role="radiogroup"
                  aria-label="Link type"
                  data-testid="nexus-links-invite-mode"
                >
                  {(["talk", "owner"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={inviteMode === mode}
                      data-on={inviteMode === mode ? "true" : undefined}
                      data-testid={`nexus-links-invite-mode-${mode}`}
                      onClick={() => setInviteMode(mode)}
                    >
                      {modeLabel(mode)}
                    </button>
                  ))}
                </div>
              </div>

              <label className="nx-links-field">
                <span>
                  {inviteMode === "owner"
                    ? "Peer machine name"
                    : "Peer machine name (optional)"}
                </span>
                <input
                  type="text"
                  value={inviteNode}
                  onChange={(e) => setInviteNode(e.target.value)}
                  placeholder={inviteMode === "owner" ? "e.g. laptop" : "any machine"}
                  required={inviteMode === "owner"}
                  data-testid="nexus-links-invite-node"
                />
              </label>

              <p className="nx-links-modal-copy">
                {inviteMode === "owner"
                  ? "Your own machines share everything with each other: agents, threads, and permission prompts."
                  : "Agents on both machines can message each other and share channels. Each machine keeps its own sessions and settings."}
              </p>

              <div className="nx-links-field">
                <span>The invite works once and expires after</span>
                <div className="nx-seg" role="radiogroup" aria-label="Invite expiry">
                  {EXPIRY_OPTIONS.map((opt) => (
                    <button
                      key={opt.ms}
                      type="button"
                      role="radio"
                      aria-checked={inviteExpiryMs === opt.ms}
                      data-on={inviteExpiryMs === opt.ms ? "true" : undefined}
                      onClick={() => setInviteExpiryMs(opt.ms)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="nx-links-field">
                <span>Reachable Gateway URL (optional)</span>
                <input
                  type="text"
                  value={invitePublicUrl}
                  onChange={(e) => setInvitePublicUrl(e.target.value)}
                  placeholder="e.g. http://100.64.0.10:8795"
                />
              </label>

              {actionError ? (
                <div className="nx-links-note nx-links-note--bad" role="alert">
                  {actionError}
                </div>
              ) : null}
            </form>
          )
        ) : (
          <form
            className="nx-links-modal-body"
            data-testid="nexus-links-accept-form"
            onSubmit={(event) => void handleAcceptInvite(event)}
          >
            {!acceptManual ? (
              <>
                <label className="nx-links-field">
                  <span>Paste the invite</span>
                  <textarea
                    rows={3}
                    value={acceptCode}
                    onChange={(e) => {
                      setAcceptCode(e.target.value);
                      setAcceptError(null);
                    }}
                    placeholder="nxinvite_…"
                    data-testid="nexus-links-accept-code-input"
                  />
                </label>

                {resolvedPreview ? (
                  <div
                    className="nx-links-note"
                    data-testid="nexus-links-accept-preview"
                  >
                    <Monitor size={14} aria-hidden="true" />
                    <span>
                      The invite says it links this machine to <b>{resolvedPreview.machine}</b>
                      {resolvedPreview.owner ? (
                        <>
                          {" "}
                          (<b>{resolvedPreview.owner}</b>)
                        </>
                      ) : null}{" "}
                      as <b>{modeLabel(resolvedPreview.mode)}</b>
                      {resolvedPreview.expiresAt
                        ? ` · ${formatTimeLeft(resolvedPreview.expiresAt)}`
                        : ""}
                      {resolvedPreview.fingerprint ? (
                        <>
                          {" "}
                          · key mark <code>{resolvedPreview.fingerprint}</code>
                        </>
                      ) : null}
                      {" "}({resolvedPreview.url}).{" "}
                      {resolvedPreview.mode === "owner"
                        ? "Both machines share agents, threads, and permission prompts."
                        : "Agents on both machines can message each other; each machine keeps its own sessions."}
                    </span>
                  </div>
                ) : invitePreview.status === "expired" ? (
                  <div
                    className="nx-links-note nx-links-note--warn"
                    role="alert"
                    data-testid="nexus-links-accept-preview-expired"
                  >
                    <span>{invitePreview.message}</span>
                  </div>
                ) : invitePreview.status === "malformed" ? (
                  <div
                    className="nx-links-note nx-links-note--warn"
                    role="alert"
                    data-testid="nexus-links-accept-preview-malformed"
                  >
                    <span>{invitePreview.message}</span>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="nx-links-form-grid">
                <label className="nx-links-field">
                  <span>Peer machine name</span>
                  <input
                    type="text"
                    value={acceptNode}
                    onChange={(e) => setAcceptNode(e.target.value)}
                    placeholder="e.g. workstation"
                    required
                  />
                </label>
                <label className="nx-links-field">
                  <span>Peer Gateway URL</span>
                  <input
                    type="text"
                    value={acceptUrl}
                    onChange={(e) => setAcceptUrl(e.target.value)}
                    placeholder="http://100.64.0.10:8795"
                    required
                  />
                </label>
                <label className="nx-links-field">
                  <span>Pairing token</span>
                  <input
                    type="password"
                    value={acceptToken}
                    onChange={(e) => setAcceptToken(e.target.value)}
                    placeholder="nxinv_… or nxlink_…"
                    required
                  />
                </label>
              </div>
            )}

            <button
              type="button"
              className="nx-ghostbtn nx-links-manual-toggle"
              onClick={() => {
                setAcceptManual((prev) => !prev);
                setAcceptError(null);
              }}
            >
              {acceptManual
                ? "Use invite code instead"
                : "Enter URL and pairing token manually"}
            </button>

            {acceptError ? (
              <div
                className={`nx-links-note ${
                  acceptError.kind === "refused"
                    ? "nx-links-note--bad"
                    : "nx-links-note--warn"
                }`}
                role="alert"
                data-testid="nexus-links-accept-error"
              >
                <span>{acceptError.message}</span>
              </div>
            ) : null}
          </form>
        )}
      </ModalDialog>,
      document.body,
    );
  }

  function renderRemoveModal() {
    if (!scopeReady || !visibleModal || visibleModal.kind !== "remove") return null;
    const node = visibleModal.node;
    if (!visibleLinks.some((l) => l.node === node)) return null;
    return createPortal(
      <ModalDialog
        open
        title={`Remove the link to ${node}?`}
        onClose={closeModal}
        footer={
          <div className="nx-modal-actions">
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              onClick={closeModal}
            >
              Cancel
            </button>
            <button
              type="button"
              className="nx-btn nx-btn-primary"
              disabled={busy}
              data-testid={`nexus-link-confirm-remove-${node}`}
              onClick={() => void handleRemoveLink(node)}
            >
              {busy ? "Removing…" : "Remove link"}
            </button>
          </div>
        }
      >
        <p className="nx-links-modal-copy">
          Shared agents and channels disconnect at once. History already on each
          machine stays where it is. Linking again needs a new invite.
        </p>
      </ModalDialog>,
      document.body,
    );
  }

  // ── Piece 3: One machine's page ───────────────────────────────────────────
  if (scopeReady && selectedLink) {
    const status = linkStatusInfo(selectedLink);
    const keyMark = displayKeyMark(selectedLink);
    const ownerLabel = selectedLink.ownerName?.trim() || null;
    const subjectLabel = ownerLabel ?? selectedLink.node;
    const seen = formatRelativeSeen(
      selectedLink.status === "connected"
        ? selectedLink.updatedAt
        : selectedLink.lastDisconnectedAt ?? selectedLink.lastConnectedAt,
    );
    const sharedThreadNames = new Set(
      (visibleSharedThreadsByNode[selectedLink.node] ?? []).map((t) => t.threadName),
    );
    const peerSharedAgents = allMembers.filter(
      (member) => remoteNodeOf(member) === selectedLink.node,
    );
    const isUnreachable =
      selectedLink.status === "disconnected" || selectedLink.status === "error";

    return (
      <div
        className="nx-dash nx-links-page"
        data-testid={`nexus-machine-detail-${selectedLink.node}`}
      >
        {snapshot.gatewayOffline && (
          <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
        )}

        <div className="nx-dash-sect">
          <div className="nx-crumb">
            <button
              type="button"
              className="nx-ghostbtn"
              onClick={() => setSelectedNode(null)}
            >
              Nexus / Machines
            </button>
            <span>/</span>
            <span>{selectedLink.node}</span>
          </div>

          <div className="nx-links-header">
            <div className="nx-links-title-row">
              <span className="nx-machine-icon nx-machine-icon--lg" aria-hidden="true">
                <Monitor size={16} />
              </span>
              <div>
                <h3>{selectedLink.node}</h3>
                <div className="nx-links-submeta">
                  {ownerLabel ? (
                    <>
                      <span>{ownerLabel}</span>
                      <span>·</span>
                    </>
                  ) : null}
                  <span>{modeLabel(selectedLink.mode)}</span>
                  {keyMark ? (
                    <>
                      <span>·</span>
                      <span>
                        key mark <code>{keyMark}</code>
                      </span>
                    </>
                  ) : null}
                  {seen ? (
                    <>
                      <span>·</span>
                      <span>last seen {seen}</span>
                    </>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="nx-links-header-actions">
              <span className="nx-link-pill">{modeLabel(selectedLink.mode)}</span>
              <span
                className="nx-machine-status"
                data-tone={status.tone}
                data-testid={`nexus-link-status-${selectedLink.node}`}
              >
                <span className="nx-link-status-dot" data-status={selectedLink.status} />
                <span>{status.label}</span>
              </span>
            </div>
          </div>

          {isUnreachable ? (
            <div
              className="nx-links-note nx-links-note--warn"
              role="status"
              data-testid="nexus-machine-unreachable-note"
            >
              <span>
                Can&apos;t reach {selectedLink.node}. Lens keeps trying. What you
                share stays as set and applies again when it is back.
              </span>
            </div>
          ) : null}

          {actionError ? (
            <div
              className="nx-links-note nx-links-note--bad"
              role="alert"
              data-testid="nexus-links-action-error"
            >
              <span>{actionError}</span>
            </div>
          ) : null}

          <div className="nx-links-note">
            <span>
              Your own machines share everything: every agent, thread, and
              permission prompt.
            </span>
          </div>

          <div className="nx-sec-label">Shared threads</div>
          <div
            className="nx-machines-list"
            data-testid="nexus-machine-thread-grants"
          >
            {channels.length === 0 ? (
              <div className="nx-grant-row">
                <div className="nx-grant-copy">
                  <span>No channels on this machine yet.</span>
                </div>
              </div>
            ) : (
              channels.map((thread) => {
                const shared = sharedThreadNames.has(thread.name);
                return (
                  <div
                    className="nx-grant-row"
                    key={thread.name}
                    data-testid={`nexus-link-thread-${thread.name}`}
                  >
                    <Hash size={14} aria-hidden="true" />
                    <div className="nx-grant-copy">
                      <b>{thread.name}</b>
                      <span>
                        {shared
                          ? `${selectedLink.node} can read and post here`
                          : "Not shared"}
                      </span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={shared}
                      aria-label={`${shared ? "Unshare" : "Share"} #${thread.name} with ${selectedLink.node}`}
                      className="nx-switch"
                      data-on={shared ? "true" : undefined}
                      disabled={busy}
                      onClick={() =>
                        void handleToggleSharedThread(
                          selectedLink.node,
                          thread.name,
                          shared,
                        )
                      }
                    />
                  </div>
                );
              })
            )}
          </div>

          <div className="nx-sec-label">
            What {subjectLabel} shares with you
          </div>
          <div className="nx-machines-list">
            {peerSharedAgents.length === 0 ? (
              <div className="nx-grant-row">
                <div className="nx-grant-copy">
                  <span>
                    No remote agents projected from {selectedLink.node} right now.
                  </span>
                </div>
              </div>
            ) : (
              peerSharedAgents.map((agent) => (
                <div
                  className="nx-grant-row"
                  key={`${agent.agentId ?? agent.sessionId}:${agent.name}`}
                >
                  <span className="nx-grant-av nx-remote-av-wrap">
                    <Identicon
                      name={avatarForMember(agent, snapshot.avatars).seed}
                    />
                    <RemoteMachineMark node={selectedLink.node} />
                  </span>
                  <div className="nx-grant-copy">
                    <b>
                      {memberShortName(agent)}
                      <span className="nx-at-machine">@{selectedLink.node}</span>
                    </b>
                    <span>Running on your linked machine.</span>
                  </div>
                  <button
                    type="button"
                    className="nx-btn nx-btn-ghost"
                    onClick={() =>
                      ui.openConversation(
                        selectedLink.mode === "owner" ? "session" : "dm",
                        agent.name,
                        agent.agentId && agent.sessionId
                          ? {
                              agentId: agent.agentId,
                              sessionId: agent.sessionId,
                              ...(gatewayUrl ? { gatewayUrl } : {}),
                              node: selectedLink.node,
                            }
                          : undefined,
                      )
                    }
                  >
                    Open
                  </button>
                </div>
              ))
            )}
          </div>

          {visibleUndo ? (
            <div className="nx-links-note" role="status" data-testid="nexus-links-undo">
              <span>{visibleUndo.label}</span>
              <button
                type="button"
                className="nx-btn nx-btn-ghost nx-links-undo-btn"
                disabled={busy}
                onClick={() => void runUndo()}
              >
                Undo
              </button>
            </div>
          ) : null}

          <div className="nx-links-footer-row">
            <button
              type="button"
              className="nx-btn nx-btn-ghost nx-btn-danger-text"
              data-testid={`nexus-link-remove-${selectedLink.node}`}
              onClick={() => setModal({ kind: "remove", node: selectedLink.node })}
            >
              Remove link…
            </button>
            <span className="nx-admin-spacer" />
            <span className="nx-links-submeta">
              {`${peerSharedAgents.length} remote ${peerSharedAgents.length === 1 ? "agent" : "agents"}`}
            </span>
          </div>
        </div>

        {renderAddMachineModal()}
        {renderRemoveModal()}
      </div>
    );
  }

  // ── Piece 1: Machines list page ───────────────────────────────────────────
  return (
    <div className="nx-dash nx-links-page" data-testid="nexus-links-view">
      {snapshot.gatewayOffline && (
        <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />
      )}

      <div className="nx-dash-sect">
        <div className="nx-crumb">
          <button type="button" className="nx-ghostbtn" onClick={onBack}>
            Nexus
          </button>
          <span>/</span>
          <span>Machines</span>
        </div>

        <div className="nx-links-header">
          <div className="nx-links-title-row">
            <h3>Machines</h3>
          </div>
          <div className="nx-links-header-actions">
            {onOpenDevices ? (
              <button
                type="button"
                className="nx-btn nx-btn-ghost"
                data-testid="nexus-links-open-devices"
                onClick={onOpenDevices}
              >
                <span>Devices &amp; remote access</span>
              </button>
            ) : null}
            <button
              type="button"
              className="nx-btn nx-btn-ghost"
              onClick={() => void refresh()}
              disabled={loading || busy || !gatewayUrl}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>Refresh</span>
            </button>
            {scopeReady ? (
              <button
                type="button"
                className="nx-btn nx-btn-primary"
                data-testid="nexus-links-open-add"
                onClick={() => openAddModal("create")}
                disabled={!gatewayUrl}
              >
                <Plus size={13} aria-hidden="true" />
                <span>Add a machine</span>
              </button>
            ) : null}
          </div>
        </div>

        <p className="nx-links-lede">
          Your linked machines share agents, threads, and permission prompts.
        </p>

        {error ? (
          <div
            className="nx-links-note nx-links-note--bad"
            role="alert"
            data-testid="nexus-links-error"
          >
            <span>{error}</span>
          </div>
        ) : null}
        {actionError ? (
          <div
            className="nx-links-note nx-links-note--bad"
            role="alert"
            data-testid="nexus-links-action-error"
          >
            <span>{actionError}</span>
          </div>
        ) : null}

        <div className="nx-machines-list" data-testid="nexus-links-list">
          {visibleLocalNode ? (
            <div
              className="nx-machine-row nx-machine-row--self"
              data-testid="nexus-links-local-node"
            >
              <span className="nx-machine-icon" aria-hidden="true">
                <Monitor size={15} />
              </span>
              <div className="nx-machine-copy">
                <b>{visibleLocalNode}</b>
                <span>
                  {visibleLocalOwnerName ? `${visibleLocalOwnerName} · ` : ""}
                  This machine · {localAgents.length}{" "}
                  {localAgents.length === 1 ? "agent" : "agents"}
                  {visibleLocalFingerprint ? ` · ${visibleLocalFingerprint}` : ""}
                </span>
              </div>
              <span className="nx-link-pill">This machine</span>
            </div>
          ) : null}

          {loading && visibleLinks.length === 0 ? (
            <div className="nx-machine-row nx-machine-row--self">
              <div className="nx-machine-copy">
                <span>Loading linked machines…</span>
              </div>
            </div>
          ) : null}

          {scopeReady && !loading && visibleLinks.length === 0 && visibleInvites.length === 0 ? (
            <div
              className="nx-machine-row nx-machine-row--self"
              data-testid="nexus-links-empty"
            >
              <div className="nx-machine-copy">
                <span>
                  No linked machines yet. Use Add a machine to create an invite or
                  paste one you received.
                </span>
              </div>
            </div>
          ) : null}

          {visibleLinks.map((link) => {
            const status = linkStatusInfo(link);
            const seen = formatRelativeSeen(
              link.status === "connected"
                ? link.updatedAt
                : link.lastDisconnectedAt ?? link.lastConnectedAt,
            );
            const openDetail = () => {
              if (!scopeReady) return;
              setActionError(null);
              setUndo(null);
              setSelectedNode(link.node);
            };
            return (
              <div
                key={link.node}
                role="button"
                tabIndex={0}
                className="nx-machine-row"
                data-testid={`nexus-link-card-${link.node}`}
                data-status={link.status}
                onClick={openDetail}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openDetail();
                  }
                }}
              >
                <span className="nx-machine-icon" aria-hidden="true">
                  <Monitor size={15} />
                </span>
                <div className="nx-machine-copy">
                  <b>{link.node}</b>
                  <span>
                    {link.ownerName?.trim() ? `${link.ownerName.trim()} · ` : ""}
                    Yours · {link.remoteAgentCount}{" "}
                    {link.remoteAgentCount === 1 ? "agent" : "agents"}
                    {seen ? ` · last seen ${seen}` : ""}
                  </span>
                </div>
                <span className="nx-link-pill">{modeLabel(link.mode)}</span>
                <span
                  className="nx-machine-status"
                  data-tone={status.tone}
                  data-testid={`nexus-link-status-${link.node}`}
                >
                  <span
                    className="nx-link-status-dot"
                    data-status={link.status}
                    aria-hidden="true"
                  />
                  <span>{status.label}</span>
                </span>
              </div>
            );
          })}

          {visibleInvites.map((invite) => (
            <div
              key={invite.inviteId}
              className="nx-machine-row nx-machine-row--invite"
              data-testid={`nexus-link-invite-${invite.inviteId}`}
            >
              <span className="nx-machine-icon" aria-hidden="true">
                <Clock size={15} />
              </span>
              <div className="nx-machine-copy">
                <b>
                  {invite.node === "*"
                    ? `Invite (${modeLabel(invite.mode)}), not used yet`
                    : `Invite for ${invite.node}, not used yet`}
                </b>
                <span>{modeLabel(invite.mode)} · single use</span>
              </div>
              <span className="nx-machine-status">
                <Clock size={12} aria-hidden="true" />
                <span>{formatTimeLeft(invite.expiresAt)}</span>
              </span>
              <button
                type="button"
                className="nx-btn nx-btn-ghost"
                disabled={busy}
                data-testid={`nexus-link-revoke-invite-${invite.inviteId}`}
                onClick={() => void handleRevokeInvite(invite.inviteId)}
              >
                Cancel
              </button>
            </div>
          ))}
        </div>

        {visibleUndo ? (
          <div className="nx-links-note" role="status" data-testid="nexus-links-undo">
            <span>{visibleUndo.label}</span>
            <button
              type="button"
              className="nx-btn nx-btn-ghost nx-links-undo-btn"
              disabled={busy}
              onClick={() => void runUndo()}
            >
              Undo
            </button>
          </div>
        ) : null}
      </div>

      {renderAddMachineModal()}
      {renderRemoveModal()}
    </div>
  );
}

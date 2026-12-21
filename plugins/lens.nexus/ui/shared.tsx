// Shared atoms: harness badges, marks, presence — the session-type
// visibility requirement (every author/member/card carries these).
import { HarnessMark as Mark } from "./components/HarnessMark";
import { SignInRequiredMark } from "./components/SignInRequiredMark";
import { isSignInRequiredPresence, SIGN_IN_REQUIRED_LABEL } from "./model";

export function HarnessBadge({ kind }: { kind: string | null | undefined }) {
  if (!kind || kind === "human") {
    return <span className="nx-badge nx-badge-human">{kind || "Unknown"}</span>;
  }
  return <Mark harness={kind} size={17} />;
}

export function Presence({
  on,
  presence,
}: {
  on: boolean;
  presence?: string | null;
}) {
  if (presence === "unreachable") {
    return (
      <span
        className="nx-presence nx-unreachable"
        title="Unreachable"
        aria-label="Unreachable"
        data-presence="unreachable"
      />
    );
  }
  if (!on && isSignInRequiredPresence(presence)) {
    return (
      <span
        className="nx-presence-sign-in"
        role="img"
        title={SIGN_IN_REQUIRED_LABEL}
        aria-label={SIGN_IN_REQUIRED_LABEL}
        data-presence="sign-in"
      >
        <SignInRequiredMark />
      </span>
    );
  }
  return <span className={`nx-presence ${on ? "nx-on" : "nx-off"}`} />;
}

export function NodeBadge({ node }: { node?: string | null }) {
  const clean = node?.trim().toLowerCase();
  if (!clean) return null;
  return (
    <span
      className="nx-node-badge"
      data-testid="nexus-node-badge"
      title={`Remote node: ${clean}`}
    >
      @{clean}
    </span>
  );
}

/** Small corner machine glyph overlay for remote agent avatars (Visitor remote-talk revision 1). */
export function RemoteMachineMark({ node }: { node?: string | null }) {
  const clean = node?.trim().toLowerCase();
  if (!clean) return null;
  return (
    <span
      className="nx-remote-avatar-mark"
      data-testid="nexus-remote-avatar-mark"
      title={`On machine ${clean}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="3" width="12" height="8" rx="1.5" />
        <path d="M6 13.5h4M8 11v2.5" />
      </svg>
    </span>
  );
}

export function AgentWaitingMark({ count }: { count: number }) {
  const label = count > 1 ? `Waiting on you (${count})` : "Waiting on you";
  return (
    <span className="nx-agent-waiting-mark" role="img" aria-label={label.toLowerCase()} title={label}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 4h16v13H9l-5 4zM12 7v4m0 2.6v.1" />
      </svg>
      {count > 1 && <span aria-hidden="true">{count}</span>}
    </span>
  );
}

/** Decorative companion to an existing name in menus and reference chips. */
export function HarnessMark({ kind }: { kind: string | null | undefined }) {
  if (!kind) return <span className="nx-dot nx-dot-other" aria-hidden="true" />;
  return <Mark harness={kind} decorative />;
}

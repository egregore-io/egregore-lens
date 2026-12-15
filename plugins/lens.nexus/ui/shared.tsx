// Shared atoms: harness badges, marks, presence — the session-type
// visibility requirement (every author/member/card carries these).
import type { HarnessKind } from "./model";
import { harnessKind, harnessLabel } from "./model";

export function HarnessBadge({ kind }: { kind: string | null | undefined }) {
  const resolved: HarnessKind = harnessKind(kind);
  return (
    <span className={`nx-badge nx-badge-${resolved}`}>
      <i />
      {harnessLabel(resolved)}
    </span>
  );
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

/** Small corner machine glyph overlay for remote agent avatars (Plank remote-talk v1). */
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

/** Real harness marks (from src/data/providers); egregore = the ◆ glyph. */
export function HarnessMark({ kind }: { kind: string | null | undefined }) {
  const resolved = harnessKind(kind);
  switch (resolved) {
    case "claude":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fillRule="evenodd"
          aria-hidden="true" className="nx-logo">
          <path clipRule="evenodd" fill="#D97757"
            d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z" />
        </svg>
      );
    case "codex":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"
          fillRule="evenodd" aria-hidden="true" className="nx-logo"
          style={{ color: "#e8e8ec" }}>
          <path clipRule="evenodd"
            d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z" />
        </svg>
      );
    case "opencode":
      return (
        <svg width="14" height="14" viewBox="30 0 240 300" fill="none"
          aria-hidden="true" className="nx-logo">
          <path d="M210 240H90V120H210V240Z" fill="#4B4646" />
          <path d="M210 60H90V240H210V60ZM270 300H30V0H270V300Z" fill="#F1ECEC" />
        </svg>
      );
    case "egregore":
      return (
        <span className="nx-logo" style={{ color: "#2dd4bf", fontSize: 12 }}>
          ◆
        </span>
      );
    case "human":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
          stroke="#b3b3bc" strokeWidth="2" strokeLinecap="round"
          strokeLinejoin="round" aria-hidden="true" className="nx-logo">
          <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
          <circle cx="12" cy="7" r="4" />
        </svg>
      );
    case "hermes":
      // Wire glyphs (variants/nexus-new-agent): hermes ☿, pi π.
      return (
        <span className="nx-logo" style={{ color: "#8b5cf6", fontSize: 12 }}
          aria-hidden="true">
          ☿
        </span>
      );
    case "pi":
      return (
        <span className="nx-logo" style={{ color: "#38bdf8", fontSize: 12 }}
          aria-hidden="true">
          π
        </span>
      );
    default:
      return <span className="nx-dot nx-dot-other" aria-hidden="true" />;
  }
}

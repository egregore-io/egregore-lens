import type { ReactNode } from "react";
import type { SessionBriefTelemetry } from "./telemetryContract";

export type SessionBriefStatusState =
  | "unknown"
  | "running"
  | "online"
  | "idle"
  | "warning"
  | "offline";

export type SessionBriefLogo =
  | { kind: "text"; value: string }
  | { kind: "image"; src: string; alt: string };

export type SessionBriefAvatar = {
  kind: "profile-glyph" | "identicon";
  seed: string;
} | {
  kind: "custom";
  key: string;
  node: ReactNode;
};

export type SessionBriefContext =
  | {
      kind?: "tokens";
      used?: number;
      max?: number;
      total?: number;
      remainingPercent?: number;
      provenance?: string;
      compact?: () => Promise<void> | void;
      compactState?: "busy" | "uncertain";
      compactTitle?: string;
    }
  | {
      kind: "traffic";
      label: string;
      bars: readonly number[];
      countLabel: string;
      unreadLabel?: string;
      markRead?: () => Promise<void> | void;
    };

export type SessionBriefMemberRow = {
  id: string;
  name: string;
  handle?: string;
  role?: string;
  presence?: "online" | "offline" | "idle" | "running" | "unknown";
  detail?: string;
  avatarSeed: string;
  openBrief?: () => void;
};

export type SessionBriefContract = {
  hero: {
    name: string;
    avatar: SessionBriefAvatar;
    status: { state: SessionBriefStatusState; label: string; title?: string };
    role?: string;
    model?: {
      id: string;
      options?: readonly string[];
      onSwitch?: (model: string) => Promise<void> | void;
    };
    project?: string;
    worktree?: string;
    /** Optional lane-specific hero facts (e.g. Members on a channel brief). */
    meta?: readonly { label: string; value: string; mono?: boolean }[];
    provenance: { id: "egregore" | string; logo: SessionBriefLogo; title: string };
  };
  /** Context numbers are OPTIONAL: a lane that cannot read real usage from
   * its harness reports nothing and the strip says so — it must never invent
   * plausible numbers (the stub-pool approach is wire-harness only). */
  context: SessionBriefContext;
  /** Optional canonical harness observations. Adapters supply scope and freshness. */
  telemetry?: SessionBriefTelemetry;
  drilldown: {
    harnessLink?: { label: string; open(): void };
    live?: { label: string; startedAt?: number; turnNumber?: number };
    /** When the latest reply landed — the tray head's "40s ago" stamp. */
    latestAt?: number;
    latest: readonly SessionBriefArtifact[];
    latestEmpty?: string;
    earlierEmpty?: string;
    history: AsyncSource<readonly SessionBriefArtifactGroup[]>;
    search: (query: string) => Promise<readonly SessionBriefArtifact[]>;
  };
  tasks: {
    subagents: readonly SessionBriefTaskRow[];
    background: readonly SessionBriefTaskRow[];
  };
  members?: {
    rows: readonly SessionBriefMemberRow[];
    add?: SessionBriefAction;
  };
  session: readonly SessionBriefSection[];
  details: readonly SessionBriefDetailCard[];
};

export type AsyncSource<T> = {
  initial: T;
  load?: () => Promise<T>;
  total?: number;
};

export type SessionBriefTaskRow = {
  id: string;
  label: string;
  live: boolean;
  detail?: string;
  model?: string;
  turn?: number;
  startedAt: number;
  durationMs?: number;
  open(): void;
  stop?: () => Promise<void> | void;
  restart?: () => Promise<void> | void;
};

export type SessionBriefArtifact = {
  id: string;
  name: string;
  kind: "png" | "diff" | "md" | "log" | "html" | string;
  /** Canonical temporal group, retained when a result leaves its list. */
  recency?: "latest" | "earlier";
  /** Original PACT/WebStream creation time, milliseconds since epoch. */
  createdAt?: number;
  turn?: number;
  sub?: string;
  actions: {
    primary: "open" | "diff" | "view";
    revealPath?: string;
    open?: () => void;
    diff?: () => void;
    view?: () => void;
    /** Reveal in the file explorer — rendered as a secondary action. */
    reveal?: () => void;
  };
};

export type SessionBriefArtifactGroup = {
  id: string;
  label: string;
  artifacts: readonly SessionBriefArtifact[];
};

export type SessionBriefSection =
  | {
      kind: "chips";
      id: "tools" | "mcp" | "scaffolds" | "threads" | string;
      label: string;
      items: readonly { name: string; on?: boolean }[];
    }
  | {
      kind: "system-control";
      id?: string;
      label?: string;
      ops: readonly string[];
      granted: readonly string[];
      activeRequest?: { label: string; detail: string };
    }
  | {
      kind: "skills";
      id?: string;
      label?: string;
      items: readonly {
        name: string;
        path: string;
        active: boolean;
        goTo(): void;
        setActive(on: boolean): Promise<void> | void;
      }[];
    }
  | {
      kind: "scaffolds";
      id?: string;
      label?: string;
      items: readonly SessionBriefScaffold[];
    }
  | {
      kind: "facts";
      id: string;
      label: string;
      meta?: string;
      defaultOpen?: boolean;
      rows: readonly SessionBriefDetailRow[];
    };

/** One scaffold's drill-in page (wire design C, Owner 2026-07-05): running
 * config, live context size (token_usage()/get_token_limit(), warn at 80%),
 * tools WITH their descriptions + where each description is stored
 * (desc_path file → decorator → docstring), and current live state. */
export type SessionBriefScaffold = {
  key: string;
  /** e.g. "file_manager · enabled · mount: system" */
  tag: string;
  on?: boolean;
  about?: { text: string; source?: string; view?: () => void };
  config: readonly SessionBriefDetailRow[];
  context?: { used: number; limit: number; note?: string };
  tools: readonly {
    name: string;
    description: string;
    /** Where the description lives: "ops/….md" | "decorator" | "code (docstring)" */
    source?: string;
    uses?: number;
    view?: () => void;
  }[];
  liveState?: readonly SessionBriefDetailRow[];
};

export type SessionBriefDetailCard = {
  id: string;
  title: string;
  /** Card-head tag, right-aligned mono (wire: "current effective", "live"). */
  tag?: string;
  rows: readonly SessionBriefDetailRow[];
  /** Wire .storage rows pinned under a detail card, e.g. FOLDER/LIFECYCLE. */
  storage?: readonly SessionBriefStorageRow[];
  actions?: readonly SessionBriefAction[];
  tone?: "normal" | "warn" | "danger";
};

export type SessionBriefStorageRow = {
  label: string;
  value: string | number | boolean | null | undefined;
  mono?: boolean;
  actions?: readonly SessionBriefAction[];
};

export type SessionBriefDetailRow = {
  label: string;
  value: string | number | boolean | null | undefined;
  mono?: boolean;
  /** Optional interactive React content (e.g. channel reference chips). */
  node?: ReactNode;
  action?: SessionBriefAction;
};

export type SessionBriefAction = {
  label: string;
  run(): Promise<void> | void;
  tone?: "normal" | "warn" | "danger";
};

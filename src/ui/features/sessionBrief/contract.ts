export type SessionBriefStatusState =
  | "running"
  | "online"
  | "idle"
  | "offline";

export type SessionBriefLogo =
  | { kind: "text"; value: string }
  | { kind: "image"; src: string; alt: string };

export type SessionBriefAvatar = {
  kind: "profile-glyph" | "identicon";
  seed: string;
};

export type SessionBriefContract = {
  hero: {
    name: string;
    avatar: SessionBriefAvatar;
    status: { state: SessionBriefStatusState; label: string };
    model: {
      id: string;
      options?: readonly string[];
      onSwitch?: (model: string) => Promise<void> | void;
    };
    project?: string;
    worktree?: string;
    provenance: { id: "egregore" | string; logo: SessionBriefLogo; title: string };
  };
  context: {
    used: number;
    max: number;
    total: number;
    compact?: () => Promise<void> | void;
  };
  drilldown: {
    harnessLink?: { label: string; open(): void };
    live?: { label: string; startedAt: number };
    latest: readonly SessionBriefArtifact[];
    history: AsyncSource<readonly SessionBriefArtifactGroup[]>;
    search: (query: string) => Promise<readonly SessionBriefArtifact[]>;
  };
  tasks: {
    subagents: readonly SessionBriefTaskRow[];
    background: readonly SessionBriefTaskRow[];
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
  turn?: number;
  sub?: string;
  actions: {
    primary: "open" | "diff" | "view";
    revealPath?: string;
    open?: () => void;
    diff?: () => void;
    view?: () => void;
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
    };

export type SessionBriefDetailCard = {
  id: string;
  title: string;
  rows: readonly SessionBriefDetailRow[];
  actions?: readonly SessionBriefAction[];
  tone?: "normal" | "warn" | "danger";
};

export type SessionBriefDetailRow = {
  label: string;
  value: string | number | boolean | null | undefined;
  mono?: boolean;
  action?: SessionBriefAction;
};

export type SessionBriefAction = {
  label: string;
  run(): Promise<void> | void;
  tone?: "normal" | "warn" | "danger";
};

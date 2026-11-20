/** Presentation only. Source adapters own decoding, scope and freshness. */
export type SessionBriefTelemetry = {
  rows: readonly {
    id: "context" | "usage" | "quota";
    label: string;
    status: "observed" | "unknown" | "invalid";
    capability: "supported" | "unsupported" | "unverified";
    summary?: string;
    /** Bounded visual only; the accompanying summary preserves actual overages. */
    meter?: { value: number; max: number; label: string };
    freshness: "snapshot" | "connected" | "unavailable" | "stale" | "disconnected" | "awaitingSnapshot";
    observedAt?: string;
    details: readonly { label: string; value: string }[];
  }[];
};

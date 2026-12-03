import { useEffect, useRef, useState } from "react";
import type { PluginContext, PluginStorage } from "../plugin-api";

type Lane = Readonly<{ gateway: string; agentId: string; sessionId: string }>;
type Notice = Readonly<{ key: string; expiresAt: number }>;

// One claim per plugin storage scope, including pending/failed writes. This is
// disposable visibility coordination, not transcript or recorder state.
const presented = new WeakMap<PluginStorage, Set<string>>();
const NOTICE_DURATION_MS = 8_000;

export function RecordingGapNotice({ ctx, lane, gaps, active }: {
  ctx: Pick<PluginContext, "storage" | "fail">;
  lane: Lane | null;
  gaps: readonly string[];
  active: boolean;
}) {
  const eligible = active && lane !== null &&
    [lane.gateway, lane.agentId, lane.sessionId].every((part) => part.trim());
  const keysJson = JSON.stringify(eligible ? gaps.map((gap) =>
    `recordingGapSeen:v1:${JSON.stringify([lane.gateway, lane.agentId, lane.sessionId, gap])}`,
  ) : []);
  const owned = useRef<Notice | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const keys = JSON.parse(keysJson) as string[];
    let claims = presented.get(ctx.storage);
    if (!claims) presented.set(ctx.storage, claims = new Set());
    let current = owned.current;
    if (current && (!keys.includes(current.key) || current.expiresAt <= Date.now())) {
      current = null;
    }
    if (!current) {
      for (const key of keys) {
        if (claims.has(key)) continue;
        let readFailed = false;
        try {
          if (ctx.storage.get<unknown>(key) === true) continue;
        } catch (error) {
          readFailed = true;
          ctx.fail("nexus.recording_gap_notice", error);
        }
        claims.add(key);
        current = { key, expiresAt: Date.now() + NOTICE_DURATION_MS };
        if (!readFailed) {
          // A failed write cannot establish across-restart acknowledgment, but
          // must not turn this transient notice into an indefinite warning.
          void ctx.storage.set(key, true).catch((error: unknown) =>
            ctx.fail("nexus.recording_gap_notice", error),
          );
        }
        break;
      }
    }
    owned.current = current;
    setNotice(current);
    if (!current) return;
    const timer = setTimeout(() => {
      owned.current = null;
      setNotice(null);
      setRevision((value) => value + 1);
    }, Math.max(0, current.expiresAt - Date.now()));
    // Keep the owner/deadline across StrictMode's effect replay. Other panes
    // cannot claim it; replay neither hides it nor restarts its eight seconds.
    return () => clearTimeout(timer);
  }, [ctx.storage, ctx.fail, keysJson, revision]);

  if (!eligible || !notice || !(JSON.parse(keysJson) as string[]).includes(notice.key)) return null;
  return (
    <div className="nx-banner" role="status" data-testid="recording-gap-banner">
      <span className="nx-banner-body">
        <span>History gap: Nexus restarted. Some earlier output may be missing.</span>
      </span>
      <span className="nx-banner-actions">
        <button type="button" aria-label="Dismiss history gap notice" onClick={() => {
          owned.current = null;
          setNotice(null);
          setRevision((value) => value + 1);
        }}>Dismiss</button>
      </span>
    </div>
  );
}

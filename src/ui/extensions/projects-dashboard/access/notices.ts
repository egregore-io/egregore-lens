// The notifications that count: an answer to the person, something of theirs
// that failed or stopped, and an allowance that is nearly used up.
import { useCallback, useMemo, useState } from "react";
import type { AgentHealthAlert } from "@/ports/attention";
import { useAgentNotices, type AgentNotice, type AgentReach } from "@/stores/workbench/agentReach";
import { useAgentHealthAlerts } from "@/ui/extensions/host";
import { currentPercent, profileName, type UsageData } from "../usage/usagePresentation";

export type Notice = Readonly<{
  key: string;
  /** Who it comes from; absent for an allowance. */
  name?: string;
  seed?: string;
  text: string;
  at: number;
  /** An answer or a failure: it leads to the chat with this agent. */
  agentKey?: string;
  agentId?: string | null;
  open?(): void;
}>;

const SEEN = "lens.access.seen-notices";
const NONE: readonly string[] = [];

function readSeen(): readonly string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(SEEN) ?? "[]");
    return Array.isArray(kept) ? kept.filter((key): key is string => typeof key === "string") : NONE;
  } catch {
    return NONE;
  }
}

/** The same allowance is told a slightly different reset time at each reading. */
function wasSeen(key: string, seen: readonly string[]) {
  if (seen.includes(key)) return true;
  if (!key.startsWith("limit:")) return false;
  const cut = key.lastIndexOf(":") + 1;
  const resets = Number(key.slice(cut));
  return seen.some((other) => other.lastIndexOf(":") + 1 === cut && other.startsWith(key.slice(0, cut)) && Math.abs(Number(other.slice(cut)) - resets) < 3600);
}

const spoken = (notice: AgentNotice): Notice => ({
  key: notice.key, name: notice.name, seed: notice.seed, agentKey: notice.agentKey, agentId: notice.agentId, text: notice.text, at: notice.at,
});

const stopped = ({ key, kind, agent, sinceMs, open }: AgentHealthAlert): Notice => ({
  // The same agent can stop again later.
  key: `${key}:${sinceMs}`, name: agent.name, seed: agent.seed ?? agent.name, at: sinceMs, open,
  text: kind === "setup" ? "stopped: it needs a sign-in" : "stopped: it takes no messages",
});

/** Allowances under the mark the person set for "nearly used up". */
export function nearlyUsedUp(usage: UsageData, nowMs: number, open: () => void): Notice[] {
  if (usage.readFailed) return [];
  const now = Math.floor(nowMs / 1000);
  return usage.accounts.filter((account) => account.enabled && account.connected && !account.stale && account.auth_state === "ok").flatMap((account) =>
    account.windows.flatMap((allowance) => {
      const left = currentPercent(allowance, now);
      if (left === null || left >= usage.alert) return [];
      return [{
        key: `limit:${account.provider}:${account.slot}:${allowance.key}:${allowance.resets_at ?? ""}`,
        text: `${profileName(account, usage)}: ${left < 1 ? "nothing" : `${Math.round(left)}%`} left${allowance.weekly ? " this week" : ` (${allowance.label})`}`,
        at: (account.observed_at ?? now) * 1000, open,
      }];
    }));
}

/** What nobody has seen yet, the newest first. */
export function useNotices(reach: AgentReach | null, limits: readonly Notice[]) {
  const answers = useAgentNotices(reach);
  const alerts = useAgentHealthAlerts();
  const [seen, setSeen] = useState(readSeen);
  const notices = useMemo(() => {
    return [...answers.map(spoken), ...alerts.map(stopped), ...limits].filter(({ key }) => !wasSeen(key, seen)).sort((a, b) => b.at - a.at);
  }, [alerts, answers, limits, seen]);
  const dismiss = useCallback((gone: readonly Notice[]) => {
    if (!gone.length) return;
    reach?.notices.dismiss(gone.map(({ key }) => key));
    setSeen((before) => {
      const next = [...new Set([...before, ...gone.map(({ key }) => key)])].slice(-200);
      try {
        localStorage.setItem(SEEN, JSON.stringify(next));
      } catch {
        // Seen for as long as this window is open.
      }
      return next;
    });
  }, [reach]);
  return { notices, dismiss };
}

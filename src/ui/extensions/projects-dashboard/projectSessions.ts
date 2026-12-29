import { humanSessionName } from "@/lib/humanLabels";
import type { SessionMeta } from "@/runtime/types/sessions";

export function recentProjectSessions(
  sessions: SessionMeta[],
  limit = 5,
): SessionMeta[] {
  return [...sessions]
    .filter((session) => !session.archived_at)
    .sort((left, right) => sessionTime(right) - sessionTime(left))
    .slice(0, Math.max(0, limit));
}

export function sessionDisplayTitle(session: SessionMeta): string {
  return humanSessionName(session.title, session.id);
}

function sessionTime(session: SessionMeta): number {
  return session.updated_at || session.created_at || 0;
}

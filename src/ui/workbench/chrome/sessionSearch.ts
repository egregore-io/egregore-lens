import { humanSessionName } from "@/lib/humanLabels";
import type { SessionMeta } from "@/ports";

function normalize(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function sessionSearchText(session: SessionMeta): string {
  return [
    session.id,
    session.title,
    session.provider,
    session.project_id,
    session.profile_id,
    session.profile_name,
    session.agent_id,
    session.agent_name,
    session.branch_kind,
    session.auxiliary_kind,
    session.terminal_chat_kind,
    session.terminal_chat_role,
    session.terminal_tool_status,
    session.current_cycle,
    session.created_at,
    session.updated_at,
  ]
    .map(normalize)
    .filter(Boolean)
    .join(" ");
}

export function filterSessionSearchResults(
  sessions: readonly SessionMeta[],
  query: string,
): SessionMeta[] {
  const terms = normalize(query).split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...sessions];
  return sessions.filter((session) => {
    const haystack = sessionSearchText(session);
    return terms.every((term) => haystack.includes(term));
  });
}

export function sessionSearchTitle(session: SessionMeta): string {
  return humanSessionName(session.title, session.id);
}

export function sessionSearchHint(session: SessionMeta): string {
  return [
    session.provider,
    session.profile_name,
    session.project_id,
    session.agent_name,
  ]
    .map((item) => item?.trim())
    .filter(Boolean)
    .join(" · ");
}

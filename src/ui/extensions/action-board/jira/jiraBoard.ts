import { humanDisplayName, humanPersonName } from "@/lib/humanLabels";
import { useCallback, useEffect, useRef, useState } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import { currentActionItemsDoor } from "@/ui/extensions/host";
import type {
  JiraAssignableUser,
  JiraAuthState,
  JiraProjectSummary,
  JiraStatusMappingError,
  JiraWorkflowStatus,
  ProjectPersonEntry,
} from "@/runtime/types/projects";
import { redactSecret } from "./jiraText";

/**
 * board-level Jira connections and per-project routing, read
 * from worker's `board.jira_*` commands. Live through `board.changed` (the Jira
 * key carries `jira: true`); there is no timed status poll.
 *
 * Token rules: a token is an argument of `connect` only. It is handed to the
 * runtime once and dropped: never React state, a ref, an error string or the
 * console. Every answer is rebuilt from known fields, so a backend that wrongly
 * echoed a token could not leak it into the view.
 */
type Door = NonNullable<ReturnType<typeof currentActionItemsDoor>>;
export type JiraBoardDoor = Partial<Pick<Door,
  | "jiraConnections" | "jiraConnect" | "jiraListProjects" | "jiraProjectLinks" | "jiraLinkProject"
  | "jiraSetInbound" | "jiraResolveConflict"
  | "jiraListStatuses" | "jiraSetStatusMapping"
  | "jiraListUsers" | "jiraListPeople" | "jiraUpsertPerson" | "jiraLinkPerson"
  | "jiraDisconnectImpact" | "jiraDisconnect" | "jiraSyncNow">>;

export const JIRA_UNAVAILABLE_MESSAGE = "Jira is not available in this version of Lens.";

export interface JiraConnectionView {
  connectionId: string;
  label: string;
  siteUrl: string;
  email: string;
  accountName?: string;
  tokenSet: boolean;
  authState: JiraAuthState;
  tokenRejected: boolean;
  authError?: string;
  polling: boolean;
  lastSyncAt?: number;
  lastError?: string;
  linkedProjectsCount: number;
}

export interface JiraLinkView {
  projectId: string;
  projectName: string;
  connectionId: string | null;
  jiraProjectKey: string | null;
  jiraProjectName: string | null;
  tokenRejected: boolean;
  statusMapping: Record<string, string>;
  statusMappingErrors: JiraStatusMappingError[];
  lastSyncAt: number | null;
  lastError: string | null;
  linkedCount: number;
  sharedJiraProjectWarning: boolean;
  sharedWithProjectIds: string[];
  inboundEnabled: boolean;
  inboundSinceAt: number | null;
  inboundReceiver: boolean;
  sharedInboundReceiverProjectId: string | null;
  needsInboundReceiverChoice: boolean;
}

export interface JiraSyncView { ok: boolean; pushed: number; pulled: number; errorCount: number; error?: string }

const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const num = (value: unknown): number | undefined =>
  (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const record = (value: unknown): Record<string, unknown> | null =>
  (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

function messageOf(error: unknown): string | undefined {
  return error instanceof Error ? str(error.message) : undefined;
}

export function pickConnection(raw: unknown): JiraConnectionView | null {
  const r = record(raw);
  const connectionId = str(r?.connectionId);
  if (!r || !connectionId) return null;
  const tokenRejected = r.tokenRejected === true || r.authState === "token_rejected";
  const view: JiraConnectionView = {
    connectionId,
    label: str(r.label) ?? "",
    siteUrl: str(r.siteUrl) ?? "",
    email: str(r.email) ?? "",
    tokenSet: r.tokenSet === true,
    authState: tokenRejected ? "token_rejected" : "ok",
    tokenRejected,
    polling: r.polling === true,
    linkedProjectsCount: num(r.linkedProjectsCount) ?? 0,
  };
  const accountName = str(r.accountName);
  const authError = str(r.authError);
  const lastSyncAt = num(r.lastSyncAt);
  const lastError = str(r.lastError);
  if (accountName) view.accountName = accountName;
  if (authError) view.authError = authError;
  if (lastSyncAt !== undefined) view.lastSyncAt = lastSyncAt;
  if (lastError) view.lastError = lastError;
  return view;
}

function pickMapping(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record(raw) ?? {})) {
    if (typeof value === "string" && value) out[key] = value;
  }
  return out;
}

export function pickMappingErrors(raw: unknown): JiraStatusMappingError[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    const r = record(entry);
    const lensStatus = str(r?.lensStatus);
    const jiraStatusId = str(r?.jiraStatusId);
    return lensStatus && jiraStatusId ? [{ lensStatus, jiraStatusId }] : [];
  });
}

export function pickLink(raw: unknown): JiraLinkView | null {
  const r = record(raw);
  if (!r || typeof r.projectId !== "string") return null;
  return {
    projectId: r.projectId,
    projectName: str(r.projectName) ?? r.projectId,
    connectionId: str(r.connectionId) ?? null,
    jiraProjectKey: str(r.jiraProjectKey) ?? null,
    jiraProjectName: str(r.jiraProjectName) ?? null,
    tokenRejected: r.tokenRejected === true,
    statusMapping: pickMapping(r.statusMapping),
    statusMappingErrors: pickMappingErrors(r.statusMappingErrors),
    lastSyncAt: num(r.lastSyncAt) ?? null,
    lastError: str(r.lastError) ?? null,
    linkedCount: num(r.linkedCount) ?? 0,
    sharedJiraProjectWarning: r.sharedJiraProjectWarning === true,
    sharedWithProjectIds: strings(r.sharedWithProjectIds),
    inboundEnabled: r.inboundEnabled === true,
    inboundSinceAt: num(r.inboundSinceAt) ?? null,
    inboundReceiver: r.inboundReceiver === true,
    sharedInboundReceiverProjectId: str(r.sharedInboundReceiverProjectId) ?? null,
    needsInboundReceiverChoice: r.needsInboundReceiverChoice === true,
  };
}

export function pickProjects(raw: unknown): JiraProjectSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(row => {
    const r = record(row);
    const key = str(r?.key);
    return key ? [{ key, name: str(r?.name) ?? key }] : [];
  });
}

export function pickStatuses(raw: unknown): JiraWorkflowStatus[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(row => {
    const r = record(row);
    const id = str(r?.id);
    return id ? [{ id, name: humanDisplayName(str(r?.name), "Unnamed status", id), category: str(r?.category) ?? "indeterminate" }] : [];
  });
}

export function pickJiraUsers(raw: unknown): JiraAssignableUser[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(row => {
    const r = record(row);
    const accountId = str(r?.accountId);
    if (!accountId) return [];
    const displayName = humanPersonName(str(r?.displayName), accountId);
    const avatarUrl = str(r?.avatarUrl);
    return [{ accountId, displayName, ...(avatarUrl ? { avatarUrl } : {}) }];
  });
}

export function pickPersonEntry(raw: unknown): ProjectPersonEntry | null {
  const r = record(raw);
  const personId = str(r?.personId);
  if (!r || !personId) return null;
  return {
    personId,
    name: str(r.name) ?? (personId === "you" ? "You" : "Person"),
    kind: r.kind === "member" ? "member" : "contact",
    jiraLinked: r.jiraLinked === true,
    jiraAccountId: str(r.jiraAccountId) ?? "",
    jiraDisplayName: str(r.jiraDisplayName) ?? "",
    jiraAvatarUrl: str(r.jiraAvatarUrl) ?? "",
    ...(num(r.createdAt) !== undefined ? { createdAt: num(r.createdAt) } : {}),
    ...(num(r.updatedAt) !== undefined ? { updatedAt: num(r.updatedAt) } : {}),
  };
}

export interface ProjectPeopleState {
  loading: boolean;
  jiraConnected: boolean;
  you: ProjectPersonEntry;
  people: ProjectPersonEntry[];
  error: string | null;
  reload(): Promise<void>;
}

const DEFAULT_YOU_ENTRY: ProjectPersonEntry = {
  personId: "you",
  name: "You",
  kind: "member",
  jiraLinked: false,
  jiraAccountId: "",
  jiraDisplayName: "",
  jiraAvatarUrl: "",
};

/** Live project people (stored with the project) and their active Jira links, refreshed on board.changed. */
export function useProjectPeople(
  projectId: string | null | undefined,
  explicitDoor?: JiraBoardDoor,
): ProjectPeopleState {
  const cleanProjectId = typeof projectId === "string" ? projectId.trim() : "";
  const door = resolveJiraDoor(explicitDoor);
  const available = Boolean(cleanProjectId && typeof door?.jiraListPeople === "function");
  const [state, setState] = useState<Omit<ProjectPeopleState, "reload"> & { projectId: string }>({
    projectId: cleanProjectId,
    loading: available,
    jiraConnected: false,
    you: DEFAULT_YOU_ENTRY,
    people: [],
    error: null,
  });
  const seq = useRef(0);
  const reload = useCallback(async () => {
    if (!cleanProjectId || !door?.jiraListPeople) return;
    const req = ++seq.current;
    try {
      const raw = record(await door.jiraListPeople({ projectId: cleanProjectId }));
      if (req !== seq.current) return;
      if (raw?.ok !== true) {
        setState(prev => ({
          projectId: cleanProjectId,
          loading: false,
          jiraConnected: prev.projectId === cleanProjectId ? prev.jiraConnected : false,
          you: prev.projectId === cleanProjectId ? prev.you : DEFAULT_YOU_ENTRY,
          people: prev.projectId === cleanProjectId ? prev.people : [],
          error: "People can't be read right now.",
        }));
        return;
      }
      const you = pickPersonEntry(raw.you) ?? DEFAULT_YOU_ENTRY;
      const people = (Array.isArray(raw.people) ? raw.people : [])
        .map(pickPersonEntry)
        .filter((p): p is ProjectPersonEntry => p !== null);
      setState({
        projectId: cleanProjectId,
        loading: false,
        jiraConnected: raw.jiraConnected === true,
        you,
        people,
        error: null,
      });
    } catch {
      if (req !== seq.current) return;
      setState(prev => ({
        projectId: cleanProjectId,
        loading: false,
        jiraConnected: prev.projectId === cleanProjectId ? prev.jiraConnected : false,
        you: prev.projectId === cleanProjectId ? prev.you : DEFAULT_YOU_ENTRY,
        people: prev.projectId === cleanProjectId ? prev.people : [],
        error: "People can't be read right now.",
      }));
    }
  }, [cleanProjectId, door]);

  useEffect(() => {
    seq.current++;
    setState({
      projectId: cleanProjectId,
      loading: available,
      jiraConnected: false,
      you: DEFAULT_YOU_ENTRY,
      people: [],
      error: null,
    });
    if (!available) return;
    void reload();
    const onChange = (event: Event) => {
      if (isJiraChange(event)) void reload();
    };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onChange);
    return () => {
      seq.current++;
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onChange);
    };
  }, [available, cleanProjectId, reload]);

  if (state.projectId !== cleanProjectId) {
    return {
      loading: available,
      jiraConnected: false,
      you: DEFAULT_YOU_ENTRY,
      people: [],
      error: null,
      reload,
    };
  }
  return {
    loading: state.loading,
    jiraConnected: state.jiraConnected,
    you: state.you,
    people: state.people,
    error: state.error,
    reload,
  };
}

export function pickSync(raw: unknown): JiraSyncView {
  const r = record(raw) ?? {};
  // The contract says a count; the backend sends the list of messages plus errorCount.
  const errorCount = num(r.errorCount) ?? (Array.isArray(r.errors) ? r.errors.length : num(r.errors) ?? 0);
  const view: JiraSyncView = { ok: r.ok === true, pushed: num(r.pushed) ?? 0, pulled: num(r.pulled) ?? 0, errorCount };
  const error = str(r.error);
  if (error) view.error = error;
  return view;
}

export function resolveJiraDoor(explicit?: JiraBoardDoor): JiraBoardDoor | undefined {
  if (explicit) return explicit;
  try {
    return currentActionItemsDoor() as JiraBoardDoor | undefined;
  } catch {
    return undefined;
  }
}

/** A Jira-relevant board change: explicit kind='jira', legacy jira=true, or a gap resync. */
function isJiraChange(event: Event): boolean {
  const detail = (event as CustomEvent).detail as Record<string, unknown> | null | undefined;
  if (!detail || typeof detail !== "object") return true;
  return detail.kind === "jira" || detail.jira === true || missedEvents(detail);
}

const JIRA_BOARD_OPEN_PULL_COOLDOWN_MS = 5_000;
const lastBoardOpenPullAt = new Map<string, number>();

export function resetJiraBoardOpenPullCooldownForTests(): void {
  lastBoardOpenPullAt.clear();
}

/**
 * Trigger a single non-blocking pull-only Jira refresh when the Action Board opens (or switches
 * to a project board), compensating for the backed-off 60s fallback poll cadence without polling
 * from the UI or pushing unlinked tickets.
 */
export function useJiraPullOnBoardOpen(
  active: boolean,
  projectId?: string | null,
  explicitDoor?: JiraBoardDoor,
): void {
  const cleanProjectId = typeof projectId === "string" && projectId.trim() ? projectId.trim() : undefined;
  useEffect(() => {
    if (!active) return;
    const door = resolveJiraDoor(explicitDoor);
    if (!door?.jiraSyncNow) return;
    const scopeKey = cleanProjectId ?? "*";
    const now = Date.now();
    const prev = lastBoardOpenPullAt.get(scopeKey) ?? 0;
    if (now - prev < JIRA_BOARD_OPEN_PULL_COOLDOWN_MS) return;
    lastBoardOpenPullAt.set(scopeKey, now);
    void Promise.resolve(
      door.jiraSyncNow({
        pullOnly: true,
        ...(cleanProjectId ? { projectId: cleanProjectId } : {}),
      }),
    ).catch(() => {});
  }, [active, cleanProjectId, explicitDoor]);
}

export type JiraBoardPhase = "unavailable" | "loading" | "error" | "ready";

export interface JiraBoardState {
  phase: JiraBoardPhase;
  connections: JiraConnectionView[];
  links: JiraLinkView[];
  error: string | null;
  reload(): Promise<void>;
}

/** Every connection and every project's routing, re-read on each Jira change. */
export function useJiraBoard(door: JiraBoardDoor | undefined): JiraBoardState {
  const available = typeof door?.jiraConnections === "function";
  const [state, setState] = useState<Omit<JiraBoardState, "reload">>({
    phase: available ? "loading" : "unavailable", connections: [], links: [], error: null,
  });
  const sequence = useRef(0);
  const reload = useCallback(async () => {
    if (!door?.jiraConnections) return;
    const request = ++sequence.current;
    try {
      const [rawConnections, rawLinks] = await Promise.all([
        door.jiraConnections(),
        door.jiraProjectLinks ? door.jiraProjectLinks({}) : Promise.resolve({ ok: true, links: [] }),
      ]);
      if (request !== sequence.current) return;
      const connections = record(rawConnections);
      const links = record(rawLinks);
      if (connections?.ok !== true) {
        setState(prev => ({ ...prev, phase: prev.phase === "ready" ? "ready" : "error",
          error: str(connections?.error) ?? "Could not read the Jira connections." }));
        return;
      }
      setState({
        phase: "ready",
        connections: (Array.isArray(connections.connections) ? connections.connections : [])
          .map(pickConnection).filter((c): c is JiraConnectionView => c !== null),
        links: (links?.ok === true && Array.isArray(links.links) ? links.links : [])
          .map(pickLink).filter((l): l is JiraLinkView => l !== null),
        error: null,
      });
    } catch (error) {
      if (request !== sequence.current) return;
      setState(prev => ({ ...prev, phase: prev.phase === "ready" ? "ready" : "error",
        error: messageOf(error) ?? "Could not read the Jira connections." }));
    }
  }, [door]);
  useEffect(() => {
    if (!available) {
      setState({ phase: "unavailable", connections: [], links: [], error: JIRA_UNAVAILABLE_MESSAGE });
      return;
    }
    void reload();
    const onChange = (event: Event) => { if (isJiraChange(event)) void reload(); };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onChange);
    return () => {
      sequence.current++;
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onChange);
    };
  }, [available, reload]);
  return { ...state, reload };
}

export type JiraAnswer<T = object> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * Create a connection, replace its token, or rename it. `token` is the only
 * secret: it goes to the runtime and is scrubbed from any error text.
 */
export async function connectJira(door: JiraBoardDoor | undefined, input: {
  connectionId?: string; label?: string; siteUrl?: string; email?: string; token?: string;
}): Promise<JiraAnswer<{ connectionId?: string }>> {
  if (!door?.jiraConnect) return { ok: false, error: JIRA_UNAVAILABLE_MESSAGE };
  const secret = input.token;
  try {
    const raw = record(await door.jiraConnect({
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.siteUrl !== undefined ? { siteUrl: input.siteUrl } : {}),
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(secret ? { token: secret } : {}),
    }));
    if (raw?.ok === true) {
      const connectionId = str(raw.connectionId);
      return connectionId ? { ok: true, connectionId } : { ok: true };
    }
    return { ok: false, error: redactSecret(str(raw?.error), secret) ?? "Could not connect to Jira." };
  } catch (error) {
    return { ok: false, error: redactSecret(messageOf(error), secret) ?? "Could not connect to Jira." };
  }
}

/** Run a board.jira_* call; refusals and throws both become `{ ok: false, error }`. */
export async function jiraCall<T>(
  run: (() => Promise<unknown>) | undefined,
  read: (raw: Record<string, unknown>) => T,
  fallback: string,
): Promise<JiraAnswer<{ value: T }>> {
  if (!run) return { ok: false, error: JIRA_UNAVAILABLE_MESSAGE };
  try {
    const raw = record(await run());
    if (raw?.ok !== true) return { ok: false, error: str(raw?.error) ?? fallback };
    return { ok: true, value: read(raw) };
  } catch (error) {
    return { ok: false, error: messageOf(error) ?? fallback };
  }
}

/** Ticks every `ms` so "2 min ago" stays true without asking the backend. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const handle = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(handle);
  }, [ms]);
  return now;
}

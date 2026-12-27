import {
  currentActionItemsVisit,
  getActiveProfile,
  getMessages,
  newSession,
  onTurnComplete,
  saveProfileBundle,
  sendMessage,
  supportsAgentExecution,
  type ProjectMeta,
  type RestoredMessage,
  type TurnCompletePayload,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import {
  normalizeEnum,
  normalizeAssignee,
  normalizeOrigin,
  normalizeStringArray,
  parseActionText,
  parseJsonObjectFromText,
  toDateKey,
  type ActionFilter,
  EMPTY_DRAFT,
  type DraftAction,
} from "./actionBoardModel";
import { columnsFor, columnsState } from "./actionBoardColumns";
import { OwnerRetiredError, currentBoardOwner, currentBoardVisit, isBoardVisitCurrent, type BoardVisit } from "./actionBoardStore";

const ACTION_BOARD_ASSISTANT_PROFILE_ID = "lens-action-board-assistant";
const ACTION_BOARD_ASSISTANT_TIMEOUT_MS = 90_000;

export async function createActionPatchesWithAssistant({
  assistantMessages,
  assistantSessionId,
  filter,
  projects,
  text,
}: {
  assistantMessages: RestoredMessage[];
  assistantSessionId: string | null;
  filter: ActionFilter;
  projects: ProjectMeta[];
  text: string;
}): Promise<{
  actions: Partial<DraftAction>[];
  messages: RestoredMessage[];
  sessionId: string;
}> {
  if (!supportsActionBoardAssistantRuntime()) {
    return createLocalActionBoardAssistantResult({
      assistantMessages,
      assistantSessionId,
      filter,
      projects,
      text,
    });
  }
  // Fenced to the visit it started on: after EVERY await,
  // here and inside its helpers (the profile read, the session creation, a
  // refused send and its fallback, the result, the messages), nothing more is
  // sent or read once Lens switched runtime. The prompt carries no board
  // columns (the column enrichment is omitted). This is a fence, not planner
  // isolation: the general assistant lifecycle is the hardening story.
  const visit = currentActionItemsVisit();
  const onVisit = () => {
    if (currentActionItemsVisit() !== visit) throw new Error("Lens switched runtime during the capture; nothing more was sent.");
  };
  const profileId = await ensureActionBoardAssistantProfile(onVisit);
  onVisit();
  const prompt = buildActionBoardAssistantPrompt({ filter, projects, text });
  let started: { task_id: string; session_id: string };
  try {
    started = assistantSessionId
      ? await sendActionBoardAssistantMessage(assistantSessionId, prompt, onVisit)
      : await startActionBoardAssistantSession(profileId, prompt, onVisit);
  } catch (error) {
    if (!isBackendBridgeError(error)) throw error;
    return createLocalActionBoardAssistantResult({
      assistantMessages,
      assistantSessionId,
      filter,
      projects,
      text,
    });
  }
  onVisit();
  const completed = await waitForActionBoardAssistantResult(
    started.task_id,
    started.session_id,
  );
  onVisit();
  if (completed.status !== "ok" || !completed.message?.content) {
    throw new Error(
      completed.error || "Action Board assistant did not return a response.",
    );
  }
  const patches = parseAssistantJsonActions(
    completed.message.content,
    projects,
  );
  if (patches.length === 0) {
    throw new Error("Action Board assistant returned no action items.");
  }
  const messages = await getMessages(started.session_id).catch(
    () => [] as RestoredMessage[],
  );
  onVisit();
  return { actions: patches, messages, sessionId: started.session_id };
}

function supportsActionBoardAssistantRuntime() {
  try {
    return supportsAgentExecution();
  } catch {
    return false;
  }
}

export function assistantHistoryDisplayContent(message: RestoredMessage) {
  if (message.role === "user") {
    const parsed = parseJsonObjectFromText(message.content);
    if (typeof parsed?.request === "string" && parsed.request.trim()) {
      return parsed.request.trim();
    }
    return message.content.trim();
  }
  return assistantDisplayContent(message.content);
}

function createLocalActionBoardAssistantResult({
  assistantMessages,
  assistantSessionId,
  filter,
  projects,
  text,
}: {
  assistantMessages: RestoredMessage[];
  assistantSessionId: string | null;
  filter: ActionFilter;
  projects: ProjectMeta[];
  text: string;
}) {
  const patch = parseActionText(text, filter, projects);
  const sessionId = assistantSessionId || "local-action-board-assistant";
  const now = Date.now();
  const payload = JSON.stringify({ actions: [patch] }, null, 2);
  const userMessage: RestoredMessage = {
    id: `local-user-${now}`,
    role: "user",
    content: JSON.stringify({ request: text }, null, 2),
    timestamp: now,
  };
  const assistantMessage: RestoredMessage = {
    id: `local-assistant-${now}`,
    role: "assistant",
    content: `Created 1 action. Desktop Lens will use the Action Board assistant agent for this capture.\n\n\`\`\`json\n${payload}\n\`\`\``,
    timestamp: now + 1,
  };
  return {
    actions: [patch],
    messages: [...assistantMessages, userMessage, assistantMessage],
    sessionId,
  };
}

function isBackendBridgeError(error: unknown) {
  return (
    error instanceof Error &&
    error.message.includes("Lens backend bridge is not available")
  );
}

async function sendActionBoardAssistantMessage(
  sessionId: string,
  prompt: string,
  onVisit: () => void = () => undefined,
): Promise<{ task_id: string; session_id: string }> {
  try {
    const started = await sendMessage(prompt, "call", sessionId);
    return { task_id: started.task_id, session_id: sessionId };
  } catch (error) {
    // A refusal that answers after Lens switched runtime starts nothing on the new one.
    onVisit();
    console.warn(
      "Could not continue Action Board assistant session; starting a new one.",
      error,
    );
    const profileId = await ensureActionBoardAssistantProfile(onVisit);
    onVisit();
    return startActionBoardAssistantSession(profileId, prompt, onVisit);
  }
}

async function ensureActionBoardAssistantProfile(onVisit: () => void = () => undefined) {
  const active = await getActiveProfile();
  onVisit();
  const provider = active.bundle.provider;
  if (!provider) {
    throw new Error(
      "Choose a runtime profile before using aided Action Board capture.",
    );
  }
  await saveProfileBundle({
    name: "Action Board Assistant",
    provider,
    scaffold_profile_id: null,
    instructions: ACTION_BOARD_ASSISTANT_INSTRUCTIONS,
    scaffolds: [],
    scaffold_configs: {},
    call_mode: "call",
    agent_settings: {
      ...(active.bundle.agent_settings ?? {}),
      reasoning_effort: "low",
      max_tool_hops: 0,
    },
    profile_id: ACTION_BOARD_ASSISTANT_PROFILE_ID,
    // Machine-owned: keep it out of the user's profile picker + active pointer.
    provenance: { origin: "extension", owner: "action-board" },
  });
  return ACTION_BOARD_ASSISTANT_PROFILE_ID;
}

async function startActionBoardAssistantSession(
  profileId: string,
  prompt: string,
  onVisit: () => void = () => undefined,
): Promise<{ task_id: string; session_id: string }> {
  const init = await newSession("", [], undefined, undefined, undefined, profileId, false);
  // The session answered: the prompt is sent only on the visit that asked for it.
  onVisit();
  const sessionId = init.session_id;
  if (!sessionId) {
    throw new Error("Action Board assistant session was not created.");
  }
  const started = await sendMessage(prompt, "call", sessionId);
  return { task_id: started.task_id, session_id: sessionId };
}

async function waitForActionBoardAssistantResult(
  taskId: string,
  sessionId: string,
): Promise<TurnCompletePayload> {
  return await Promise.race([
    waitForActionBoardAssistantTurn(taskId),
    pollActionBoardAssistantSession(taskId, sessionId),
  ]);
}

function waitForActionBoardAssistantTurn(
  taskId: string,
): Promise<TurnCompletePayload> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unlisten: (() => void) | undefined;
    const timeout = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      unlisten?.();
      reject(new Error("Action Board assistant timed out."));
    }, ACTION_BOARD_ASSISTANT_TIMEOUT_MS);

    void onTurnComplete((payload) => {
      if (payload.task_id !== taskId || settled) return;
      settled = true;
      window.clearTimeout(timeout);
      unlisten?.();
      resolve(payload);
    })
      .then((off) => {
        unlisten = off;
      })
      .catch((error: unknown) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        reject(error);
      });
  });
}

async function pollActionBoardAssistantSession(
  taskId: string,
  sessionId: string,
): Promise<TurnCompletePayload> {
  const startedAt = Date.now();
  let lastAssistantMessage: RestoredMessage | null = null;
  while (Date.now() - startedAt < ACTION_BOARD_ASSISTANT_TIMEOUT_MS) {
    const messages = await getMessages(sessionId).catch(
      () => [] as RestoredMessage[],
    );
    const assistantMessage = [...messages]
      .reverse()
      .find((message) => message.role === "assistant");
    if (
      assistantMessage?.content &&
      assistantMessage.id !== lastAssistantMessage?.id
    ) {
      const parsed = parseJsonObjectFromText(assistantMessage.content);
      if (parsed?.actions) {
        return {
          task_id: taskId,
          status: "ok",
          session_id: sessionId,
          message: {
            id: assistantMessage.id,
            role: "assistant",
            content: assistantMessage.content,
            timestamp: assistantMessage.timestamp,
          },
        };
      }
      lastAssistantMessage = assistantMessage;
    }
    await sleep(750);
  }
  throw new Error("Action Board assistant timed out.");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

const ACTION_BOARD_ASSISTANT_INSTRUCTIONS = `You are the Action Board capture assistant inside Lens.

You are allowed to talk with the human. Be brief, concrete, and helpful.
Your job is to turn the human's natural-language capture into Action Board items.
If the request is ambiguous, still create the best action item and mention what is missing.

Every response must end with a fenced json block containing the machine-readable actions payload.
The human-facing sentence before the json should be short.

Rules:
- Do not add unrelated commentary.
- Split multiple concrete actions into multiple items.
- Preserve wording unless cleanup is needed.
- Use owner "agent" only when the user explicitly says agent/automate/background/run.
- Use owner "human" when the user explicitly assigns a person or manual follow-up.
- Otherwise use owner "unassigned".
- Use executionMode "run_in_background" for agent-owned work, "manual" for human/unassigned work, and "assist_in_chat" only when the user asks for help drafting/planning.
- Dates must be ISO yyyy-mm-dd when present. Leave unknown dates empty.
- Match projects by the provided project names when possible.
- Leave status empty: the board puts a new ticket in its own start column.

Payload schema:
\`\`\`json
{
  "actions": [
    {
      "title": "required short title",
      "description": "optional detail",
      "owner": "unassigned | human | agent | mixed",
      "executionMode": "manual | assist_in_chat | run_in_background",
      "status": "",
      "priority": "urgent | high | medium | low | none",
      "source": "lens | linear",
      "project": "",
      "egregoreProjectId": "",
      "assignee": {"type": "user | profile | squad", "id": ""},
      "acceptance_criteria": "",
      "origin": {"type": "user | agent | plan | comment | autopilot", "id": ""},
      "labels": ["optional", "tags"],
      "dueDate": "",
      "repo": "",
      "repoUrl": "",
      "branch": "",
      "linkedFile": "",
      "linkedPullRequest": "",
      "linkedIssue": "",
      "linearKey": "",
      "linearUrl": ""
    }
  ]
}
\`\`\``;

function buildActionBoardAssistantPrompt({
  filter,
  projects,
  text,
}: {
  filter: ActionFilter;
  projects: ProjectMeta[];
  text: string;
}) {
  return JSON.stringify(
    {
      request: text,
      currentFilter: filter,
      today: toDateKey(new Date()),
      projects: projects.map((project) => ({
        id: project.id,
        name: project.name,
      })),
    },
    null,
    2,
  );
}

export function parseAssistantJsonActions(
  content: string,
  projects: ProjectMeta[],
): Partial<DraftAction>[] {
  const payload = parseJsonObjectFromText(content);
  const rawActions = Array.isArray(payload?.actions) ? payload.actions : [];
  return rawActions
    .map((raw) => normalizeAssistantActionPatch(raw, projects))
    .filter((patch) => Boolean(patch.title?.trim()));
}

/**
 * A capture that stopped part way: `committed` were created (never created
 * again: a retry of the same patches skips them), `remaining` were not, and
 * the message is the store's own (or the runtime switch that stopped it).
 */
export class CaptureIncompleteError extends Error {
  constructor(
    message: string,
    readonly committed: PersistedActionItem[],
    readonly remaining: Partial<DraftAction>[],
  ) {
    super(message);
  }
}

// What each patch became, and the id it was first sent with: a retry of the
// same patch reuses both, so an accepted ticket is never created twice.
const committedPatches = new WeakMap<object, PersistedActionItem>();
const patchIds = new WeakMap<object, string>();

type CreateDoor = (
  item: PersistedActionItem,
  owner?: ReturnType<typeof currentBoardOwner>,
  visit?: BoardVisit,
) => Promise<PersistedActionItem>;

/**
 * The assistant's tickets through the store's create door, one by one, all
 * to the VISIT current when the capture started (its door and runtime
 * installation; board split (a)): it stops before any further
 * write once Lens switched runtime, A to B to the same A included. An absent status is sent empty (the store
 * applies the project's own start column), an explicit one exactly as
 * written. A refusal or a switch rejects with CaptureIncompleteError, naming
 * the committed prefix and the unresolved remainder; nothing refused is kept.
 */
export async function createAssistantItems(
  patches: Partial<DraftAction>[],
  defaults: Partial<DraftAction>,
  create: CreateDoor,
  now = Date.now(),
  visit: BoardVisit | null = currentBoardVisit(),
): Promise<PersistedActionItem[]> {
  const owner = visit?.door ?? currentBoardOwner();
  const created: PersistedActionItem[] = [];
  for (const [index, patch] of patches.entries()) {
    const done = committedPatches.get(patch);
    if (done) {
      created.push(done);
      continue;
    }
    if (visit ? !isBoardVisitCurrent(visit) : currentBoardOwner() !== owner) {
      throw new CaptureIncompleteError(
        `Lens switched runtime: ${created.length} of ${patches.length} created; the rest were not sent.`,
        created,
        patches.slice(index),
      );
    }
    let id = patchIds.get(patch);
    if (!id) {
      id = `action-${now}-${index}`;
      patchIds.set(patch, id);
    }
    const item = {
      ...EMPTY_DRAFT,
      ...patch,
      ...defaults,
      id,
      title: patch.title?.trim() || "",
      source: patch.source ?? "lens",
      metadata: { ...patch.metadata, ticketType: "issue" },
      createdAt: now + index,
      updatedAt: now + index,
    } as PersistedActionItem;
    try {
      const result = await create({ ...item, status: patch.status ?? "" }, owner, visit ?? undefined);
      committedPatches.set(patch, result);
      created.push(result);
    } catch (error) {
      if (error instanceof OwnerRetiredError) {
        if (error.committed) committedPatches.set(patch, error.committed);
        throw new CaptureIncompleteError(
          `Lens switched runtime: ${created.length + (error.committed ? 1 : 0)} of ${patches.length} created there; the rest were not sent.`,
          error.committed ? [...created, error.committed] : created,
          patches.slice(index + 1),
        );
      }
      throw new CaptureIncompleteError(error instanceof Error ? error.message : String(error), created, patches.slice(index));
    }
  }
  return created;
}

/**
 * The status the assistant set, checked against the item's board: a column
 * that board has is kept; none starts in the board's start column; an
 * explicit status the (read) board does not have is refused, never turned
 * into the start column. While the board is not read, an id is passed on
 * for the store to accept or refuse.
 */
function assistantStatus(value: unknown, scope: string): string | undefined {
  const board = columnsFor(scope || "");
  // Absent stays absent: the store applies the project's own start column.
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string" && board.columns.some((column) => column.id === value)) return value;
  if (typeof value === "string" && columnsState(scope || "") !== "loaded") return value;
  throw new Error(
    `The assistant chose a column its board does not have: ${JSON.stringify(value)}. Nothing was created; ask again or pick one of: ${board.columns.map((column) => column.name).join(", ")}.`,
  );
}

function normalizeAssistantActionPatch(
  raw: unknown,
  projects: ProjectMeta[],
): Partial<DraftAction> {
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const projectName = readAssistantString(record.project);
  const projectId = readAssistantString(record.egregoreProjectId);
  const project =
    projects.find((candidate) => candidate.id === projectId) ??
    projects.find(
      (candidate) =>
        projectName &&
        candidate.name.toLowerCase() === projectName.toLowerCase(),
    );

  return {
    title: readAssistantString(record.title),
    description: readAssistantString(record.description),
    owner: normalizeEnum(
      record.owner,
      ["unassigned", "human", "agent", "mixed"] as const,
      "unassigned",
    ),
    executionMode: normalizeEnum(
      record.executionMode,
      ["manual", "assist_in_chat", "run_in_background"] as const,
      record.owner === "agent" ? "run_in_background" : "manual",
    ),
    priority: normalizeEnum(
      record.priority,
      ["urgent", "high", "medium", "low", "none"] as const,
      "medium",
    ),
    source: normalizeEnum(
      record.source,
      ["lens", "linear", "ticktick"] as const,
      "lens",
    ),
    project: project?.name ?? projectName,
    egregoreProjectId: project?.id ?? projectId,
    // Only a column of the item's own board; anything else starts where new tickets start.
    ...(assistantStatus(record.status, project?.id ?? projectId) === undefined
      ? {}
      : { status: assistantStatus(record.status, project?.id ?? projectId) }),
    assignee: normalizeAssignee(record.assignee),
    acceptance_criteria: readAssistantString(record.acceptance_criteria),
    origin: normalizeOrigin(record.origin),
    labels: normalizeStringArray(record.labels),
    dueDate: readAssistantString(record.dueDate),
    repo: readAssistantString(record.repo),
    repoUrl: readAssistantString(record.repoUrl),
    branch: readAssistantString(record.branch),
    linkedFile: readAssistantString(record.linkedFile),
    linkedPullRequest: readAssistantString(record.linkedPullRequest),
    linkedIssue: readAssistantString(record.linkedIssue),
    linearKey: readAssistantString(record.linearKey),
    linearUrl: readAssistantString(record.linearUrl),
    externalId:
      readAssistantString(record.externalId) ||
      readAssistantString(record.linearKey),
  };
}

function readAssistantString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function assistantDisplayContent(content: string) {
  const withoutFence = content
    .replace(/```(?:json)?\s*{\s*"actions"[\s\S]*?}\s*```/gi, "")
    .trim();
  if (withoutFence) return withoutFence;
  const parsed = parseJsonObjectFromText(content);
  const actions = Array.isArray(parsed?.actions) ? parsed.actions : [];
  if (actions.length === 1) return "Created 1 action.";
  if (actions.length > 1) return `Created ${actions.length} actions.`;
  return content.trim();
}

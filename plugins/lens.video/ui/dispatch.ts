import type { PluginInteropAPI } from "@lens/plugin";

const route = { pluginId: "lens.nexus", contract: "lens.nexus.range", version: 1 };

export type EditorAgent = {
  agentId: string;
  sessionId: string;
  name: string;
  harness?: string;
  state?: string;
};

export type PreparedEditor = {
  target: string;
  agentId: string;
  sessionId: string;
  name: string;
};

export type ProposalPollResult = {
  proposal: string;
  state?: "queued" | "working" | "ready";
  activity?: string;
};

export type EditorListResult = {
  editors: EditorAgent[];
  accessDenied: boolean;
};

export class EditorAccessDeniedError extends Error {
  readonly accessDenied = true;
  constructor() {
    super("Video needs permission to reach Nexus agents. Click Review access to allow it.");
    this.name = "EditorAccessDeniedError";
  }
}

function isInteropDenied(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === "denied";
}

export function extractMentionedAgentName(body: string): string | undefined {
  const match = body.match(/(?:^|\s)@([A-Za-z0-9][A-Za-z0-9._-]{0,63})\b/);
  return match?.[1];
}

export async function listEditorsWithStatus(
  plugins: PluginInteropAPI,
  signal?: AbortSignal,
): Promise<EditorListResult> {
  try {
    const result = await plugins.invoke({ ...route, operation: "editors", args: {} }, { signal });
    if (result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.editors)) {
      const editors = result.editors.filter(
        (e: unknown): e is EditorAgent =>
          !!e && typeof e === "object" && !Array.isArray(e) &&
          typeof (e as EditorAgent).agentId === "string" &&
          typeof (e as EditorAgent).sessionId === "string" &&
          typeof (e as EditorAgent).name === "string",
      );
      return { editors, accessDenied: false };
    }
  } catch (err) {
    if (isInteropDenied(err)) {
      return { editors: [], accessDenied: true };
    }
    /* Never expose internal provider diagnostics. */
  }
  return { editors: [], accessDenied: false };
}

export async function listEditors(plugins: PluginInteropAPI, signal?: AbortSignal): Promise<EditorAgent[]> {
  const { editors } = await listEditorsWithStatus(plugins, signal);
  return editors;
}

export async function prepareEditor(
  plugins: PluginInteropAPI,
  selector: { agentId?: string; preferredName?: string } = {},
  signal?: AbortSignal,
): Promise<PreparedEditor> {
  try {
    const args: Record<string, string> = {};
    if (selector.agentId) args.agentId = selector.agentId;
    else if (selector.preferredName) args.preferredName = selector.preferredName;
    const result = await plugins.invoke({ ...route, operation: "prepare", args }, { signal });
    if (result && typeof result === "object" && !Array.isArray(result) &&
      typeof result.target === "string" && typeof result.sessionId === "string" &&
      typeof result.name === "string") {
      const agentId = typeof result.agentId === "string" ? result.agentId : "";
      return { target: result.target, agentId, sessionId: result.sessionId, name: result.name };
    }
  } catch (err) {
    if (isInteropDenied(err)) {
      throw new EditorAccessDeniedError();
    }
    /* Never expose internal provider diagnostics. */
  }
  throw Error("Cannot confirm an editing agent session. Check Nexus and Plugin access (Plugins › Access).");
}

export async function dispatchEditor(
  plugins: PluginInteropAPI,
  target: string,
  brief: string,
  requestId: string,
  skill?: string,
  signal?: AbortSignal,
): Promise<{ messageId: string }> {
  const args: Record<string, string> = { target, brief, requestId };
  if (skill) args.skill = skill;
  const result = await plugins.invoke({ ...route, operation: "dispatch", args }, { signal });
  if (result && typeof result === "object" && !Array.isArray(result) &&
    typeof result.messageId === "string" && result.messageId) {
    return { messageId: result.messageId };
  }
  throw Error("Unconfirmed");
}

export async function pollProposal(
  plugins: PluginInteropAPI,
  messageId: string,
  signal?: AbortSignal,
): Promise<ProposalPollResult> {
  const result = await plugins.invoke({ ...route, operation: "proposal", args: { messageId } }, { signal });
  if (result && typeof result === "object" && !Array.isArray(result) && typeof result.proposal === "string") {
    return {
      proposal: result.proposal,
      state: result.state === "queued" || result.state === "working" || result.state === "ready" ? result.state : undefined,
      activity: typeof result.activity === "string" ? result.activity : undefined,
    };
  }
  return { proposal: "" };
}

export async function openEditorChat(plugins: PluginInteropAPI, suggestedName?: string, signal?: AbortSignal) {
  await plugins.invoke({
    pluginId: "lens.nexus",
    contract: "lens.nexus.chat",
    version: 1,
    operation: "open",
    args: suggestedName ? { suggestedName: suggestedName.slice(0, 128) } : {},
  }, { signal });
}

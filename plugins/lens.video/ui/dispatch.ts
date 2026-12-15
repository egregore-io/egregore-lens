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

export async function listEditors(plugins: PluginInteropAPI, signal?: AbortSignal): Promise<EditorAgent[]> {
  try {
    const result = await plugins.invoke({ ...route, operation: "editors", args: {} }, { signal });
    if (result && typeof result === "object" && !Array.isArray(result) && Array.isArray(result.editors)) {
      return result.editors.filter(
        (e: unknown): e is EditorAgent =>
          !!e && typeof e === "object" && !Array.isArray(e) &&
          typeof (e as EditorAgent).agentId === "string" &&
          typeof (e as EditorAgent).sessionId === "string" &&
          typeof (e as EditorAgent).name === "string",
      );
    }
  } catch { /* Never expose internal provider diagnostics. */ }
  return [];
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
  } catch { /* Never expose internal provider diagnostics. */ }
  throw Error("Cannot confirm an editing agent session. Check Nexus and Review access in Video settings.");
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

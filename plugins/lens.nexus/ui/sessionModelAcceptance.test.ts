import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  NexusSessionModelState,
  type AppliedSessionModel,
  type DesiredSessionModelSelection,
  type SessionModelBinding,
  type SessionModelCatalog,
} from "./sessionModelState";

const binding = (
  gateway: string,
  agentId: string,
  sessionId: string,
): SessionModelBinding => ({ gateway, agentId, sessionId });

const catalog = (
  target: SessionModelBinding,
  {
    revision = "catalog-1",
    runtimeId = `runtime:${target.sessionId}`,
    adapterGeneration = "adapter-1",
  }: Readonly<{
    revision?: string;
    runtimeId?: string;
    adapterGeneration?: string;
  }> = {},
): SessionModelCatalog => ({
  agentId: target.agentId,
  sessionId: target.sessionId,
  runtimeId,
  adapterGeneration,
  catalogRevision: revision,
  availability: "selectable",
  models: [
    {
      id: "model-one",
      displayName: "Model One",
      options: [
        {
          id: "effort",
          displayName: "Effort",
          values: ["low", "high"],
        },
      ],
    },
    {
      id: "model-two",
      displayName: "Model Two",
    },
  ],
});

const desired = (
  modelId: string,
  options?: Readonly<Record<string, string>>,
): DesiredSessionModelSelection => ({
  catalogRevision: "catalog-1",
  modelId,
  ...(options ? { options } : {}),
});

const applied = (
  target: SessionModelBinding,
  modelId: string,
  nativeAckId: string,
  options?: Readonly<Record<string, string>>,
): AppliedSessionModel => ({
  catalogRevision: "catalog-1",
  modelId,
  ...(options ? { options } : {}),
  runtimeId: `runtime:${target.sessionId}`,
  adapterGeneration: "adapter-1",
  nativeAckId,
});

const authority = {
  callerId: "s_operator",
  callerKind: "local.human",
  callerName: "Operator",
  callerSessionId: "s_operator",
} as const;

const completedReceipt = (
  target: SessionModelBinding,
  clientId: string,
  result: AppliedSessionModel,
) => ({
  ...authority,
  commandKind: "harness.prompt",
  commandId: `cmd:${clientId}`,
  clientId,
  sessionId: target.sessionId,
  state: "completed" as const,
  revision: 2,
  seq: 2,
  result: { delivered: true, appliedModel: result },
});

const failedReceipt = (target: SessionModelBinding, clientId: string) => ({
  ...authority,
  commandKind: "harness.prompt",
  commandId: `cmd:${clientId}`,
  clientId,
  sessionId: target.sessionId,
  state: "failed" as const,
  revision: 2,
  seq: 2,
  error: { code: -32001, message: "native model application failed" },
});

describe("C33 Nexus session model selection acceptance", () => {
  it("isolates state across Gateway, stable-agent, and runtime-session identity", () => {
    const state = new NexusSessionModelState();
    const targets = [
      binding("http://gateway-a", "agent-one", "session-one"),
      binding("http://gateway-a", "agent-two", "session-one"),
      binding("http://gateway-a", "agent-one", "session-two"),
      binding("http://gateway-b", "agent-one", "session-one"),
    ];

    targets.forEach((target, index) => {
      expect(
        state.replaceCatalog(
          target,
          catalog(target, { revision: `catalog-${index + 1}` }),
        ),
      ).toBe(true);
    });

    expect(
      targets.map(
        (target) => state.getSnapshot(target).catalog?.catalogRevision,
      ),
    ).toEqual(["catalog-1", "catalog-2", "catalog-3", "catalog-4"]);

    state.replaceBinding(targets[0], targets[3]);
    expect(state.getSnapshot(targets[0]).catalog).toBeNull();
    expect(state.getSnapshot(targets[1]).catalog?.catalogRevision).toBe(
      "catalog-2",
    );
    expect(state.getSnapshot(targets[2]).catalog?.catalogRevision).toBe(
      "catalog-3",
    );
  });

  it("keeps same-text prompts correlated to their frozen selections under out-of-order terminals", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "agent-one", "session-one");
    state.replaceCatalog(target, catalog(target));

    state.setDesired(target, desired("model-one", { effort: "high" }));
    const first = state.freezePrompt(target, {
      clientMessageId: "client-one",
      text: "same text",
    });

    state.setDesired(target, desired("model-two"));
    const second = state.freezePrompt(target, {
      clientMessageId: "client-two",
      text: "same text",
    });

    expect(first?.selection).toMatchObject({
      modelId: "model-one",
      options: { effort: "high" },
    });
    expect(second?.selection).toMatchObject({ modelId: "model-two" });

    expect(
      state.acceptReceipt(
        target,
        completedReceipt(
          target,
          "client-two",
          applied(target, "model-two", "native-two"),
        ),
      ),
    ).toBe(true);
    expect(
      state.acceptReceipt(target, failedReceipt(target, "client-one")),
    ).toBe(true);

    expect(state.getSnapshot(target).reportedActive?.modelId).toBe("model-two");
    expect(state.getSnapshot(target).retryDraft).toMatchObject({
      clientMessageId: "client-one",
      text: "same text",
      selection: {
        modelId: "model-one",
        options: { effort: "high" },
      },
    });
  });

  it("updates active truth only from exact completed native proof", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "agent-one", "session-one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired("model-one", { effort: "high" }));
    state.freezePrompt(target, {
      clientMessageId: "client-one",
      text: "configured prompt",
    });

    expect(state.getSnapshot(target).reportedActive).toBeNull();
    expect(
      state.acceptReceipt(target, {
        ...authority,
        commandKind: "harness.prompt",
        commandId: "cmd:client-one",
        clientId: "client-one",
        sessionId: target.sessionId,
        state: "completed",
        revision: 2,
        seq: 2,
        result: {
          delivered: true,
          modelSelection: {
            catalogRevision: "catalog-1",
            modelId: "model-one",
          },
        },
      }),
    ).toBe(false);
    expect(state.getSnapshot(target).reportedActive).toBeNull();

    expect(
      state.acceptReceipt(
        target,
        completedReceipt(
          target,
          "client-one",
          applied(target, "model-one", "native-one", { effort: "high" }),
        ),
      ),
    ).toBe(true);
    expect(state.getSnapshot(target).reportedActive?.nativeAckId).toBe(
      "native-one",
    );
  });

  it("preserves the failed frozen draft and rejects retry after catalog drift", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "agent-one", "session-one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired("model-one", { effort: "high" }));
    state.freezePrompt(target, {
      clientMessageId: "client-failed",
      text: "retry this exact prompt",
    });
    state.acceptReceipt(target, failedReceipt(target, "client-failed"));
    const failed = state.getSnapshot(target).retryDraft;

    state.setDesired(target, desired("model-two"));
    const retry = state.freezeRetry(target, "client-retry");
    expect(retry).toMatchObject({
      clientMessageId: "client-retry",
      text: "retry this exact prompt",
      selection: {
        modelId: "model-one",
        options: { effort: "high" },
      },
    });
    state.rollbackRetry(target, "client-retry");

    state.replaceCatalog(
      target,
      catalog(target, {
        revision: "catalog-2",
        runtimeId: "runtime:replacement",
        adapterGeneration: "adapter-2",
      }),
    );
    expect(state.freezeRetry(target, "client-stale")).toBeNull();
    expect(state.getSnapshot(target).retryDraft).toBe(failed);
    expect(state.getSnapshot(target).reportedActive).toBeNull();
  });

  it("keeps the portable client and Lens integration free of harness model authority", () => {
    const root = resolve(process.cwd(), "plugins/lens.nexus");
    const portableRoot = join(root, "lens_nexus");
    const pythonSources = collectFiles(portableRoot, ".py");
    const portable = pythonSources
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");

    expect(portable).not.toMatch(
      /\b(?:claude|codex|hermes|opencode)\b|(?:set|select|apply)_model/i,
    );
    expect(portable).not.toContain("lens_nexus_plugin");

    const integrationPaths = [
      "lens_nexus_plugin/backend.py",
      "ui/chatContract.ts",
      "ui/components/Conversation.tsx",
      "ui/runtime.ts",
    ].map((path) => join(root, path));
    const integration = integrationPaths
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");

    expect(integration).not.toMatch(
      /\b(?:selectModel|applyModel|select_model|apply_model|set_model)\b/,
    );
    expect(
      pythonSources.map((path) => relative(portableRoot, path)),
    ).not.toContain("harnesses/base.py");
  });
});

function collectFiles(root: string, suffix: string): string[] {
  const paths: string[] = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) {
      paths.push(...collectFiles(path, suffix));
    } else if (path.endsWith(suffix)) {
      paths.push(path);
    }
  }
  return paths;
}

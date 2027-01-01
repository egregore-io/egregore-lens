import { describe, expect, it } from "vitest";
import {
  NexusSessionModelState,
  type DesiredSessionModelSelection,
  type FrozenSessionModelSelection,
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
  revision = "catalog-1",
): SessionModelCatalog => ({
  agentId: target.agentId,
  sessionId: target.sessionId,
  runtimeId: `runtime:${target.sessionId}`,
  adapterGeneration: "adapter-1",
  catalogRevision: revision,
  availability: "selectable",
  models: [
    {
      id: "target-model",
      displayName: "Target model",
      options: [
        {
          id: "effort",
          displayName: "Effort",
          values: ["low", "high"],
        },
      ],
    },
  ],
});

const selection = (
  target: SessionModelBinding,
  revision = "catalog-1",
): FrozenSessionModelSelection => ({
  catalogRevision: revision,
  modelId: "target-model",
  options: { effort: "high" },
  expectedSessionId: target.sessionId,
  expectedRuntimeId: `runtime:${target.sessionId}`,
  expectedAdapterGeneration: "adapter-1",
});

const desired = (revision = "catalog-1"): DesiredSessionModelSelection => ({
  catalogRevision: revision,
  modelId: "target-model",
  options: { effort: "high" },
});

const receiptAuthority = {
  callerId: "s_human",
  callerKind: "local.human",
  callerName: "Operator",
  callerSessionId: "s_human",
} as const;

describe("NexusSessionModelState", () => {
  it("revokes caller claims without clearing desired, native proof, or bounded frozen originals", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "native-command",
      clientId: "native-client",
      sessionId: "s_one",
      state: "completed",
      seq: 1,
      revision: 1,
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "target-model",
          options: { effort: "high" },
          runtimeId: "runtime:s_one",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-proof",
        },
      },
    });
    const before = state.getSnapshot(target);
    expect(before.reportedActive?.nativeAckId).toBe("native-proof");
    const original = state.freezePrompt(target, {
      clientMessageId: "same",
      text: "OLD original",
    })!;
    state.invalidateCallerCorrelations();
    expect(state.getSnapshot(target)).toEqual(before);
    expect(state.isFrozenPromptPending(target, original)).toBe(false);
    const current = state.freezePrompt(target, {
      clientMessageId: "same",
      text: "NEW original",
    })!;
    expect(state.cancelFrozenPrompt(target, original)).toBe(false);
    expect(state.isFrozenPromptPending(target, current)).toBe(true);
    expect(original.text).toBe("OLD original");
    expect(original.selection).toEqual(selection(target));
    expect([...(state as any).pending.values()]).toEqual(
      expect.arrayContaining([original, current]),
    );
  });
  it.each([-32011, -32001, -32002, 400])(
    "durable failure %s retires the original without authorizing a fresh model retry",
    (code) => {
      const state = new NexusSessionModelState();
      const target = binding("http://gateway-a", "a_one", "s_one");
      state.replaceCatalog(target, catalog(target));
      state.setDesired(target, desired());
      const frozen = state.freezePrompt(target, {
        clientMessageId: "original",
        text: "original text",
      })!;
      expect(
        state.acceptReceipt(target, {
          ...receiptAuthority,
          commandKind: "harness.prompt",
          commandId: "cmd",
          clientId: "original",
          sessionId: "s_one",
          state: "failed",
          revision: 1,
          seq: 2,
          error: { code, message: "not proof of zero effects" },
        }),
      ).toBe(true);
      expect(state.getSnapshot(target).retryDraft).toBeNull();
      expect(state.getSnapshot(target).reportedActive).toBeNull();
      expect(state.getSnapshot(target).desired).toEqual(desired());
      expect(state.isFrozenPromptPending(target, frozen)).toBe(false);
      expect(state.freezeRetry(target, "fresh")).toBeNull();
    },
  );
  it("isolates equal display names by gateway, stable agent, and runtime session", () => {
    const state = new NexusSessionModelState();
    const targets = [
      binding("http://gateway-a", "a_one", "s_shared"),
      binding("http://gateway-a", "a_two", "s_shared"),
      binding("http://gateway-a", "a_one", "s_second"),
      binding("http://gateway-b", "a_one", "s_shared"),
    ];

    targets.forEach((target, index) => {
      state.replaceCatalog(target, catalog(target, `catalog-${index}`));
    });

    expect(
      targets.map(
        (target) => state.getSnapshot(target).catalog?.catalogRevision,
      ),
    ).toEqual(["catalog-0", "catalog-1", "catalog-2", "catalog-3"]);
  });

  it.each([
    binding("http://gateway-b", "a_one", "s_one"),
    binding("http://gateway-a", "a_two", "s_one"),
    binding("http://gateway-a", "a_one", "s_two"),
  ])(
    "invalidates catalog, desired, and reported active on binding change to %o",
    (second) => {
      const state = new NexusSessionModelState();
      const first = binding("http://gateway-a", "a_one", "s_one");
      state.replaceCatalog(first, catalog(first));
      state.setDesired(first, desired());
      state.freezePrompt(first, {
        clientMessageId: "client-1",
        text: "first",
      });
      state.acceptReceipt(first, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-1",
        clientId: "client-1",
        sessionId: "s_one",
        state: "completed",
        revision: 1,
        seq: 2,
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            options: { effort: "high" },
            runtimeId: "runtime:s_one",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-1",
          },
        },
      });

      state.replaceBinding(first, second);

      expect(state.getSnapshot(first)).toMatchObject({
        catalog: null,
        desired: null,
        reportedActive: null,
        retryDraft: null,
      });
      expect(state.getSnapshot(second)).toMatchObject({
        catalog: null,
        desired: null,
        reportedActive: null,
        retryDraft: null,
      });
    },
  );

  it("keeps desired mutable while a frozen prompt retains its exact selection", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());

    const frozen = state.freezePrompt(target, {
      clientMessageId: "client-1",
      text: "same text",
    });
    state.setDesired(target, {
      ...desired(),
      options: { effort: "low" },
    });

    expect(frozen?.selection.options).toEqual({ effort: "high" });
    expect(state.getSnapshot(target).desired?.options).toEqual({
      effort: "low",
    });
  });

  it("accepts a target-declared free-form option axis", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, {
      ...catalog(target),
      models: [
        {
          id: "target-model",
          displayName: "Target model",
          options: [{ id: "tier", displayName: "Tier" }],
        },
      ],
    });

    expect(
      state.setDesired(target, {
        catalogRevision: "catalog-1",
        modelId: "target-model",
        options: { tier: "machine-offered-value" },
      }),
    ).toBe(true);
  });

  it("updates reported active only from a valid completed native receipt", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-1",
      text: "configured",
    });

    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_one",
      state: "started",
      revision: 1,
      seq: 1,
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "target-model",
          runtimeId: "runtime:s_one",
          adapterGeneration: "adapter-1",
          nativeAckId: "requested-not-proof",
        },
      },
    });
    expect(state.getSnapshot(target).reportedActive).toBeNull();

    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_one",
      state: "completed",
      revision: 2,
      seq: 2,
      result: {
        delivered: true,
        appliedModel: {
          catalogRevision: "catalog-1",
          modelId: "target-model",
          options: { effort: "high" },
          runtimeId: "runtime:s_one",
          adapterGeneration: "adapter-1",
          nativeAckId: "native-1",
        },
      },
    });

    expect(state.getSnapshot(target).reportedActive).toEqual({
      catalogRevision: "catalog-1",
      modelId: "target-model",
      options: { effort: "high" },
      runtimeId: "runtime:s_one",
      adapterGeneration: "adapter-1",
      nativeAckId: "native-1",
    });
  });

  it("does not interpret a request-shaped prompt result as native proof", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-request",
      text: "configured",
    });

    expect(
      state.acceptReceipt(target, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-request",
        clientId: "client-request",
        sessionId: "s_one",
        state: "completed",
        revision: 2,
        seq: 2,
        result: {
          delivered: true,
          modelSelection: selection(target),
        },
      }),
    ).toBe(false);
    expect(state.getSnapshot(target).reportedActive).toBeNull();
  });

  it("retires a failed frozen prompt without offering retry or changing desired", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-1",
      text: "retry exactly",
    });

    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "model apply failed" },
    });

    expect(state.getSnapshot(target).retryDraft).toBeNull();
    expect(state.getSnapshot(target).desired).toEqual(desired());
    expect(state.getSnapshot(target).reportedActive).toBeNull();
  });

  it("correlates same-text concurrent failures by client id, not current desired", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-high",
      text: "same text",
    });
    state.setDesired(target, {
      ...desired(),
      options: { effort: "low" },
    });
    state.freezePrompt(target, {
      clientMessageId: "client-low",
      text: "same text",
    });

    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-high",
      clientId: "client-high",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "high failed" },
    });

    expect(state.getSnapshot(target).retryDraft).toBeNull();
    expect(state.getSnapshot(target).desired?.options).toEqual({
      effort: "low",
    });
  });

  it("does not freeze a fresh-ID retry from a durable failed draft", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-failed",
      text: "retry the same text",
    });
    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-failed",
      clientId: "client-failed",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "apply failed" },
    });
    state.setDesired(target, {
      ...desired(),
      options: { effort: "low" },
    });

    const before = state.getSnapshot(target);
    const frozen = state.freezeRetry(target, "client-retry");

    expect(frozen).toBeNull();
    expect(state.getSnapshot(target)).toBe(before);
    expect(state.getSnapshot(target).desired?.options).toEqual({
      effort: "low",
    });
  });

  it("rejects invalid, duplicate, and stale retry correlation without state mutation", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-failed",
      text: "retry exactly",
    });
    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-failed",
      clientId: "client-failed",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "apply failed" },
    });
    const before = state.getSnapshot(target);

    expect(state.freezeRetry(target, "")).toBeNull();
    expect(state.freezeRetry(target, "client-failed")).toBeNull();
    expect(state.getSnapshot(target)).toBe(before);

    expect(state.freezeRetry(target, "client-pending")).toBeNull();
    expect(state.freezeRetry(target, "client-pending")).toBeNull();
    expect(state.freezeRetry(target, "client-second-claim")).toBeNull();
    expect(state.getSnapshot(target)).toBe(before);
    expect(state.rollbackRetry(target, "client-pending")).toBe(false);
    expect(state.freezeRetry(target, "client-second-claim")).toBeNull();
    expect(state.rollbackRetry(target, "client-second-claim")).toBe(false);

    state.replaceCatalog(target, catalog(target, "catalog-2"));
    const stale = state.getSnapshot(target);
    expect(state.freezeRetry(target, "client-stale")).toBeNull();
    expect(state.getSnapshot(target)).toBe(stale);
    expect(state.getSnapshot(target).retryDraft).toEqual(before.retryDraft);
  });

  it("cannot claim or roll back an invented retry after generic durable failure", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-failed",
      text: "retry exactly",
    });
    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-failed",
      clientId: "client-failed",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "apply failed" },
    });
    const failedDraft = state.getSnapshot(target).retryDraft;

    expect(state.freezeRetry(target, "client-rejected")).toBeNull();
    expect(state.rollbackRetry(target, "client-rejected")).toBe(false);
    expect(state.getSnapshot(target).retryDraft).toBe(failedDraft);

    expect(state.freezeRetry(target, "client-retry")).toBeNull();
    expect(state.markRetryQueued(target, "client-retry")).toBe(false);
    expect(state.getSnapshot(target).retryDraft).toBeNull();
    expect(
      state.acceptReceipt(target, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-retry",
        clientId: "client-retry",
        sessionId: "s_one",
        state: "failed",
        revision: 3,
        seq: 3,
        error: { code: -32002, message: "retry failed" },
      }),
    ).toBe(false);
    expect(state.getSnapshot(target).retryDraft).toBeNull();

    expect(state.freezeRetry(target, "client-complete")).toBeNull();
    expect(state.markRetryQueued(target, "client-complete")).toBe(false);
    expect(
      state.acceptReceipt(target, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-complete",
        clientId: "client-complete",
        sessionId: "s_one",
        state: "completed",
        revision: 4,
        seq: 4,
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            options: { effort: "high" },
            runtimeId: "runtime:s_one",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-complete",
          },
        },
      }),
    ).toBe(true);
    expect(state.getSnapshot(target).retryDraft).toBeNull();
    expect(state.getSnapshot(target).reportedActive?.nativeAckId).toBe(
      "native-complete",
    );
  });

  it("clears the old retry affordance when native completion races ahead of queue acceptance", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-failed",
      text: "retry exactly",
    });
    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-failed",
      clientId: "client-failed",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "apply failed" },
    });
    state.freezeRetry(target, "client-racing-complete");

    expect(
      state.acceptReceipt(target, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-racing-complete",
        clientId: "client-racing-complete",
        sessionId: "s_one",
        state: "completed",
        revision: 3,
        seq: 3,
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            options: { effort: "high" },
            runtimeId: "runtime:s_one",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-racing-complete",
          },
        },
      }),
    ).toBe(true);
    expect(state.getSnapshot(target).retryDraft).toBeNull();
    expect(state.markRetryQueued(target, "client-racing-complete")).toBe(false);
  });

  it("never evicts an in-flight retry claim to admit a newer prompt freeze", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-failed",
      text: "retry exactly",
    });
    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-failed",
      clientId: "client-failed",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "apply failed" },
    });
    state.freezeRetry(target, "client-retry");
    for (let index = 0; index < 128; index += 1) {
      state.freezePrompt(target, {
        clientMessageId: `client-new-${index}`,
        text: `new prompt ${index}`,
      });
    }

    expect(
      state.acceptReceipt(target, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-retry",
        clientId: "client-retry",
        sessionId: "s_one",
        state: "completed",
        revision: 3,
        seq: 3,
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            options: { effort: "high" },
            runtimeId: "runtime:s_one",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-retry",
          },
        },
      }),
    ).toBe(true);
    expect(state.getSnapshot(target).retryDraft).toBeNull();
  });

  it("makes malformed or stale catalog replacement nonselectable", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());

    expect(
      state.replaceCatalog(target, {
        ...catalog(target, "catalog-2"),
        sessionId: "s_foreign",
      }),
    ).toBe(false);

    expect(state.getSnapshot(target)).toMatchObject({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: null,
    });
    expect(state.isSelectable(target)).toBe(false);
  });

  it("keeps a same-revision conflict rejected until exact binding invalidation", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    const conflicting = {
      ...catalog(target),
      models: [
        {
          id: "target-model",
          displayName: "Conflicting target model",
        },
      ],
    };

    expect(state.replaceCatalog(target, conflicting)).toBe(false);
    expect(state.replaceCatalog(target, conflicting)).toBe(false);
    expect(state.getSnapshot(target).catalog).toBeNull();

    state.replaceBinding(target, null);
    state.replaceBinding(null, target);
    expect(state.replaceCatalog(target, conflicting)).toBe(true);
  });

  it("keeps an in-flight prompt correlated across a newer catalog revision", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-1",
      text: "frozen under revision one",
    });
    state.replaceCatalog(target, catalog(target, "catalog-2"));

    state.acceptReceipt(target, {
      ...receiptAuthority,
      commandKind: "harness.prompt",
      commandId: "cmd-1",
      clientId: "client-1",
      sessionId: "s_one",
      state: "failed",
      revision: 2,
      seq: 2,
      error: { code: -32001, message: "revision one apply failed" },
    });

    expect(state.getSnapshot(target).retryDraft).toBeNull();
    expect(state.getSnapshot(target).catalog?.catalogRevision).toBe(
      "catalog-2",
    );
  });

  it("accepts native proof for the frozen revision after the catalog advances", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");
    state.replaceCatalog(target, catalog(target));
    state.setDesired(target, desired());
    state.freezePrompt(target, {
      clientMessageId: "client-1",
      text: "frozen under revision one",
    });
    state.replaceCatalog(target, catalog(target, "catalog-2"));

    expect(
      state.acceptReceipt(target, {
        ...receiptAuthority,
        commandKind: "harness.prompt",
        commandId: "cmd-1",
        clientId: "client-1",
        sessionId: "s_one",
        state: "completed",
        revision: 2,
        seq: 2,
        result: {
          delivered: true,
          appliedModel: {
            catalogRevision: "catalog-1",
            modelId: "target-model",
            options: { effort: "high" },
            runtimeId: "runtime:s_one",
            adapterGeneration: "adapter-1",
            nativeAckId: "native-1",
          },
        },
      }),
    ).toBe(true);
    expect(state.getSnapshot(target).reportedActive?.catalogRevision).toBe(
      "catalog-1",
    );
    expect(state.getSnapshot(target).catalog?.catalogRevision).toBe(
      "catalog-2",
    );
  });

  it("does not infer reported active from the catalog active field", () => {
    const state = new NexusSessionModelState();
    const target = binding("http://gateway-a", "a_one", "s_one");

    state.replaceCatalog(target, {
      ...catalog(target),
      active: {
        catalogRevision: "catalog-1",
        modelId: "target-model",
        options: { effort: "high" },
        runtimeId: "runtime:s_one",
        adapterGeneration: "adapter-1",
        nativeAckId: "catalog-native",
      },
    });

    expect(state.getSnapshot(target).reportedActive).toBeNull();
  });

  it("evicts the oldest exact binding when the model-state cache is full", () => {
    const state = new NexusSessionModelState();
    const targets = Array.from({ length: 129 }, (_, index) =>
      binding("http://gateway-a", `a_${index}`, `s_${index}`),
    );

    for (const target of targets) {
      state.replaceCatalog(target, catalog(target));
    }

    expect(state.getSnapshot(targets[0]).catalog).toBeNull();
    expect(state.getSnapshot(targets.at(-1)!).catalog).not.toBeNull();
  });
});

it("claims a held model once and drops it when the caller changes", () => {
  const state = new NexusSessionModelState();
  const lane = binding("bridge://local", "agent", "session");
  const choice = { scope: "viewer-runtime", id: "target-model", label: "Target model" };
  state.replaceHeldChoice(lane, state.getSnapshot(lane), choice);
  state.replaceCatalog(lane, catalog(lane));
  const shared = state.getSnapshot(lane);
  expect(shared.heldChoice).toEqual(choice);
  expect(state.replaceHeldChoice(lane, shared)).toBe(true);
  expect(state.replaceHeldChoice(lane, shared)).toBe(false);
  state.replaceHeldChoice(lane, state.getSnapshot(lane), choice);
  state.invalidateCallerCorrelations();
  expect(state.getSnapshot(lane).heldChoice).toBeUndefined();
});

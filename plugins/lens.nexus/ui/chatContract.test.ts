import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  parseNexusAttachmentRefs,
  stripNexusAttachmentBlock,
} from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import {
  buildNexusChatContract,
  createNexusSessionModelProfile,
  summarizeBody,
  type NexusConversationRow,
} from "./chatContract";
import * as nexusChatContract from "./chatContract";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";
import { NEXUS_SLASH_COMMAND_KIND } from "./components/SlashCommandMarker";
import { EMPTY_SESSION_MODEL_SNAPSHOT } from "./sessionModelState";
import { createRuntimeSnapshotState, type RuntimeSnapshotState } from "./runtimeSnapshotState";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import telemetryFixture from "../tests/fixtures/runtime.telemetry.json";

const ROWS = [
  {
    key: "1",
    author: "integrator",
    authorKind: "claude",
    sessionId: "s_integrator",
    mine: false,
    when: 1000,
    summary: "deploying",
    body: "deploying",
    presence: "online",
    currentWork: "deploy",
    model: "claude-opus-4.8",
    replies: { count: 2, repliers: ["caretaker", "lookout"], lastAt: 900 },
  },
] as const;

const chatPlane = createChatPlaneContract();

function baseOptions() {
  // Model selection options are gone on purpose: reported state only —
  // the contract accepts no activeModel/onModelChange any more.
  return {};
}

describe("buildNexusChatContract", () => {
  it("draws rows it has seen before exactly as new ones, whatever the message lookup says by then", () => {
    const base = { ...ROWS[0], markdownSettled: true };
    const tool = (key: string, name: string, args: object, result = "") => ({
      ...base, key, body: "", tool: { id: key, name, args: JSON.stringify(args), status: "done", result },
    });
    const rows: NexusConversationRow[] = [
      { ...base, key: "ask", mine: true, body: "Do it", clientMessageId: "lens:nexus:1" },
      { ...base, key: "thought", channel: "reasoning", body: "Think" },
      tool("read", "Read", { path: "/tmp/a.md" }, "text"),
      tool("sent", "nexus__reply", { text: "hello" }, "sent m_0123456789abcdef (fanout 2)"),
      tool("comment", "Bash", { command: "lens-cmd thread reply TH-41 'Done'" }, "ok"),
      { ...base, key: "answer", body: "Done", recordedTurnEnded: true },
    ];
    const message = { id: "m_0123456789abcdef", from: "peer", body: "hello" } as never;
    let resolved: never | null = null;
    const build = (given: NexusConversationRow[]) => JSON.stringify(buildNexusChatContract({
      chatPlane, mode: "session", target: "integrator", operatorName: "principal", rows: given, inFlight: false,
      resolveMessage: () => resolved, onSubmit: async () => {},
    }).core.transcript);
    const asNew = () => build(structuredClone(rows));
    expect(build(rows)).toBe(asNew());
    resolved = message;
    expect(build(rows)).toBe(asNew());
    expect(build(rows)).toContain('"fanout":2');
    resolved = null;
    rows[2]!.tool!.status = "error";
    rows[5] = { ...rows[5]!, body: "Done, and more" };
    expect(build(rows)).toBe(asNew());
    expect(build(rows)).not.toContain('"fanout":2');
  });

  describe("Claude Code no-op turn", () => {
    const row = (key: string, body: string, props: Partial<NexusConversationRow> = {}): NexusConversationRow => ({
      ...ROWS[0], key, body, markdownSettled: true, ...props,
    });
    const prompt = row("prompt", "Operator input", { mine: true });
    const tool = row("tool-row", "", {
      tool: { id: "read-id", name: "read", args: "{}", status: "done", result: "retained output" },
    });
    const exact = row("reply", " \nNo response requested.\t");
    const project = (
      rows: NexusConversationRow[],
      options: Partial<Pick<Parameters<typeof buildNexusChatContract>[0], "mode" | "claudeSession" | "inFlight">> = {},
    ) => buildNexusChatContract({
      chatPlane, mode: "session", target: "integrator", operatorName: "principal", rows,
      inFlight: false, claudeSession: true, onSubmit: async () => {}, ...options,
    }).core.transcript;

    it("omits only the exact text, preserving tool identity, result, and retained message bytes", () => {
      const { messages, rows } = project([prompt, tool, exact]);
      expect(rows).toMatchObject([
        { id: "prompt", content: "Operator input" },
        { kind: "tool_call_group", calls: [{ toolCallId: "read-id", result: "retained output" }] },
      ]);
      expect(messages.at(-1)).toMatchObject({ id: "reply", content: exact.body });
    });

    it("checks the whole turn across text and tool rows, not an individual matching row", () => {
      const parts = [row("before", "No response"), tool, row("after", " requested.")];
      expect(project([prompt, ...parts]).rows.map(({ id }) => id)).toEqual(["prompt", "nexus-tools:nexus-tool:read-id"]);
      expect(project([prompt, row("before", "I finished the work. "), tool, exact]).rows.map(({ id }) => id))
        .toEqual(["prompt", "before", "nexus-tools:nexus-tool:read-id", "reply"]);
    });

    it.each([
      { mode: "dm" },
      { mode: "thread" },
      { claudeSession: false },
      { inFlight: true },
    ] as const)("does not hide text outside a completed Claude session turn (%j)", (options) => {
      expect(project([prompt, exact], options).rows).toContainEqual(expect.objectContaining({ content: exact.body }));
    });

    it("does not hide operator text, an unfinished fragment, or punctuation variants", () => {
      expect(project([row("operator", exact.body, { mine: true })]).rows)
        .toContainEqual(expect.objectContaining({ content: exact.body }));
      expect(project([prompt, { ...exact, markdownSettled: false }]).rows)
        .toContainEqual(expect.objectContaining({ content: exact.body }));
      expect(project([prompt, row("variant", "No response requested")]).rows)
        .toContainEqual(expect.objectContaining({ content: "No response requested" }));
    });

    it("uses a recorded turn end without touching the following live turn", () => {
      const recorded = { ...exact, markdownSettled: undefined, recordedTurnEnded: true };
      const live = row("next", "Other text", { markdownSettled: false });
      expect(project([recorded, live], { inFlight: true }).rows).toMatchObject([{ id: "next", content: live.body }]);
      expect(project([{ ...recorded, gapBefore: true }, live]).rows)
        .toContainEqual(expect.objectContaining({ id: "reply", content: exact.body }));
    });

    it("does not re-show a prior settled no-op when the next input is already streaming", () => {
      const nextPrompt = row("next-prompt", "Another request", { mine: true });
      const nextReply = row("next-reply", "Working on it", { markdownSettled: false });
      expect(project([prompt, exact, nextPrompt, nextReply], { inFlight: true }).rows.map(({ id }) => id))
        .toEqual(["prompt", "next-prompt", "next-reply"]);
    });
  });

  it.each([["thread", "reply"], ["dm", "quote"], ["session", "quote"]] as const)(
    "only the channel opts into whole-message Reply (%s)",
    (mode, messageAction) => {
      const contract = buildNexusChatContract({
        chatPlane, mode, target: "integrator", operatorName: "principal", rows: [],
        inFlight: false, onSubmit: async () => {},
      });
      expect(contract.core.identity.messageAction).toBe(messageAction);
      expect(contract.core.identity.presentation).toBe(mode === "session" ? "conversation" : "thread");
    },
  );
  it.each([
    { mine: true, channel: null, body: "  operator input\n\n> original quote\n" },
    { mine: false, channel: null, body: "# Reply\n\n```sh\nprintf 'hello'\n```" },
    { mine: false, channel: "reasoning" as const, body: "considering the next step" },
    { mine: false, channel: null, body: "" },
  ])("preserves live message content verbatim with provenance outside the body (%j)", input => {
    const contract = buildNexusChatContract({ chatPlane, mode: "session", target: "integrator",
      operatorName: "me", inFlight: false, onSubmit: async () => {},
      rows: [{ ...ROWS[0], ...input, projection: "live-aggregate" }] });
    expect(contract.core.transcript.messages[0]).toMatchObject({ content: input.body,
      metadata: { source: "nexus", projection: "live-aggregate" } });
    expect(contract.core.transcript.rows[0]).toMatchObject({ content: input.body });
  });

  it.each(["running", "done", "error", "unknown"] as const)(
    "preserves live tool identity, provenance, output and %s outcome", status => {
      const contract = buildNexusChatContract({ chatPlane, mode: "session", target: "integrator",
        operatorName: "me", inFlight: false, onSubmit: async () => {}, rows: [
          { ...ROWS[0], projection: "live-aggregate", tool: {
            id: "native-tool", name: "bash", args: '{"command":"false"}', result: "retained output", status,
          } },
        ] });
      expect(contract.core.transcript.rows[0]).toMatchObject({ kind: "tool_call_group", calls: [{
        name: "bash", params: { command: "false" }, status, result: "retained output",
        toolCallId: "native-tool", rowSource: "live-aggregate",
      }] });
    },
  );

  it("keeps what came where the row is drawn from a part of it", () => {
    const pasted = '<pasted_content id="a1">\nThe pasted words\n</pasted_content id="a1">';
    const [prompt, group] = buildNexusChatContract({ chatPlane, mode: "session", target: "integrator",
      operatorName: "me", inFlight: false, onSubmit: async () => {}, rows: [
        { ...ROWS[0], key: "pasted", mine: true, body: pasted },
        { ...ROWS[0], key: "odd", tool: { id: "odd", name: "Fetch", args: '{"url": broken', result: "x", status: "done" } },
      ] }).core.transcript.rows;
    expect(prompt).toMatchObject({ content: "The pasted words", metadata: { sourceText: pasted } });
    expect(group).toMatchObject({ kind: "tool_call_group", calls: [{ params: {}, rawArgs: '{"url": broken' }] });
  });

  it("keeps reasoning separate and never turns an unknown tool outcome into success", () => {
    const contract = buildNexusChatContract({ chatPlane, mode: "session", target: "integrator",
      operatorName: "me", inFlight: false, onSubmit: async () => {}, rows: [
        { ...ROWS[0], key: "thought", channel: "reasoning", body: "same" },
        { ...ROWS[0], key: "reply", body: "same" },
        { ...ROWS[0], key: "tool", tool: { id: "native", name: "bash", args: '{"command":"true"}', result: "partial", status: "unknown" } },
      ] });
    expect(contract.core.transcript.rows[0]).toMatchObject({ content: "same", renderKind: "provider_reasoning" });
    expect(contract.core.transcript.rows[1]).toMatchObject({ content: "same" });
    expect(contract.core.transcript.rows[1]).not.toHaveProperty("renderKind", "provider_reasoning");
    expect(contract.core.transcript.rows[2]).toMatchObject({ kind: "tool_call_group", calls: [{ status: "unknown", result: "partial", toolCallId: "native" }] });
  });
  function reportedRuntime(): RuntimeSnapshotState {
    const report = parseRuntimeModelReport({ ...telemetryFixture.modelReport,
      configured: { status: "observed", capability: "supported", observation: {
        modelId: "gpt-6-astra", source: "codex.appserver", observedAt: 20,
      } },
    });
    return { ...createRuntimeSnapshotState({ gatewayUrl: "http://gateway", agentId: telemetryFixture.agentId, runtimeId: telemetryFixture.runtimeId }),
      phase: "ready", runtime: { ...telemetryFixture, presence: "online", modelReport: report },
    };
  }

  it("shows canonical configured model without inventing a selectable catalog or acknowledgement", async () => {
    const profile = createNexusSessionModelProfile({
      snapshot: EMPTY_SESSION_MODEL_SNAPSHOT, runtimeSnapshot: reportedRuntime(),
      refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
      readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT, setDesired: vi.fn(),
    });
    expect(profile.activeModel?.provider).toBe("gpt-6-astra");
    expect(profile.activeModelDescription).toBe("configured");
    expect(profile.desiredModel).toBeNull();
    await expect(profile.listModelGroups?.()).resolves.toEqual([]);
    expect(() => profile.setModel({ provider: "other", reasoningEffort: "auto" })).toThrow(/catalog/);
    expect(EMPTY_SESSION_MODEL_SNAPSHOT.reportedActive).toBeNull();
  });

  it("prefers configured selected model over responseReported side-call evidence in composer", () => {
    const state = reportedRuntime();
    state.runtime!.modelReport!.configured = {
      status: "observed",
      capability: "supported",
      observation: {
        modelId: "gemini-4-maintainer",
        source: "antigravity.statusline",
        observedAt: 100,
      },
    };
    state.runtime!.modelReport!.responseReported = {
      status: "observed",
      capability: "supported",
      observation: {
        modelId: "gemini-4-hydrogen-low",
        source: "antigravity.transcript.planner",
        observedAt: 250,
      },
    };
    const profile = createNexusSessionModelProfile({
      snapshot: EMPTY_SESSION_MODEL_SNAPSHOT,
      runtimeSnapshot: state,
      refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
      readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT,
      setDesired: vi.fn(),
    });
    expect(profile.activeModel?.provider).toBe("gemini-4-maintainer");
    expect(profile.activeModelDescription).toBe("configured");
  });

  it.each(["openai", undefined])("preserves reported provider branding (%s) without rewriting model identity", providerId => {
    const state = reportedRuntime();
    state.runtime!.harness = "claude";
    const slot = state.runtime!.modelReport!.configured;
    if (slot.status !== "observed") throw new Error("fixture must have model evidence");
    slot.observation.providerId = providerId;
    const profile = createNexusSessionModelProfile({
      snapshot: EMPTY_SESSION_MODEL_SNAPSHOT, runtimeSnapshot: state,
      refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
      readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT, setDesired: vi.fn(),
    });
    expect(profile.activeModel?.provider).toBe("gpt-6-astra");
    expect(profile.activeModelBrand).toBe(providerId ?? "claude");
  });

  it.each(["disconnected", "unavailable", "awaitingSnapshot", "stopped", "replaced", "observerClosed", "needs_setup", "not_responding"])(
    "does not revive the reported chip from %s runtime evidence", phase => {
      const state = reportedRuntime();
      if (phase === "stopped") state.runtime!.active = false;
      else if (phase === "replaced") state.runtime!.runtimeId = "different-runtime";
      else if (phase === "observerClosed") state.runtime!.modelReport!.observerActive = false;
      else if (phase === "needs_setup" || phase === "not_responding") state.runtime!.presence = phase;
      else state.phase = phase as RuntimeSnapshotState["phase"];
      const profile = createNexusSessionModelProfile({ snapshot: EMPTY_SESSION_MODEL_SNAPSHOT,
        runtimeSnapshot: state, refreshCatalog: async () => EMPTY_SESSION_MODEL_SNAPSHOT,
        readSnapshot: () => EMPTY_SESSION_MODEL_SNAPSHOT, setDesired: vi.fn(),
      });
      expect(profile.activeModel).toBeNull();
      expect(profile.activeModelBrand).toBeUndefined();
    },
  );
  it("addresses the session agent directly and leaves the starting chat without scope chips", () => {
    const contract = buildNexusChatContract({
      chatPlane, mode: "session", target: "Aria", operatorName: "me", rows: [],
      inFlight: false, onSubmit: async () => {},
    });
    expect(contract.core.composer.placeholder).toBe("Message Aria…");
    expect(contract.core.composer.workingDirectory).toBeUndefined();
    expect(contract.core.composer.projectScope).toBeUndefined();
  });
  it("carries status telemetry only on exact session lanes", () => {
    const telemetry = { context: { state: "Estimated", remainingPercent: 84 }, usage: { state: "Live", windows: [] }, usageVendor: "claude" as const };
    for (const mode of ["session", "thread", "dm"] as const) {
      const contract = buildNexusChatContract({ chatPlane, mode, target: "test", operatorName: "me", rows: [], inFlight: false,
        onSubmit: async () => {}, telemetry });
      expect(contract.addOns.telemetry).toEqual(mode === "session" ? telemetry : undefined);
    }
  });
  it.each([
    { path: "/work/actual-folder", status: "reported" as const },
    { path: null, status: "unavailable" as const },
  ])("carries working-directory state only on session composers (%j)", workingDirectory => {
    for (const mode of ["session", "thread", "dm"] as const) {
      const contract = buildNexusChatContract({ chatPlane, mode, target: "test", operatorName: "me", rows: [], inFlight: false,
        onSubmit: async () => {}, workingDirectory });
      if (mode === "session") expect(contract.core.composer).toHaveProperty("workingDirectory", workingDirectory);
      else expect(contract.core.composer).not.toHaveProperty("workingDirectory");
    }
  });
  it.each(["headed", "headless"] as const)("carries runtimeMode only on session composers (%s)", runtimeMode => {
    for (const mode of ["session", "thread", "dm"] as const) {
      const contract = buildNexusChatContract({ chatPlane, mode, target: "test", operatorName: "me", rows: [], inFlight: false,
        onSubmit: async () => {}, runtimeMode });
      if (mode === "session") expect(contract.core.composer).toHaveProperty("runtimeMode", runtimeMode);
      else expect(contract.core.composer).not.toHaveProperty("runtimeMode");
    }
  });
  it("derives one collision-safe exact identity and carries it into the chat contract", () => {
    type ExactIdentity = {
      chatId: string;
      sessionId: string;
      agentId: string;
      surfaceId: string;
    };
    const derive = (
      nexusChatContract as typeof nexusChatContract & {
        deriveNexusConversationIdentity?: (input: {
          mode: "session";
          target: string;
          gateway?: string;
          agentId?: string;
          sessionId?: string;
        }) => ExactIdentity | null;
      }
    ).deriveNexusConversationIdentity;
    expect(derive).toBeTypeOf("function");
    if (!derive) return;

    const identity = derive({
      mode: "session",
      target: "duplicate",
      gateway: "http://gateway.example:4551/a:b",
      agentId: "a:two",
      sessionId: "s/two",
    });
    const other = derive({
      mode: "session",
      target: "duplicate",
      gateway: "http://gateway.example:4551/a",
      agentId: "b:a:two",
      sessionId: "s/two",
    });
    expect(identity).not.toBeNull();
    expect(other?.chatId).not.toBe(identity?.chatId);
    expect(identity).toMatchObject({
      agentId: "a:two",
      sessionId: "s/two",
    });
    const exactIdentity = identity as ExactIdentity;

    const build = buildNexusChatContract as (
      options: Parameters<typeof buildNexusChatContract>[0] & {
        identity: ExactIdentity;
      },
    ) => ReturnType<typeof buildNexusChatContract>;
    const contract = build({
      chatPlane,
      mode: "session",
      target: "duplicate",
      operatorName: "Principal One",
      rows: [],
      inFlight: false,
      identity: exactIdentity,
      onSubmit: async () => {},
    });
    expect(contract.core.identity).toMatchObject(exactIdentity);
  });

  it("keeps the legacy name-only identity shape when no exact authority exists", () => {
    const derive = (
      nexusChatContract as typeof nexusChatContract & {
        deriveNexusConversationIdentity?: (input: {
          mode: "session";
          target: string;
        }) => {
          chatId: string;
          sessionId: string;
          surfaceId: string;
        } | null;
      }
    ).deriveNexusConversationIdentity;
    expect(derive).toBeTypeOf("function");
    if (!derive) return;
    expect(derive({ mode: "session", target: "integrator" })).toEqual({
      chatId: "nexus:session:integrator",
      sessionId: "nexus:integrator",
      surfaceId: "nexus-conversation:integrator",
    });
  });

  it("opts only session conversations into boundary submit without removing explicit steer", async () => {
    for (const mode of ["session", "thread", "dm"] as const) {
      const onSubmit = vi.fn();
      const onSteer = vi.fn();
      const contract = buildNexusChatContract({
        chatPlane: createChatPlaneContract(),
        mode,
        target: "integrator",
        operatorName: "principal",
        rows: [],
        inFlight: true,
        onSubmit,
        onSteer,
      });
      expect(contract.core.composer.defaultSubmitMode).toBe(
        mode === "session" ? "submit" : undefined,
      );
      await contract.core.composer.steer!({ text: "explicit steer" });
      expect(onSteer).toHaveBeenCalledExactlyOnceWith("explicit steer");
      expect(onSubmit).not.toHaveBeenCalled();
    }
  });

  it("forwards an exact-session profile seam only for session conversations", () => {
    const profile = {
      activeModel: null,
      activeProfile: null,
      apiMode: "stream" as const,
      listModelGroups: async () => [],
      refreshProfiles: () => {},
      setApiMode: () => {},
      setModel: () => {},
      switchProfile: () => {},
    };
    const build = (mode: "session" | "thread" | "dm") =>
      buildNexusChatContract({
        chatPlane: createChatPlaneContract(),
        mode,
        target: "integrator",
        operatorName: "principal",
        rows: [],
        inFlight: true,
        profile,
        onSubmit: async () => {},
      });

    expect(build("session").addOns.profile).toEqual({
      available: true,
      ...profile,
    });
    expect(build("thread").addOns.profile.available).toBe(false);
    expect(build("dm").addOns.profile.available).toBe(false);
  });

  it("normalizes only target-returned model ids and updates desired state without provider authority", async () => {
    const snapshot = {
      catalog: {
        agentId: "a_integrator",
        sessionId: "s_integrator",
        runtimeId: "runtime-integrator",
        adapterGeneration: "adapter-1",
        catalogRevision: "catalog-1",
        availability: "selectable" as const,
        models: [
          {
            id: "target-model",
            displayName: "Target Model",
            providerId: "target-provider",
          },
        ],
      },
      desired: {
        catalogRevision: "catalog-1",
        modelId: "target-model",
      },
      reportedActive: null,
      retryDraft: null,
    };
    const refreshCatalog = vi.fn(async () => snapshot);
    const readSnapshot = vi.fn(() => snapshot);
    const setDesired = vi.fn(() => true);
    const profile = createNexusSessionModelProfile({
      snapshot,
      refreshCatalog,
      readSnapshot,
      setDesired,
    });

    expect(profile.activeModel).toBeNull();
    expect(profile.desiredModel).toEqual({
      provider: "target-model",
      reasoningEffort: "auto",
    });
    await expect(profile.listModelGroups?.()).resolves.toEqual([
      {
        provider: "target-provider",
        available: true,
        models: [
          {
            id: "target-model",
            label: "Target Model",
            model: "target-model",
          },
        ],
      },
    ]);
    await profile.setModel({
      provider: "target-model",
      reasoningEffort: "auto",
    });
    expect(setDesired).toHaveBeenCalledWith({
      catalogRevision: "catalog-1",
      modelId: "target-model",
    });
  });

  it("builds through ctx.chatPlane instead of importing the core contract builder", () => {
    const source = fs.readFileSync(
      new URL("./chatContract.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toContain("@/ui/workbench/contracts");
    expect(source).toContain("chatPlane.buildConversation");
  });

  it("thread mode stamps the nexus-owned channel row kind", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Principal One",
      rows: ROWS,
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    expect(contract.core.identity.presentation).toBe("thread");
    // rows[0] is the channel intro (#39); real messages start at [1]
    expect(contract.core.transcript.rows[1]).toMatchObject({
      kind: "message",
      renderKind: NEXUS_CHANNEL_MESSAGE_KIND,
    });
    expect(contract.core.transcript.messages[0]?.metadata).toMatchObject({
      author: {
        name: "integrator",
        harness: "claude",
        model: "claude-opus-4.8",
        currentWork: "deploy",
        presence: "online",
      },
      nexus: {
        mode: "thread",
        target: "core-leads",
        replies: { count: 2, repliers: ["caretaker", "lookout"], lastAt: 900 },
      },
    });
  });

  it("publishes canonical message identity separately from the render key", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Principal One",
      rows: [{ ...ROWS[0], key: "message:m_1", messageId: "m_1" }],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    expect(contract.core.transcript.messages[0]).toMatchObject({
      id: "message:m_1",
      metadata: { nexus: { messageId: "m_1" } },
    });
  });

  // story 2: a chat tab owns its chat wherever it sits, so a row
  // carries no placement role (the retired "side" stamp); mode and lane only.
  it("stamps row context without any placement role", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Principal One",
      rows: ROWS,
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    const nexus = (contract.core.transcript.messages[0]?.metadata as { nexus?: Record<string, unknown> })?.nexus;
    expect(nexus).toMatchObject({ mode: "thread", target: "core-leads" });
    expect(nexus && "surfaceRole" in nexus).toBe(false);
  });

  it("author metadata carries the RAW harness for avatar rendering", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Principal One",
      rows: [
        { ...ROWS[0], authorKind: "claude" },
        {
          key: "2",
          author: "Principal One",
          authorKind: "human",
          sessionId: null,
          mine: true,
          when: 2000,
          body: "ok",
        },
      ],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    const [, agentRow, humanRow] = contract.core.transcript.rows; // [0] = intro
    expect(agentRow).toMatchObject({
      kind: "message",
      metadata: { author: { kind: "agent", harness: "claude" } },
    });
    expect(humanRow).toMatchObject({
      kind: "message",
      metadata: { author: { kind: "human", harness: "human" } },
    });
  });

  it("thread mode opens with the channel intro row (plugin render kind)", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Principal One",
      rows: ROWS,
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    const [intro, first] = contract.core.transcript.rows;
    expect(intro).toMatchObject({
      kind: "message",
      renderKind: NEXUS_CHANNEL_INTRO_KIND,
      metadata: { channel: "core-leads", source: "nexus" },
    });
    // the intro sorts strictly before the first real message
    if (intro?.kind === "message" && first?.kind === "message") {
      expect(intro.timestamp).toBeLessThan(first.timestamp);
    }
    expect(first).toMatchObject({ renderKind: NEXUS_CHANNEL_MESSAGE_KIND });
  });

  it("empty thread still gets the intro row", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "fresh",
      operatorName: "Principal One",
      rows: [],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });
    expect(contract.core.transcript.rows).toHaveLength(1);
    expect(contract.core.transcript.rows[0]).toMatchObject({
      renderKind: NEXUS_CHANNEL_INTRO_KIND,
    });
  });

  it("review: a text-only compact cannot silently consume an attached image", async () => {
    const onCompact = vi.fn(), onSubmit = vi.fn();
    const contract = buildNexusChatContract({
      chatPlane, mode: "session", target: "one", operatorName: "test", rows: [],
      inFlight: false, ...baseOptions(), onSubmit, onCompact,
    });
    await expect(contract.core.composer.submit({
      text: "/compact remember the attached design",
      attachments: [{ path: "/fixture/design.png", original_path: "/fixture/design.png",
        thumb_path: "/fixture/thumb.png", media_kind: "image", mime_type: "image/png", label: "design" }],
    })).rejects.toThrow();
    expect(onCompact).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("reports an attached compact refusal through explicit steer", async () => {
    const onCompact = vi.fn();
    const onCompactRefused = vi.fn();
    const onSteer = vi.fn();
    const contract = buildNexusChatContract({
      chatPlane, mode: "session", target: "one", operatorName: "test", rows: [],
      inFlight: true, onSubmit: vi.fn(), onCompact, onCompactRefused, onSteer,
    });
    const text = "  /compact keep details  ";
    await expect(contract.core.composer.steer?.({
      text,
      attachments: [{ path: "/fixture/design.png", media_kind: "image" }],
    })).rejects.toThrow("Remove the attachment to compact");
    expect(onCompactRefused).toHaveBeenCalledWith(text, "Remove the attachment to compact");
    expect(onCompact).not.toHaveBeenCalled();
    expect(onSteer).not.toHaveBeenCalled();
  });

  it("formats non-image file attachments (audio .m4a and PDF) with type and size", async () => {
    const onSubmit = vi.fn();
    const contract = buildNexusChatContract({
      chatPlane, mode: "thread", target: "team", operatorName: "Principal", rows: [],
      inFlight: false, ...baseOptions(), onSubmit,
    });
    await contract.core.composer.submit({
      text: "Check these",
      attachments: [
        {
          media_kind: "file",
          label: "voice-memo.m4a",
          mime_type: "audio/mp4",
          bytes: 18 * 1024 * 1024,
          path: "/tmp/mobile/voice-memo.m4a",
        },
        {
          media_kind: "file",
          label: "notes.pdf",
          mime_type: "application/pdf",
          bytes: 2_516_582,
          path: "/tmp/mobile/notes.pdf",
        },
      ],
    });

    expect(onSubmit).toHaveBeenCalledWith(
      [
        "Check these",
        "",
        "Attachments:",
        "- voice-memo.m4a: /tmp/mobile/voice-memo.m4a",
        "  type: audio/mp4",
        "  size: 18 MB",
        "- notes.pdf: /tmp/mobile/notes.pdf",
        "  type: application/pdf",
        "  size: 2.4 MB",
      ].join("\n"),
    );
  });

  it.each(["thread", "dm", "session"] as const)("only authored chat text can address a mention in %s", async mode => {
    const onSubmit = vi.fn();
    const contract = buildNexusChatContract({
      chatPlane, mode, target: "team", operatorName: "me", rows: [], inFlight: false, ...baseOptions(), onSubmit,
    });
    const text = "> @quoted\n@approver";
    await contract.core.composer.submit({ text, mentionText: "@approver", sourceKey: "source" });
    expect(onSubmit.mock.calls[0]).toEqual(mode === "session"
      ? [text, undefined, "source"] : [text, undefined, "source", "@approver"]);
  });

  it.each(["thread", "dm", "session"] as const)("passes dictation context only on the originating %s submission", async mode => {
    const onSubmit = vi.fn();
    const contract = buildNexusChatContract({
      chatPlane, mode, target: "team", operatorName: "me", rows: [], inFlight: false, ...baseOptions(), onSubmit,
    });
    const voiceContext = { before: "a", selection: "", after: "b", cue: "sorry" } as const;
    const input = { text: "dictated", clientMessageId: "one", sourceKey: "source" };
    await contract.core.composer.submit({ ...input, voiceContext });
    await contract.core.composer.submit({ ...input, clientMessageId: "two" });
    expect(onSubmit.mock.calls).toEqual([
      ["dictated", "one", "source", undefined, voiceContext],
      ["dictated", "two", "source"],
    ]);
  });

  it("converts image attachments into text references before sending", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const prepareSubmit = vi.fn((input) => ({
      ...input,
      clientMessageId: "client-attachment-1",
    }));
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Principal One",
      rows: [],
      inFlight: false,
      ...baseOptions(),
      prepareSubmit,
      onSubmit,
    });

    await contract.core.composer.submit({
      text: "please inspect",
      attachments: [
        {
          path: "/home/localuser/Pictures/wire.png",
          original_path: "/home/localuser/Pictures/wire.png",
          thumb_path: "/tmp/lens-image-attachments/wire-thumb.jpg",
          media_kind: "image",
          mime_type: "image/png",
          label: "wire.png",
        },
      ],
    });

    const text = [
      "please inspect",
      "",
      "Attachments:",
      "- wire.png: /home/localuser/Pictures/wire.png",
      "  thumbnail: /tmp/lens-image-attachments/wire-thumb.jpg",
    ].join("\n");
    expect(prepareSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ text: "please inspect" }),
    );
    expect(onSubmit).toHaveBeenCalledWith(text, "client-attachment-1");
    const body = onSubmit.mock.calls[0]?.[0] as string;
    expect(parseNexusAttachmentRefs(body)).toEqual([
      {
        label: "wire.png",
        path: "/home/localuser/Pictures/wire.png",
        thumbPath: "/tmp/lens-image-attachments/wire-thumb.jpg",
      },
    ]);
    expect(stripNexusAttachmentBlock(body)).toBe("please inspect");
  });

  it("session mode leaves rows on the core conversation path", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "session",
      target: "integrator",
      operatorName: "Principal One",
      rows: ROWS,
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    expect(contract.core.identity.presentation).toBe("conversation");
    expect(contract.addOns.profile.available).toBe(false);
    const row = contract.core.transcript.rows[0];
    expect(row?.kind).toBe("message");
    if (row?.kind === "message") {
      expect(row.renderKind).toBeUndefined();
    }
  });
});

// --- union coverage: caretaker's session-lane suite over the chatPlane path -------

describe("buildNexusChatContract (session-lane suite)", () => {
  const chatPlane2 = createChatPlaneContract();

  it("dm mode renders as a thread (synthetic DM thread) with the channel row kind", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "dm",
      target: "integrator",
      operatorName: "caretaker",
      rows: ROWS,
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });
    expect(contract.core.identity.presentation).toBe("thread");
    // no intro row for DM lanes — that's channel-only chrome
    expect(contract.core.transcript.rows[0]).toMatchObject({
      kind: "message",
      renderKind: NEXUS_CHANNEL_MESSAGE_KIND,
    });
  });

  // and review L3: only a delivered turn (input that IS the daemon's
  // envelope) leaves the conversation, as a trace; an agent's own text that
  // contains a nexus tag stays whole as written.
  it("an agent's session row containing a <nexus> block stays whole, as written", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "integrator",
      operatorName: "caretaker",
      rows: [
        {
          ...ROWS[0],
          body: '<nexus from="lookout" kind="agent">status?</nexus>',
        },
      ],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });
    const row = contract.core.transcript.rows[0];
    expect(row).toMatchObject({ kind: "message", content: '<nexus from="lookout" kind="agent">status?</nexus>' });
    expect(row).not.toHaveProperty("renderKind");
  });

  it("a canonical nexus-batch envelope delivered as input draws no row in the conversation", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "inspector",
      operatorName: "Principal",
      rows: [
        {
          ...ROWS[0],
          mine: true,
          body: [
            '<nexus-batch dms="1" thread="1" total="2" receiver="s_inspector">',
            '  <nexus from="Implementer" kind="agent" scope="dm" id="m_dm" target="dm:s_inspector" receiver="s_inspector">DM update</nexus>',
            '  <nexus from="Implementer" kind="agent" scope="thread" id="m_thread" target="thread:Lens Team Updated" receiver="s_inspector" thread="Lens Team Updated">Thread update</nexus>',
            "</nexus-batch>",
          ].join("\n"),
        },
      ],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    // It draws no row: the inbox holds it (and marks the place in the gutter).
    expect(contract.core.transcript.rows).toEqual([]);
    expect(contract.core.transcript.messages).toHaveLength(1);
  });

  it.each([false, true])(
    "keys marked tool occurrences independently of native tool ids (separated=%s)",
    (separated) => {
      const toolRow = (index: number) => ({
        ...ROWS[0],
        key: `occurrence:tool:${index}`,
        occurrenceId: `occurrence:tool:${index}`,
        body: "",
        tool: {
          id: "native-tool-reused",
          name: "exec",
          status: "done",
          args: '{"command":"fixture"}',
          result: "same result",
        },
      });
      const contract = buildNexusChatContract({
        chatPlane,
        mode: "session",
        target: "integrator",
        operatorName: "Principal",
        rows: [
          toolRow(1),
          ...(separated ? [{ ...ROWS[0], key: "between-tools" }] : []),
          toolRow(2),
        ],
        inFlight: false,
        onSubmit: async () => {},
      });
      const groups = contract.core.transcript.rows.filter(
        (row) => row.kind === "tool_call_group",
      );
      expect(groups).toHaveLength(separated ? 2 : 1);
      expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);
      const chips = groups.flatMap((group) => group.calls);
      expect(chips.map((chip) => chip.id)).toEqual([
        "nexus-tool:occurrence:tool:1",
        "nexus-tool:occurrence:tool:2",
      ]);
      expect(chips.map((chip) => chip.toolCallId)).toEqual([
        "native-tool-reused", "native-tool-reused",
      ]);
    },
  );

  it("consecutive session tool rows collapse into ONE tool_call_group", () => {
    const toolRow = (id: string) => ({
      ...ROWS[0],
      key: id,
      body: "",
      tool: { id, name: "tool", status: "done", args: "", result: "" },
    });
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "integrator",
      operatorName: "caretaker",
      rows: [toolRow("t1"), toolRow("t2")],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });
    expect(contract.core.transcript.rows).toHaveLength(1);
    const group = contract.core.transcript.rows[0];
    expect(group).toMatchObject({ kind: "tool_call_group" });
    if (group?.kind === "tool_call_group") {
      expect(group.calls.map((c) => c.id)).toEqual([
        "nexus-tool:t1", "nexus-tool:t2",
      ]);
      expect(group.calls.map((c) => c.toolCallId)).toEqual(["t1", "t2"]);
    }
  });

  it("keeps the model profile absent outside the exact session lane", () => {
    for (const mode of ["thread", "dm"] as const) {
      const contract = buildNexusChatContract({
        chatPlane: chatPlane2,
        mode,
        target: mode === "thread" ? "core-leads" : "integrator",
        operatorName: "caretaker",
        rows: ROWS,
        inFlight: false,
        ...baseOptions(),
        onSubmit: async () => {},
      });
      expect(contract.addOns.profile).toEqual({
        available: false,
        reason: "nexus conversations carry no session add-ons",
      });
    }
  });

  it("summarizeBody matches full-string whitespace collapse + 260-char slice without scanning huge bodies", () => {
    const reference = (body: string) =>
      body.replace(/\s+/g, " ").trim().slice(0, 260);
    const cases = [
      "",
      "   \n\t\r\f\v  ",
      "  hello\n\n\tworld  ",
      "   hello\u00a0\u2003world   ",
      `${"a".repeat(259)}   b`,
      `${"a".repeat(259)}   `,
      `${"a".repeat(260)}   b`,
      `${"word ".repeat(80)}tail`,
      `  first line\n\nsecond line  ${"x ".repeat(262_144)}`,
    ];
    for (const sample of cases) {
      expect(summarizeBody(sample)).toBe(reference(sample));
    }
  });

  it("projects session control slash commands & channel: command rows to NEXUS_SLASH_COMMAND_KIND while keeping /compact <note> and prompt skills as user bubbles", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "integrator",
      operatorName: "me",
      inFlight: false,
      onSubmit: async () => {},
      rows: [
        { ...ROWS[0], key: "cmd-event", mine: false, channel: "command", body: "/model claude-sonnet-4-6", slashCommand: { command: "model", args: "claude-sonnet-4-6", phase: "done" } },
        { ...ROWS[0], key: "u-model", mine: true, channel: null, body: "/model claude-opus-4-6" },
        { ...ROWS[0], key: "u-clear", mine: true, channel: null, body: "/clear" },
        { ...ROWS[0], key: "u-compact-bare", mine: true, channel: null, body: "/compact" },
        { ...ROWS[0], key: "u-compact-note", mine: true, channel: null, body: "/compact keep the API decisions" },
        { ...ROWS[0], key: "u-review", mine: true, channel: null, body: "/review src/app.ts" },
        { ...ROWS[0], key: "u-plan", mine: true, channel: null, body: "/plan" },
        { ...ROWS[0], key: "u-skill", mine: true, channel: null, body: "/custom-skill foo" },
        { ...ROWS[0], key: "a-clear", mine: false, channel: null, body: "/clear" },
      ],
    });

    const byId = new Map(
      contract.core.transcript.rows.map((row) => [row.id, row]),
    );

    expect(byId.get("cmd-event")).toMatchObject({
      role: "system",
      renderKind: NEXUS_SLASH_COMMAND_KIND,
      metadata: {
        source: "nexus-slash-command",
        slashCommand: { command: "model", args: "claude-sonnet-4-6", phase: "done" },
      },
    });
    expect(byId.get("u-model")).toMatchObject({
      role: "system",
      renderKind: NEXUS_SLASH_COMMAND_KIND,
      metadata: {
        source: "nexus-slash-command",
        slashCommand: { command: "model", args: "claude-opus-4-6", phase: "sent" },
      },
    });
    expect(byId.get("u-clear")).toMatchObject({
      role: "system",
      renderKind: NEXUS_SLASH_COMMAND_KIND,
      metadata: {
        source: "nexus-slash-command",
        slashCommand: { command: "clear", phase: "sent" },
      },
    });
    expect(byId.get("u-compact-bare")).toMatchObject({
      role: "system",
      renderKind: NEXUS_SLASH_COMMAND_KIND,
      metadata: {
        source: "nexus-slash-command",
        slashCommand: { command: "compact", phase: "sent" },
      },
    });

    for (const userBubbleId of ["u-compact-note", "u-review", "u-plan", "u-skill"]) {
      const row = byId.get(userBubbleId);
      expect(row).toMatchObject({ kind: "message", role: "user" });
      expect(row).not.toHaveProperty("renderKind");
    }

    const assistantEcho = byId.get("a-clear");
    expect(assistantEcho).toMatchObject({ kind: "message", role: "assistant" });
    expect(assistantEcho).not.toHaveProperty("renderKind");
  });

  it("does not claim context was cleared when only the operator input is known", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "integrator",
      operatorName: "me",
      inFlight: false,
      onSubmit: async () => {},
      rows: [
        { ...ROWS[0], key: "clear-input-only", mine: true, channel: null, body: "/clear" },
        {
          ...ROWS[0],
          key: "typed-no-phase",
          mine: false,
          channel: "command",
          body: "/clear",
          slashCommand: { command: "clear" },
        },
      ],
    });
    const row = contract.core.transcript.rows.find((r) => r.id === "clear-input-only");
    expect(row && row.kind === "message" ? row.metadata?.slashCommand : undefined).not.toMatchObject({ phase: "done" });
    const typedRow = contract.core.transcript.rows.find((r) => r.id === "typed-no-phase");
    expect(typedRow && typedRow.kind === "message" ? typedRow.metadata?.slashCommand : undefined).not.toMatchObject({ phase: "done" });
  });

  it("keeps /model, /clear, and /compact on the channel renderer in thread and DM modes", () => {
    for (const mode of ["thread", "dm"] as const) {
      const contract = buildNexusChatContract({
        chatPlane: chatPlane2,
        mode,
        target: mode === "thread" ? "core-leads" : "integrator",
        operatorName: "me",
        inFlight: false,
        onSubmit: async () => {},
        rows: [
          { ...ROWS[0], key: "m1", mine: true, channel: null, body: "/model claude-sonnet-4-6" },
          { ...ROWS[0], key: "m2", mine: true, channel: null, body: "/clear" },
          { ...ROWS[0], key: "m3", mine: true, channel: null, body: "/compact" },
        ],
      });
      for (const id of ["m1", "m2", "m3"]) {
        const row = contract.core.transcript.rows.find((candidate) => candidate.id === id);
        expect(row).toMatchObject({
          kind: "message",
          role: "user",
          renderKind: NEXUS_CHANNEL_MESSAGE_KIND,
        });
      }
    }
  });

  describe("tool chip naming without stdout guessing", () => {
    const projectTool = (
      tool: NonNullable<NexusConversationRow["tool"]>,
      resolveMessage?: Parameters<typeof buildNexusChatContract>[0]["resolveMessage"],
    ) => {
      const contract = buildNexusChatContract({
        chatPlane: chatPlane2,
        mode: "session",
        target: "integrator",
        operatorName: "me",
        inFlight: false,
        onSubmit: async () => {},
        resolveMessage,
        rows: [{ ...ROWS[0], key: `row-${tool.id}`, body: "", tool }],
      });
      const group = contract.core.transcript.rows[0];
      expect(group?.kind).toBe("tool_call_group");
      if (group?.kind !== "tool_call_group") throw new Error("expected tool_call_group");
      return group.calls[0]!;
    };

    it("labels exec-* anonymous tools as shell even when stdout mentions egregore-nexus", () => {
      const chip = projectTool({
        id: "exec-1807d5b1",
        name: "tool",
        status: "done",
        args: "",
        result: "egregore-nexus",
      });
      expect(chip.name).toBe("shell");
    });

    it("labels exec-995f4ad9 with command args as shell even when stdout does not match shell patterns", () => {
      const chip = projectTool({
        id: "exec-995f4ad9",
        name: "tool",
        status: "done",
        args: '{"command":"ssh ..."}',
        result: "Using private SSH key...",
      });
      expect(chip.name).toBe("shell");
    });

    it("keeps truly anonymous non-shell tools as tool instead of guessing mcp or nexus from stdout", () => {
      for (const result of ["nexus status output", ""]) {
        const chip = projectTool({
          id: "call-1",
          name: "tool",
          status: "done",
          args: "",
          result,
        });
        expect(chip.name).toBe("tool");
      }
    });

    it("preserves real nexus-bus/dm tool names and resolves nexusMessage metadata", () => {
      const resolveMessage = vi.fn(() => ({
        id: "m_0123456789abcdef0123",
        from: "implementer",
        scope: "dm",
        thread: null,
        body: "check PR",
        createdAt: 2000,
      }));
      const chip = projectTool(
        {
          id: "call-nexus-1",
          name: "nexus-bus/dm",
          status: "done",
          args: '{"to":"integrator"}',
          result: "sent m_0123456789abcdef0123 (fanout 1)",
        },
        resolveMessage,
      );
      expect(chip.name).toBe("nexus-bus/dm");
      expect(resolveMessage).toHaveBeenCalledWith("m_0123456789abcdef0123");
      expect(chip.params).toMatchObject({
        to: "integrator",
        nexusMessage: {
          id: "m_0123456789abcdef0123",
          from: "implementer",
          scope: "dm",
          thread: null,
          body: "check PR",
          createdAt: 2000,
          fanout: 1,
        },
      });
    });
  });

  describe("consecutive bus-triggered Claude no-op hiding via authoritative turn-end signals", () => {
    const baseRow = (
      key: string,
      overrides: Partial<NexusConversationRow>,
    ): NexusConversationRow => ({
      ...ROWS[0],
      key,
      authorKind: "claude",
      mine: false,
      channel: null,
      tool: null,
      projection: "live-aggregate",
      markdownSettled: true,
      ...overrides,
    });

    const rawBus = (key: string, id: string, text: string) =>
      baseRow(key, {
        mine: true,
        authorKind: "human",
        body: `<nexus-batch>  <nexus id="${id}" from="coordinator" kind="agent" scope="dm">${text}</nexus>\n</nexus-batch>`,
      });

    const pastedBus = (key: string, id: string, text: string) =>
      baseRow(key, {
        mine: true,
        authorKind: "human",
        body: `\n\n<pasted_content id="7be1">\n<nexus-batch>  <nexus id="${id}" from="coordinator" kind="agent" scope="dm">${text}</nexus>\n</nexus-batch>\n</pasted_content id="7be1">`,
      });

    const buildSession = (
      rows: NexusConversationRow[],
      extra?: Partial<Parameters<typeof buildNexusChatContract>[0]>,
    ) =>
      buildNexusChatContract({
        chatPlane: chatPlane2,
        mode: "session",
        target: "coordinator",
        operatorName: "me",
        inFlight: false,
        claudeSession: true,
        onSubmit: async () => {},
        rows,
        ...extra,
      });

    it("hides consecutive live bus-triggered No response requested turns closed by liveTurnEnded", () => {
      const contract = buildSession([
        baseRow("op-1", { mine: true, authorKind: "human", body: "Status?" }),
        baseRow("real-1", { body: "All green.", liveTurnEnded: true }),
        pastedBus("bus-1", "m_1", "fyi 1"),
        baseRow("noop-1", { body: "No response requested.", liveTurnEnded: true }),
        rawBus("bus-2", "m_2", "fyi 2"),
        baseRow("noop-2", { body: "No response requested.", liveTurnEnded: true }),
        pastedBus("bus-3", "m_3", "fyi 3"),
        baseRow("noop-3", { body: "No response requested.", liveTurnEnded: true }),
      ]);

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual(["op-1", "real-1"]);
      expect(contract.core.transcript.messages.map((m) => m.id)).toEqual([
        "op-1",
        "real-1",
        "bus-1",
        "noop-1",
        "bus-2",
        "noop-2",
        "bus-3",
        "noop-3",
      ]);
    });

    it("never splits an open turn on a mid-turn bus steer (no-op text before real reply)", () => {
      const contract = buildSession([
        baseRow("op-1", { mine: true, authorKind: "human", body: "Check this" }),
        baseRow("mid-1", { body: "No response requested." }),
        rawBus("steer-bus", "m_steer", "urgent context"),
        baseRow("mid-2", { body: "Actually here is the real reply.", liveTurnEnded: true }),
      ]);

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual([
        "op-1",
        "mid-1",
        "mid-2",
      ]);
    });

    it("never splits an open turn on a mid-turn bus steer (real text before no-op tail)", () => {
      const contract = buildSession([
        baseRow("op-1", { mine: true, authorKind: "human", body: "Check this" }),
        baseRow("mid-1", { body: "Working on it." }),
        rawBus("steer-bus", "m_steer", "urgent context"),
        baseRow("mid-2", { body: "No response requested.", liveTurnEnded: true }),
      ]);

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual([
        "op-1",
        "mid-1",
        "mid-2",
      ]);
    });

    it("keeps unsettled liveTurnEnded rows visible until affirmatively markdownSettled", () => {
      const contract = buildSession([
        baseRow("op-1", { mine: true, authorKind: "human", body: "Hi" }),
        baseRow("noop-unsettled", {
          body: "No response requested.",
          markdownSettled: false,
          liveTurnEnded: true,
        }),
      ]);

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual([
        "op-1",
        "noop-unsettled",
      ]);
    });

    it("hides completed earlier live no-op turn while keeping a newer in-flight turn visible", () => {
      const contract = buildSession(
        [
          rawBus("bus-1", "m_1", "fyi 1"),
          baseRow("noop-1", { body: "No response requested.", liveTurnEnded: true }),
          rawBus("bus-2", "m_2", "fyi 2"),
          baseRow("noop-2", { body: "No response requested.", markdownSettled: false }),
        ],
        { inFlight: true },
      );

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual(["noop-2"]);
    });

    it("flushes on tool rows carrying liveTurnEnded or recordedTurnEnded while keeping tool chips visible", () => {
      const tool = {
        id: "call-1",
        name: "Bash",
        status: "done",
        args: '{"command":"true"}',
        result: "",
      };
      const contract = buildSession(
        [
          baseRow("tool-0", { body: "", tool: { ...tool, id: "call-0" }, recordedTurnEnded: true }),
          rawBus("bus-1", "m_1", "fyi 1"),
          baseRow("noop-1", { body: "No response requested." }),
          baseRow("tool-1", { body: "", tool, liveTurnEnded: true }),
        ],
        {
          pagination: { hasBefore: true, loadingBefore: false, loadBefore: () => {} },
        },
      );

      expect(contract.core.transcript.rows.map((r) => r.kind)).toEqual([
        "tool_call_group",
        "message",
        "tool_call_group",
      ]);
      expect(contract.core.transcript.rows[1]).toMatchObject({
        role: "system", content: "fyi 1", metadata: { incomingSender: "coordinator" },
      });
      const callIds = contract.core.transcript.rows.flatMap((r) =>
        r.kind === "tool_call_group" ? r.calls.map((c) => c.toolCallId) : [],
      );
      expect(callIds).toEqual(["call-0", "call-1"]);
    });

    it("fails closed on the first turn after hasBefore or gapBefore, then hides subsequent completed bus turns", () => {
      const contract = buildSession(
        [
          baseRow("noop-before-cut", { body: "No response requested.", liveTurnEnded: true }),
          rawBus("bus-1", "m_1", "fyi 1"),
          baseRow("noop-after-cut", { body: "No response requested.", liveTurnEnded: true }),
          baseRow("noop-after-gap", {
            body: "No response requested.",
            gapBefore: true,
            liveTurnEnded: true,
          }),
          rawBus("bus-2", "m_2", "fyi 2"),
          baseRow("noop-after-gap-next", { body: "No response requested.", liveTurnEnded: true }),
        ],
        {
          pagination: { hasBefore: true, loadingBefore: false, loadBefore: () => {} },
        },
      );

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual([
        "noop-before-cut",
        "nexus-history-gap:noop-after-gap",
        "noop-after-gap",
      ]);
    });

    it("never hides on non-Claude sessions", () => {
      const contract = buildSession(
        [
          rawBus("bus-1", "m_1", "fyi 1"),
          baseRow("noop-1", { body: "No response requested.", liveTurnEnded: true }),
        ],
        { claudeSession: false },
      );

      expect(contract.core.transcript.rows.map((r) => r.id)).toEqual(["noop-1"]);
    });
  });
});

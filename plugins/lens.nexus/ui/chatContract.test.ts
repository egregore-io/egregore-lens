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
} from "./chatContract";
import * as nexusChatContract from "./chatContract";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { NEXUS_CHANNEL_INTRO_KIND } from "./channelIntro";

const ROWS = [
  {
    key: "1",
    author: "harbor",
    authorKind: "claude",
    sessionId: "s_harbor",
    mine: false,
    when: 1000,
    summary: "deploying",
    body: "deploying",
    presence: "online",
    currentWork: "deploy",
    model: "claude-opus-4.8",
    replies: { count: 2, repliers: ["cara", "liv"], lastAt: 900 },
  },
] as const;

const chatPlane = createChatPlaneContract();

function baseOptions() {
  // Model selection options are gone on purpose: reported state only —
  // the contract accepts no activeModel/onModelChange any more.
  return {};
}

describe("buildNexusChatContract", () => {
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
      operatorName: "Operator",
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
    expect(derive({ mode: "session", target: "harbor" })).toEqual({
      chatId: "nexus:session:harbor",
      sessionId: "nexus:harbor",
      surfaceId: "nexus-conversation:harbor",
    });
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
        target: "harbor",
        operatorName: "owner",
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
        agentId: "a_harbor",
        sessionId: "s_harbor",
        runtimeId: "runtime-harbor",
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
      operatorName: "Operator",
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
        name: "harbor",
        harness: "claude",
        model: "claude-opus-4.8",
        currentWork: "deploy",
        presence: "online",
      },
      nexus: {
        mode: "thread",
        target: "core-leads",
        replies: { count: 2, repliers: ["cara", "liv"], lastAt: 900 },
      },
    });
  });

  it("publishes canonical message identity separately from the render key", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Operator",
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

  it("stamps side-chat row context for context-aware author affordances", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Operator",
      rows: ROWS,
      inFlight: false,
      surfaceRole: "side",
      ...baseOptions(),
      onSubmit: async () => {},
    });

    expect(contract.core.transcript.messages[0]?.metadata).toMatchObject({
      nexus: {
        mode: "thread",
        target: "core-leads",
        surfaceRole: "side",
      },
    });
    expect(contract.core.transcript.rows[1]).toMatchObject({
      metadata: {
        nexus: {
          surfaceRole: "side",
        },
      },
    });
  });

  it("author metadata carries the RAW harness for avatar rendering", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "thread",
      target: "core-leads",
      operatorName: "Operator",
      rows: [
        { ...ROWS[0], authorKind: "claude" },
        {
          key: "2",
          author: "Operator",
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
      operatorName: "Operator",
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
      operatorName: "Operator",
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
      operatorName: "Operator",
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
          path: "/home/developer/Pictures/wire.png",
          original_path: "/home/developer/Pictures/wire.png",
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
      "- wire.png: /home/developer/Pictures/wire.png",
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
        path: "/home/developer/Pictures/wire.png",
        thumbPath: "/tmp/lens-image-attachments/wire-thumb.jpg",
      },
    ]);
    expect(stripNexusAttachmentBlock(body)).toBe("please inspect");
  });

  it("session mode leaves rows on the core conversation path", () => {
    const contract = buildNexusChatContract({
      chatPlane,
      mode: "session",
      target: "harbor",
      operatorName: "Operator",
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

// --- union coverage: cara's session-lane suite over the chatPlane path -------
import { NEXUS_SIGNAL_KIND } from "./signalTile";

describe("buildNexusChatContract (session-lane suite)", () => {
  const chatPlane2 = createChatPlaneContract();

  it("dm mode renders as a thread (synthetic DM thread) with the channel row kind", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "dm",
      target: "harbor",
      operatorName: "cara",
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

  it("session rows with <nexus> blocks upgrade to the D5 signal tile", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "harbor",
      operatorName: "cara",
      rows: [
        {
          ...ROWS[0],
          body: '<nexus from="liv" kind="agent">status?</nexus>',
        },
      ],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });
    const row = contract.core.transcript.rows[0];
    expect(row).toMatchObject({
      kind: "message",
      renderKind: NEXUS_SIGNAL_KIND,
    });
  });

  it("routes a canonical nexus-batch envelope through the signal tile", () => {
    const contract = buildNexusChatContract({
      chatPlane: chatPlane2,
      mode: "session",
      target: "prism",
      operatorName: "Owner",
      rows: [
        {
          ...ROWS[0],
          body: [
            '<nexus-batch dms="1" thread="1" total="2" receiver="s_prism">',
            '  <nexus from="Bravo" kind="agent" scope="dm" id="m_dm" target="dm:s_prism" receiver="s_prism">DM update</nexus>',
            '  <nexus from="Bravo" kind="agent" scope="thread" id="m_thread" target="thread:Lens Team Updated" receiver="s_prism" thread="Lens Team Updated">Thread update</nexus>',
            "</nexus-batch>",
          ].join("\n"),
        },
      ],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });

    expect(contract.core.transcript.rows[0]).toMatchObject({
      kind: "message",
      renderKind: NEXUS_SIGNAL_KIND,
    });
  });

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
      target: "harbor",
      operatorName: "cara",
      rows: [toolRow("t1"), toolRow("t2")],
      inFlight: false,
      ...baseOptions(),
      onSubmit: async () => {},
    });
    expect(contract.core.transcript.rows).toHaveLength(1);
    const group = contract.core.transcript.rows[0];
    expect(group).toMatchObject({ kind: "tool_call_group" });
    if (group?.kind === "tool_call_group") {
      expect(group.calls.map((c) => c.toolCallId)).toEqual(["t1", "t2"]);
    }
  });

  it("keeps the model profile absent outside the exact session lane", () => {
    for (const mode of ["thread", "dm"] as const) {
      const contract = buildNexusChatContract({
        chatPlane: chatPlane2,
        mode,
        target: mode === "thread" ? "core-leads" : "harbor",
        operatorName: "cara",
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
});

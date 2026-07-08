// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  COMPOSER_SURFACE_ATTACHMENT_IDS,
  COMPOSER_SURFACE_ATTACHMENT_RECORDS,
  COMPOSER_SURFACE_ATTACHMENT_SOURCE_FILES,
} from "./composerAttachmentContract";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ExtensionAssistantComposer } from "@/ui/extensions/chat";
import { buildNexusChatContract } from "../../../../../plugins/lens.nexus/ui/chatContract";

const { mockSurfaceUserActionError } = vi.hoisted(() => ({
  mockSurfaceUserActionError: vi.fn(),
}));

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: mockSurfaceUserActionError,
}));

const REPO_ROOT = process.cwd();

describe("composer attachment contract", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("enumerates every known chat or agent composer surface", () => {
    expect(Object.keys(COMPOSER_SURFACE_ATTACHMENT_RECORDS).sort()).toEqual(
      [...COMPOSER_SURFACE_ATTACHMENT_IDS].sort(),
    );
    for (const id of COMPOSER_SURFACE_ATTACHMENT_IDS) {
      expect(COMPOSER_SURFACE_ATTACHMENT_RECORDS[id]).toMatchObject({
        clearsDraft: "after-success-only",
        preservesOnFailure: true,
      });
      expect(
        COMPOSER_SURFACE_ATTACHMENT_SOURCE_FILES[id].length,
      ).toBeGreaterThan(0);
    }
  });

  it("rejects new composer-like production call sites until the record is extended", () => {
    const discovered = discoverComposerSurfaceFiles();
    const expected = new Set(
      Object.values(COMPOSER_SURFACE_ATTACHMENT_SOURCE_FILES).flat(),
    );

    expect(discovered).toEqual([...expected].sort());
  });

  it("declares extension assistant composers unavailable and renders no image affordance", () => {
    const records = [
      COMPOSER_SURFACE_ATTACHMENT_RECORDS["extension.actionBoardAssistant"],
      COMPOSER_SURFACE_ATTACHMENT_RECORDS["extension.assistantComposer"],
    ];
    for (const record of records) {
      expect(record).toMatchObject({
        submitShape: "declared-unavailable",
        usesSharedAttachmentCore: false,
      });
    }

    render(<ExtensionAssistantComposer />);

    expect(screen.queryByRole("button", { name: "Add content" })).toBeNull();
    expect(screen.queryByLabelText("Choose image attachment")).toBeNull();
    expect(screen.queryByText(/Add attachment/i)).toBeNull();
  });

  it("keeps extension assistant draft text when declared-unavailable submit fails", async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error("assistant down"));
    render(<ExtensionAssistantComposer onSubmit={onSubmit} />);

    const input = screen.getByPlaceholderText(
      "Ask assistant...",
    ) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "turn this into actions" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith("turn this into actions");
    });
    expect(input.value).toBe("turn this into actions");
    expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        action: "extension.composer.submit",
        area: "extension-assistant",
      }),
    );
  });

  it("makes the nexus custom submitter convert attachments into text references", async () => {
    const onSubmit = vi.fn();
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "thread",
      target: "egregore-features",
      operatorName: "Earl Tan",
      rows: [],
      inFlight: false,
      activeModel: { provider: "gpt-5-codex", reasoningEffort: "auto" },
      onModelChange: async () => {},
      onSubmit,
    });

    await contract.core.composer.submit({
      text: "ship this",
      attachments: [
        {
          label: "wire.png",
          media_kind: "image",
          mime_type: "image/png",
          path: "/tmp/wire.png",
          thumb_path: "/tmp/wire-thumb.jpg",
        },
      ],
    });

    expect(onSubmit).toHaveBeenCalledWith(
      [
        "ship this",
        "",
        "Attachments:",
        "- wire.png: /tmp/wire.png",
        "  thumbnail: /tmp/wire-thumb.jpg",
      ].join("\n"),
    );
  });

  it("exposes typed surface attachment capability through the chat contract", () => {
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "thread",
      target: "egregore-features",
      operatorName: "Earl Tan",
      rows: [],
      inFlight: false,
      activeModel: { provider: "gpt-5-codex", reasoningEffort: "auto" },
      onModelChange: async () => {},
      onSubmit: vi.fn(),
    });

    expect(contract.addOns.attachments).toEqual({
      available: true,
      kinds: ["image"],
    });
  });
});

function discoverComposerSurfaceFiles(): string[] {
  const files = [
    ...walk(path.join(REPO_ROOT, "src")),
    ...walk(path.join(REPO_ROOT, "plugins")),
  ];
  const discovered = new Set<string>();
  const composerSurfacePattern =
    /\bexport function ExtensionAssistantComposer\b|<\s*(?:ComposerInput|Composer|ExtensionAssistantComposer)\b/;

  for (const file of files) {
    const repoPath = path.relative(REPO_ROOT, file);
    if (!/\.(tsx)$/.test(repoPath)) continue;
    if (repoPath.includes(".test.")) continue;
    if (repoPath.includes("__tests__")) continue;
    const source = readFileSync(file, "utf8");
    if (composerSurfacePattern.test(source)) discovered.add(repoPath);
  }
  if (
    readFileSync(
      path.join(REPO_ROOT, "plugins/lens.nexus/ui/chatContract.ts"),
      "utf8",
    ).includes("formatNexusAttachmentBody")
  ) {
    discovered.add("plugins/lens.nexus/ui/chatContract.ts");
  }

  return [...discovered].sort();
}

function walk(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const next = path.join(root, entry);
    const stat = statSync(next);
    if (stat.isDirectory()) out.push(...walk(next));
    else out.push(next);
  }
  return out;
}

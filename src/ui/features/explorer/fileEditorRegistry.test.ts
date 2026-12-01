// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { promoteManifest } from "@/plugin/loadManifests";
import {
  __resetPluginActivations,
  registerManifestPlugins,
} from "@/plugin/registerManifestPlugins";
import {
  fileExtensionForPath,
  getFileEditorForPath,
  listFileEditors,
  normalizeFileEditorExtension,
  registerFileEditor,
  resetFileEditorsForTest,
  unregisterFileEditor,
  useFileEditorForPath,
  type SeatedFileEditorProps,
} from "./fileEditorRegistry";

function DummyEditor({ file }: SeatedFileEditorProps) {
  return createElement("div", { "data-testid": "dummy-seated-editor" }, file.path);
}

const dummyFile: WorkspaceFileReadResult = {
  binary: true,
  contents: "",
  lines: 0,
  path: "/decks/demo.pptx",
  size_bytes: 2048,
  tokens: 0,
  truncated: false,
};

function makeEditorProps(file = dummyFile): SeatedFileEditorProps {
  return {
    file,
    visitId: "visit-1",
    mode: "read",
    dirty: false,
    saving: false,
    binarySession: null,
    onDirtyChange: vi.fn(),
    onValidationErrorChange: vi.fn(),
    onEditCapabilityChange: vi.fn(),
    onStatusChange: vi.fn(),
    registerBeforeSaveValidate: vi.fn(),
    registerDiscardHandler: vi.fn(),
    registerExportPdfHandler: vi.fn(),
    onOpenDefault: vi.fn(),
    onRequestModeChange: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  resetFileEditorsForTest();
  __resetPluginActivations();
});

describe("fileEditorRegistry", () => {
  it("normalizes extensions and resolves paths case-insensitively across POSIX and Windows paths", () => {
    expect(normalizeFileEditorExtension("PPTX")).toBe(".pptx");
    expect(normalizeFileEditorExtension(" .Ppt ")).toBe(".ppt");
    expect(fileExtensionForPath("/repo/decks/Q4.PPTX")).toBe(".pptx");
    expect(fileExtensionForPath("C:\\Work\\Deck.Ppt")).toBe(".ppt");
    expect(fileExtensionForPath("/repo/.gitignore")).toBeNull();
    expect(fileExtensionForPath("/repo/README")).toBeNull();
    expect(fileExtensionForPath(null)).toBeNull();

    const dispose = registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: ["PPTX", ".ppt"],
      binaryCapable: true,
      maxEditBytes: 52_428_800,
      Component: DummyEditor,
    });

    expect(getFileEditorForPath("/repo/deck.pptx")?.id).toBe("lens.slides:slides");
    expect(getFileEditorForPath("C:\\repo\\LEGACY.PPT")?.id).toBe("lens.slides:slides");
    expect(getFileEditorForPath("/repo/notes.md")).toBeNull();
    expect(listFileEditors()).toHaveLength(1);

    // Disposing removes cleanly and is idempotent.
    dispose();
    dispose();
    expect(getFileEditorForPath("/repo/deck.pptx")).toBeNull();
    expect(listFileEditors()).toHaveLength(0);
  });

  it("supports unregisterFileEditor and rejects invalid registrations", () => {
    expect(() =>
      registerFileEditor({
        id: "   ",
        title: "Empty",
        extensions: [".pptx"],
        binaryCapable: true,
        maxEditBytes: 1024,
        Component: DummyEditor,
      }),
    ).toThrow(/non-empty id/i);

    expect(() =>
      registerFileEditor({
        id: "bad.ext",
        title: "No ext",
        extensions: ["", "."],
        binaryCapable: true,
        maxEditBytes: 1024,
        Component: DummyEditor,
      }),
    ).toThrow(/at least one file extension/i);

    registerFileEditor({
      id: "pdf.seat",
      title: "PDF",
      extensions: [".pdf"],
      binaryCapable: true,
      maxEditBytes: 52_428_800,
      Component: DummyEditor,
    });
    expect(unregisterFileEditor("pdf.seat")).toBe(true);
    expect(unregisterFileEditor("pdf.seat")).toBe(false);
  });

  it("notifies useFileEditorForPath subscribers on register and unregister", () => {
    const { result } = renderHook(() => useFileEditorForPath("/repo/deck.pptx"));
    expect(result.current).toBeNull();

    let dispose!: () => void;
    act(() => {
      dispose = registerFileEditor({
        id: "slides.seat",
        title: "Slides",
        extensions: [".pptx"],
        binaryCapable: true,
        maxEditBytes: 52_428_800,
        Component: DummyEditor,
      });
    });
    expect(result.current?.id).toBe("slides.seat");

    act(() => {
      dispose();
    });
    expect(result.current).toBeNull();
  });

  it("registers manifest contributes.fileEditors lazily and activates bound renderer on mount", async () => {
    const manifest = promoteManifest("lens.testslides", {
      id: "lens.testslides",
      name: "Test Slides",
      version: "0.1.0",
      kernel: ">=1 <2",
      capabilities: [],
      contributes: {
        fileEditors: [
          {
            id: "slides",
            title: "Slides",
            extensions: [".pptx", ".ppt"],
            binaryCapable: true,
            maxEditBytes: 52_428_800,
          },
        ],
      },
    });
    const activate = vi.fn((ctx) => {
      ctx.fileEditors?.bind("slides", DummyEditor);
    });

    const reg = registerManifestPlugins({
      manifests: [manifest],
      entries: {
        "lens.testslides": async () => ({
          default: { activate },
        }),
      },
    });
    expect(reg.registered).toContain("lens.testslides");

    // Registered statically from manifest BEFORE plugin code runs.
    const seated = getFileEditorForPath("/decks/demo.pptx");
    expect(seated).not.toBeNull();
    expect(seated?.id).toBe("lens.testslides:slides");
    expect(seated?.binaryCapable).toBe(true);
    expect(activate).not.toHaveBeenCalled();

    const SeatedComp = seated!.Component;
    render(createElement(SeatedComp, makeEditorProps()));
    await waitFor(() =>
      expect(screen.getByTestId("dummy-seated-editor").textContent).toBe("/decks/demo.pptx"),
    );
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it("surfaces a gate error when a plugin declares contributes.fileEditors but never binds it", async () => {
    const manifest = promoteManifest("lens.unboundslides", {
      id: "lens.unboundslides",
      name: "Unbound Slides",
      version: "0.1.0",
      kernel: ">=1 <2",
      capabilities: [],
      contributes: {
        fileEditors: [
          {
            id: "slides",
            title: "Slides",
            extensions: [".pptx"],
            binaryCapable: true,
            maxEditBytes: 52_428_800,
          },
        ],
      },
    });

    registerManifestPlugins({
      manifests: [manifest],
      entries: {
        "lens.unboundslides": async () => ({
          default: { activate: () => {} },
        }),
      },
    });

    const seated = getFileEditorForPath("/decks/demo.pptx");
    expect(seated).not.toBeNull();
    const SeatedComp = seated!.Component;
    render(createElement(SeatedComp, makeEditorProps()));

    const alert = await screen.findByTestId("plugin-gate-error");
    expect(alert.textContent).toContain('file editor "slides"');
  });
});

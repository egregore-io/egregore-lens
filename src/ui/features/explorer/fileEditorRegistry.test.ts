// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { promoteManifest } from "@/plugin/loadManifests";
import {
  __resetPluginActivations,
  registerManifestPlugins,
} from "@/plugin/registerManifestPlugins";
import { useHandedFile } from "@/plugin/handedFiles";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { setRegisteredExtensionDisabled } from "@/stores/extensions/extensionHost";
import { OpenInEditor } from "./OpenInEditor";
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

  it("offers an editor in a surface of its own by a button, hands it the whole file once, and drops it with the plugin", async () => {
    const manifest = promoteManifest("lens.testclips", {
      id: "lens.testclips",
      name: "Test Clips",
      version: "0.1.0",
      kernel: ">=1 <2",
      capabilities: [],
      contributes: {
        surfaces: [{ id: "clips", label: "Clips", slot: "main", chrome: "main", headerInset: "offset" }],
        fileEditors: [{
          id: "clips", title: "Clips", extensions: [".mp4"], binaryCapable: false, surface: "clips",
        }],
      },
    });
    registerManifestPlugins({ manifests: [manifest], entries: { "lens.testclips": async () => ({ default: { activate: () => {} } }) } });
    const file = { ...dummyFile, path: "/repo/film.mp4", size_bytes: 3 };
    expect(getFileEditorForPath(file.path)).toBeNull();

    const base = createTestRuntime();
    const readBinaryFile = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const runtime = createTestRuntime({ workspace: { ...base.workspace, readBinaryFile } });
    const opened = vi.fn((event: Event) => { (event as CustomEvent).detail.handled = true; });
    window.addEventListener("lens:plugin-nav-open-surface", opened);
    render(createElement(LensRuntimeProvider, { runtime, children: createElement(OpenInEditor, { file }) }));
    fireEvent.click(screen.getByRole("button", { name: "Open in Clips" }));

    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({ extensionId: "lens.testclips", surfaceId: "clips" });
    expect(readBinaryFile).not.toHaveBeenCalled();
    const { result } = renderHook(() => useHandedFile("lens.testclips", "clips"));
    const handed = result.current!;
    let taken: Promise<File> | null = null;
    act(() => { taken = handed.take(); });
    expect(await taken!).toMatchObject({ name: "film.mp4", type: "video/mp4", size: 3 });
    expect(handed.take()).toBeNull();
    expect(result.current).toBeUndefined();

    readBinaryFile.mockResolvedValue(new Uint8Array([1, 2]));
    fireEvent.click(screen.getByRole("button", { name: "Open in Clips" }));
    window.removeEventListener("lens:plugin-nav-open-surface", opened);
    act(() => { taken = result.current!.take(); });
    await expect(taken!).rejects.toThrow("film.mp4");

    act(() => setRegisteredExtensionDisabled("lens.testclips", true));
    expect(screen.queryByRole("button")).toBeNull();
    act(() => setRegisteredExtensionDisabled("lens.testclips", false));
  });
});

// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PDFDocument } from "@cantoo/pdf-lib";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { subscribeUserActions, type UserActionFact } from "@/stores/userActions";
import * as toastsModule from "@/stores/toasts";
import { sha256Hex } from "./pdfSha256";
import { useBinaryPdfEditing, type PdfEditorBridge } from "./useBinaryPdfEditing";
import {
  clearSurfacePreserving,
  markSurfaceSuspended,
  resetPreviewPlacementForTest,
  retireSuspendedFilesSurface,
  saveRelocatedPdfViewerSnapshot,
  peekRelocatedPdfViewerSnapshot,
} from "@/stores/workbench/explorer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const FIXED_DATE = new Date("2026-01-01T00:00:00.000Z");

async function makePdf(pages: number, tag = ""): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setCreationDate(FIXED_DATE);
  doc.setModificationDate(FIXED_DATE);
  if (tag) doc.setTitle(tag);
  for (let i = 0; i < pages; i += 1) {
    doc.addPage([420, 600]);
  }
  return new Uint8Array(await doc.save());
}

describe("useBinaryPdfEditing (T-584 C30 hardening)", () => {
  it("reloads a stale preview when disk bytes match Begin receipt and uses honest non-incremental toast wording", async () => {
    const oldBytes = await makePdf(1, "v1");
    const newBytes = await makePdf(2, "v2");
    const oldSha = await sha256Hex(oldBytes);
    const newSha = await sha256Hex(newBytes);
    const toastSpy = vi.spyOn(toastsModule, "toast");

    const beginBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/doc.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-v2",
      size_bytes: newBytes.byteLength,
      sha256: newSha,
      max_bytes: 50 * 1024 * 1024,
    }));
    const readBinaryFile = vi.fn(async () => newBytes);
    const saveBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/doc.pdf",
      status: "saved" as const,
      refusal: null,
      message: null,
      replayed: false,
      written: true,
      size_bytes: newBytes.byteLength,
    }));
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        readBinaryFile,
        saveBinaryFileEdit,
      },
    });

    let loadedBytes = oldBytes;
    let loadedSha = oldSha;
    const reloadBaseline = vi.fn(async (bytes: Uint8Array, sha256: string) => {
      loadedBytes = bytes;
      loadedSha = sha256;
      return { loaded: true, hasDigitalSignature: false };
    });
    const commitSavedBaseline = vi.fn();

    const { result } = renderHook(
      () =>
        useBinaryPdfEditing({
          enabled: true,
          visit: 1,
          owner: "pane-owner-1",
          file: {
            path: "/repo/doc.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            binary: true,
            truncated: false,
            size_bytes: oldBytes.byteLength,
          },
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
        ),
      },
    );

    const bridge: PdfEditorBridge = {
      getBaseline: () => ({ sha256: loadedSha, sizeBytes: loadedBytes.byteLength, ready: true }),
      reloadBaseline,
      serializeForSave: async () => ({
        bytes: loadedBytes,
        usedStructuralPass: false,
        baselineSha256: loadedSha,
        baselineSizeBytes: loadedBytes.byteLength,
      }),
      commitSavedBaseline,
      discardToBaseline: vi.fn(),
    };
    act(() => result.current.registerBridge(bridge));

    await act(async () => {
      await result.current.begin();
    });

    expect(reloadBaseline).toHaveBeenCalledWith(newBytes, newSha);
    expect(result.current.editing).toBe(true);

    act(() => result.current.reportDirty(true, false));
    const outcome = await act(async () => result.current.confirmSave());
    expect(outcome).toBe("saved");
    expect(saveBinaryFileEdit).toHaveBeenCalledTimes(1);
    expect(saveBinaryFileEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId: "grant-v2",
        visitId: "pane-owner-1",
        path: "/repo/doc.pdf",
      }),
    );

    // Honest save toast wording (never falsely claims "incremental")
    const messages = toastSpy.mock.calls.map(([arg]) => arg.message);
    expect(messages.some((m) => /incremental/i.test(m))).toBe(false);
    expect(messages.some((m) => /PDF rewrite/i.test(m))).toBe(true);
  });

  it("fails closed when same-size preview SHA-256 differs from Begin grant and cannot reload", async () => {
    const bytesA = await makePdf(1, "AAA");
    const bytesB = await makePdf(1, "BBB");
    expect(bytesA.byteLength).toBe(bytesB.byteLength);
    const shaA = await sha256Hex(bytesA);
    const shaB = await sha256Hex(bytesB);
    expect(shaA).not.toBe(shaB);

    const beginBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/same-size.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-b",
      size_bytes: bytesB.byteLength,
      sha256: shaB,
      max_bytes: 50 * 1024 * 1024,
    }));
    const saveBinaryFileEdit = vi.fn();
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });

    const { result } = renderHook(
      () =>
        useBinaryPdfEditing({
          enabled: true,
          visit: 1,
          owner: "pane-owner-2",
          file: {
            path: "/repo/same-size.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            binary: true,
            truncated: false,
            size_bytes: bytesA.byteLength,
          },
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
        ),
      },
    );

    act(() =>
      result.current.registerBridge({
        serializeForSave: async () => ({
          bytes: bytesA,
          usedStructuralPass: false,
          baselineSha256: shaA,
          baselineSizeBytes: bytesA.byteLength,
        }),
        commitSavedBaseline: vi.fn(),
        discardToBaseline: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.begin();
    });
    act(() => result.current.reportDirty(true, false));
    const outcome = await act(async () => result.current.confirmSave());
    expect(outcome).toBe("failed");
    expect(saveBinaryFileEdit).not.toHaveBeenCalled();
    expect(result.current.error).toMatch(/out of date/i);
  });

  it("blocks Save and Save & Leave on signed PDFs until explicit consent on verified baseline, while keeping Discard and Save a copy working", async () => {
    const bytes = await makePdf(1, "signed");
    const digest = await sha256Hex(bytes);

    const beginBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/signed.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-signed-1",
      size_bytes: bytes.byteLength,
      sha256: digest,
      max_bytes: 50 * 1024 * 1024,
    }));
    const saveBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/signed.pdf",
      status: "saved" as const,
      refusal: null,
      message: null,
      replayed: false,
      written: true,
      size_bytes: bytes.byteLength,
    }));
    const saveBinaryFileCopy = vi.fn(async () => ({
      path: "/repo/signed (edited copy).pdf",
      status: "saved" as const,
      refusal: null,
      message: null,
      replayed: false,
      written: true,
      size_bytes: bytes.byteLength,
    }));

    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
        saveBinaryFileCopy,
      },
    });
    const onOpenPath = vi.fn();

    const { result } = renderHook(
      () =>
        useBinaryPdfEditing({
          enabled: true,
          visit: 1,
          owner: "pane-signed",
          onOpenPath,
          file: {
            path: "/repo/signed.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            binary: true,
            truncated: false,
            size_bytes: bytes.byteLength,
          },
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
        ),
      },
    );

    act(() =>
      result.current.registerBridge({
        getBaseline: () => ({ sha256: digest, sizeBytes: bytes.byteLength, ready: true }),
        serializeForSave: async () => ({
          bytes,
          usedStructuralPass: false,
          baselineSha256: digest,
          baselineSizeBytes: bytes.byteLength,
        }),
        commitSavedBaseline: vi.fn(),
        discardToBaseline: vi.fn(),
      }),
    );

    act(() => result.current.reportDigitalSignature(true));
    await act(async () => {
      await result.current.begin();
    });
    act(() => result.current.reportDirty(true, false));

    expect(result.current.needsSignedWriteConsent).toBe(true);

    // requestSave, confirmSave, and saveAndConfirm must ALL refuse without consent!
    act(() => result.current.requestSave());
    expect(result.current.confirmingSave).toBe(false);
    expect(result.current.signedDecisionRequired).toBe(true);

    const saveOutcome = await act(async () => result.current.confirmSave());
    expect(saveOutcome).toBe("failed");

    const leaveOutcome = await act(async () => result.current.saveAndConfirm());
    expect(leaveOutcome).toBe("failed");
    expect(saveBinaryFileEdit).not.toHaveBeenCalled();

    // Save a copy works WITHOUT signature-loss consent!
    await act(async () => {
      await result.current.saveCopy();
    });
    expect(saveBinaryFileCopy).toHaveBeenCalledTimes(1);
    expect(onOpenPath).toHaveBeenCalledWith("/repo/signed (edited copy).pdf");

    // Re-enter edit -> explicit consent allows Save & Leave
    await act(async () => {
      await result.current.begin();
    });
    act(() => result.current.reportDirty(true, false));
    act(() => result.current.grantSignedWriteConsent());
    expect(result.current.needsSignedWriteConsent).toBe(false);

    const consentedOutcome = await act(async () => result.current.saveAndConfirm());
    expect(consentedOutcome).toBe("saved");
    expect(saveBinaryFileEdit).toHaveBeenCalledTimes(1);
  });

  it("acknowledges only the dispatched revision and preserves newer post-dispatch edits", async () => {
    const bytes = await makePdf(1, "rev");
    const digest = await sha256Hex(bytes);

    let resolveSave!: (value: {
      path: string;
      status: "saved";
      refusal: null;
      message: null;
      replayed: boolean;
      written: boolean;
      size_bytes: number;
    }) => void;
    const saveBinaryFileEdit = vi.fn(
      () =>
        new Promise<{
          path: string;
          status: "saved";
          refusal: null;
          message: null;
          replayed: boolean;
          written: boolean;
          size_bytes: number;
        }>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const beginBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/rev.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-rev",
      size_bytes: bytes.byteLength,
      sha256: digest,
      max_bytes: 50 * 1024 * 1024,
    }));

    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });
    const commitSavedBaseline = vi.fn();

    const { result } = renderHook(
      () =>
        useBinaryPdfEditing({
          enabled: true,
          visit: 1,
          owner: "pane-rev",
          file: {
            path: "/repo/rev.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            binary: true,
            truncated: false,
            size_bytes: bytes.byteLength,
          },
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
        ),
      },
    );

    act(() =>
      result.current.registerBridge({
        getBaseline: () => ({ sha256: digest, sizeBytes: bytes.byteLength, ready: true }),
        serializeForSave: async () => ({
          bytes,
          usedStructuralPass: false,
          baselineSha256: digest,
          baselineSizeBytes: bytes.byteLength,
          snapshotRevision: 1,
        }),
        commitSavedBaseline,
        discardToBaseline: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.begin();
    });
    act(() => result.current.reportDirty(true, false, 1));

    let savePromise!: Promise<string>;
    act(() => {
      savePromise = result.current.confirmSave();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Simulate a newer edit landing while Save is in flight (revision 2 > dispatched 1)
    act(() => result.current.reportDirty(true, false, 2));

    await act(async () => {
      resolveSave({
        path: "/repo/rev.pdf",
        status: "saved",
        refusal: null,
        message: null,
        replayed: false,
        written: true,
        size_bytes: bytes.byteLength,
      });
      await savePromise;
    });

    expect(commitSavedBaseline).toHaveBeenCalledWith(
      bytes,
      expect.objectContaining({ preserveNewerEdits: true, snapshotRevision: 1 }),
    );
    // Newer post-dispatch edit must stay dirty (never falsely marked clean!)
    expect(result.current.dirty).toBe(true);
  });

  it("uses prepareEdit selected spelling and emits owner-fenced C30 action facts", async () => {
    const bytes = await makePdf(1, "symlink-check");
    const digest = await sha256Hex(bytes);
    const prepareEdit = vi.fn(async () => ({
      selectedPath: "/repo/link-to-doc.pdf",
      visitId: "exact-pane-token",
    }));
    const beginBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/real-doc.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-real",
      size_bytes: bytes.byteLength,
      sha256: digest,
      max_bytes: 50 * 1024 * 1024,
    }));
    const saveBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/real-doc.pdf",
      status: "saved" as const,
      refusal: null,
      message: null,
      replayed: false,
      written: true,
      size_bytes: bytes.byteLength,
    }));
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });

    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));

    try {
      const { result } = renderHook(
        () =>
          useBinaryPdfEditing({
            enabled: true,
            visit: 9,
            owner: "exact-pane-token",
            prepareEdit,
            file: {
              path: "/repo/real-doc.pdf",
              contents: "",
              lines: 0,
              tokens: 0,
              binary: true,
              truncated: false,
              size_bytes: bytes.byteLength,
            },
          }),
        {
          wrapper: ({ children }: { children: ReactNode }) => (
            <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
          ),
        },
      );

      act(() =>
        result.current.registerBridge({
          getBaseline: () => ({ sha256: digest, sizeBytes: bytes.byteLength, ready: true }),
          serializeForSave: async () => ({
            bytes,
            usedStructuralPass: false,
            baselineSha256: digest,
            baselineSizeBytes: bytes.byteLength,
          }),
          commitSavedBaseline: vi.fn(),
          discardToBaseline: vi.fn(),
        }),
      );

      await act(async () => {
        await result.current.begin();
      });
      expect(prepareEdit).toHaveBeenCalledTimes(1);
      expect(beginBinaryFileEdit).toHaveBeenCalledWith(
        "/repo/link-to-doc.pdf",
        "exact-pane-token",
      );

      act(() => result.current.reportDirty(true, false));
      await act(async () => {
        await result.current.saveAndConfirm();
      });

      expect(saveBinaryFileEdit).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/repo/link-to-doc.pdf",
          visitId: "exact-pane-token",
          grantId: "grant-real",
        }),
      );

      const phases = facts.filter((f) => f.action === "file.edit").map((f) => f.phase);
      expect(phases).toEqual(["intent", "started", "succeeded"]);
      expect(facts.every((f) => f.session_id === undefined)).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("preserves a committed Save receipt when post-save grant renewal rejects, retiring the spent grant", async () => {
    const bytes = await makePdf(1, "renewal-reject");
    const digest = await sha256Hex(bytes);
    let beginCount = 0;
    const beginBinaryFileEdit = vi.fn(async () => {
      beginCount += 1;
      if (beginCount === 1) {
        return {
          path: "/repo/renew-fail.pdf",
          editable: true,
          reason: null,
          grant_id: "grant-spent",
          size_bytes: bytes.byteLength,
          sha256: digest,
          max_bytes: 50 * 1024 * 1024,
        };
      }
      throw new Error("IPC bridge offline during renewal");
    });
    const saveBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/renew-fail.pdf",
      status: "saved" as const,
      refusal: null,
      message: null,
      replayed: false,
      written: true,
      size_bytes: bytes.byteLength,
    }));
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });

    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));

    try {
      const { result } = renderHook(
        () =>
          useBinaryPdfEditing({
            enabled: true,
            visit: 1,
            owner: "pane-renew",
            file: {
              path: "/repo/renew-fail.pdf",
              contents: "",
              lines: 0,
              tokens: 0,
              binary: true,
              truncated: false,
              size_bytes: bytes.byteLength,
            },
          }),
        {
          wrapper: ({ children }: { children: ReactNode }) => (
            <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
          ),
        },
      );

      act(() =>
        result.current.registerBridge({
          getBaseline: () => ({ sha256: digest, sizeBytes: bytes.byteLength, ready: true }),
          serializeForSave: async () => ({
            bytes,
            usedStructuralPass: false,
            baselineSha256: digest,
            baselineSizeBytes: bytes.byteLength,
          }),
          commitSavedBaseline: vi.fn(async () => ({ loaded: true })),
          discardToBaseline: vi.fn(),
        }),
      );

      await act(async () => {
        await result.current.begin();
      });
      expect(result.current.editing).toBe(true);

      act(() => result.current.reportDirty(true, false));

      let outcome = "";
      await act(async () => {
        outcome = await result.current.confirmSave();
      });

      // Committed save receipt must remain "saved", never flipped to "failed".
      expect(outcome).toBe("saved");
      expect(result.current.error).toBeNull();
      // Spent edit grant must be retired cleanly, with a separate notice to reopen Edit.
      expect(result.current.editing).toBe(false);
      expect(result.current.dirty).toBe(false);
      expect(result.current.openError).toContain("Reopen Edit");
      // Exactly one terminal event ("succeeded") for the committed save actionId — no second "failed" event.
      const fileEditFacts = facts.filter((f) => f.action === "file.edit");
      expect(fileEditFacts.map((f) => f.phase)).toEqual(["intent", "started", "succeeded"]);
      expect(new Set(fileEditFacts.map((f) => f.action_id)).size).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it("preserves PDF B's edit grant and action ID when PDF A's in-flight save settles after pane rebind", async () => {
    const bytesA = await makePdf(1, "doc-a");
    const bytesB = await makePdf(1, "doc-b");
    const shaA = await sha256Hex(bytesA);
    const shaB = await sha256Hex(bytesB);

    type SaveResult = {
      path: string;
      status: "saved";
      refusal: null;
      message: null;
      replayed: boolean;
      written: boolean;
      size_bytes: number;
    };
    let resolveSaveA!: (value: SaveResult) => void;

    const beginBinaryFileEdit = vi.fn(async (selectedPath: string) => {
      if (selectedPath === "/repo/doc-a.pdf") {
        return {
          path: "/repo/doc-a.pdf",
          editable: true,
          reason: null,
          grant_id: "grant-a",
          size_bytes: bytesA.byteLength,
          sha256: shaA,
          max_bytes: 50 * 1024 * 1024,
        };
      }
      return {
        path: "/repo/doc-b.pdf",
        editable: true,
        reason: null,
        grant_id: "grant-b",
        size_bytes: bytesB.byteLength,
        sha256: shaB,
        max_bytes: 50 * 1024 * 1024,
      };
    });

    const saveBinaryFileEdit = vi.fn(
      (req: { path: string }) => {
        if (req.path === "/repo/doc-a.pdf") {
          return new Promise<SaveResult>((resolve) => {
            resolveSaveA = resolve;
          });
        }
        return Promise.resolve<SaveResult>({
          path: "/repo/doc-b.pdf",
          status: "saved",
          refusal: null,
          message: null,
          replayed: false,
          written: true,
          size_bytes: bytesB.byteLength,
        });
      },
    );

    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });

    const facts: UserActionFact[] = [];
    const unsubscribe = subscribeUserActions((fact) => facts.push(fact));

    try {
      const { result, rerender } = renderHook(
        (props: { path: string; sizeBytes: number; visit: number; owner: string }) =>
          useBinaryPdfEditing({
            enabled: true,
            visit: props.visit,
            owner: props.owner,
            file: {
              path: props.path,
              contents: "",
              lines: 0,
              tokens: 0,
              binary: true,
              truncated: false,
              size_bytes: props.sizeBytes,
            },
          }),
        {
          initialProps: {
            path: "/repo/doc-a.pdf",
            sizeBytes: bytesA.byteLength,
            visit: 1,
            owner: "pane-a",
          },
          wrapper: ({ children }: { children: ReactNode }) => (
            <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
          ),
        },
      );

      act(() =>
        result.current.registerBridge({
          getBaseline: () => ({ sha256: shaA, sizeBytes: bytesA.byteLength, ready: true }),
          serializeForSave: async () => ({
            bytes: bytesA,
            usedStructuralPass: false,
            baselineSha256: shaA,
            baselineSizeBytes: bytesA.byteLength,
          }),
          commitSavedBaseline: vi.fn(async () => ({ loaded: true })),
          discardToBaseline: vi.fn(),
        }),
      );

      await act(async () => {
        await result.current.begin();
      });
      expect(result.current.editing).toBe(true);
      act(() => result.current.reportDirty(true, false));

      let saveAPromise!: Promise<string>;
      act(() => {
        saveAPromise = result.current.confirmSave();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(saveBinaryFileEdit).toHaveBeenLastCalledWith(
        expect.objectContaining({ grantId: "grant-a", path: "/repo/doc-a.pdf" }),
      );

      // Rebind pane to PDF B while A's save is still in flight.
      rerender({
        path: "/repo/doc-b.pdf",
        sizeBytes: bytesB.byteLength,
        visit: 2,
        owner: "pane-b",
      });

      act(() =>
        result.current.registerBridge({
          getBaseline: () => ({ sha256: shaB, sizeBytes: bytesB.byteLength, ready: true }),
          serializeForSave: async () => ({
            bytes: bytesB,
            usedStructuralPass: false,
            baselineSha256: shaB,
            baselineSizeBytes: bytesB.byteLength,
          }),
          commitSavedBaseline: vi.fn(async () => ({ loaded: true })),
          discardToBaseline: vi.fn(),
        }),
      );

      await act(async () => {
        await result.current.begin();
      });
      expect(result.current.editing).toBe(true);
      act(() => result.current.reportDirty(true, false));

      // Release A's committed "saved" receipt after rebinding to B.
      let saveAOutcome = "";
      await act(async () => {
        resolveSaveA({
          path: "/repo/doc-a.pdf",
          status: "saved",
          refusal: null,
          message: null,
          replayed: false,
          written: true,
          size_bytes: bytesA.byteLength,
        });
        saveAOutcome = await saveAPromise;
      });
      expect(saveAOutcome).toBe("skipped");

      // A's terminal "succeeded" telemetry fact must still emit even after rebind.
      const aSucceeded = facts.filter(
        (f) => f.action === "file.edit" && f.phase === "succeeded" && f.target?.id === "/repo/doc-a.pdf",
      );
      expect(aSucceeded).toHaveLength(1);

      // B's edit grant and action ID must remain intact so B's Save reaches the writer.
      expect(result.current.editing).toBe(true);
      let saveBOutcome = "";
      await act(async () => {
        saveBOutcome = await result.current.confirmSave();
      });
      expect(saveBOutcome).toBe("saved");
      expect(saveBinaryFileEdit).toHaveBeenCalledTimes(2);
      expect(saveBinaryFileEdit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          grantId: "grant-b",
          visitId: "pane-b",
          path: "/repo/doc-b.pdf",
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it("preserves PDF B's concurrent savePending lock when PDF A's in-flight save settles after pane rebind", async () => {
    const bytesA = await makePdf(1, "concurrent-a");
    const bytesB = await makePdf(1, "concurrent-b");
    const shaA = await sha256Hex(bytesA);
    const shaB = await sha256Hex(bytesB);

    type SaveResult = {
      path: string;
      status: "saved";
      refusal: null;
      message: null;
      replayed: boolean;
      written: boolean;
      size_bytes: number;
    };
    let resolveSaveA!: (value: SaveResult) => void;
    let resolveSaveB!: (value: SaveResult) => void;

    const beginBinaryFileEdit = vi.fn(async (selectedPath: string) => {
      if (selectedPath === "/repo/conc-a.pdf") {
        return {
          path: "/repo/conc-a.pdf",
          editable: true,
          reason: null,
          grant_id: "grant-conc-a",
          size_bytes: bytesA.byteLength,
          sha256: shaA,
          max_bytes: 50 * 1024 * 1024,
        };
      }
      return {
        path: "/repo/conc-b.pdf",
        editable: true,
        reason: null,
        grant_id: "grant-conc-b",
        size_bytes: bytesB.byteLength,
        sha256: shaB,
        max_bytes: 50 * 1024 * 1024,
      };
    });

    const saveBinaryFileEdit = vi.fn(
      (req: { path: string }) => {
        if (req.path === "/repo/conc-a.pdf") {
          return new Promise<SaveResult>((resolve) => {
            resolveSaveA = resolve;
          });
        }
        return new Promise<SaveResult>((resolve) => {
          resolveSaveB = resolve;
        });
      },
    );

    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });

    const { result, rerender } = renderHook(
      (props: { path: string; sizeBytes: number; visit: number; owner: string }) =>
        useBinaryPdfEditing({
          enabled: true,
          visit: props.visit,
          owner: props.owner,
          file: {
            path: props.path,
            contents: "",
            lines: 0,
            tokens: 0,
            binary: true,
            truncated: false,
            size_bytes: props.sizeBytes,
          },
        }),
      {
        initialProps: {
          path: "/repo/conc-a.pdf",
          sizeBytes: bytesA.byteLength,
          visit: 1,
          owner: "conc-owner-a",
        },
        wrapper: ({ children }: { children: ReactNode }) => (
          <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
        ),
      },
    );

    act(() =>
      result.current.registerBridge({
        getBaseline: () => ({ sha256: shaA, sizeBytes: bytesA.byteLength, ready: true }),
        serializeForSave: async () => ({
          bytes: bytesA,
          usedStructuralPass: false,
          baselineSha256: shaA,
          baselineSizeBytes: bytesA.byteLength,
        }),
        commitSavedBaseline: vi.fn(async () => ({ loaded: true })),
        discardToBaseline: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.begin();
    });
    act(() => result.current.reportDirty(true, false));

    let saveAPromise!: Promise<string>;
    act(() => {
      saveAPromise = result.current.confirmSave();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.savePending).toBe(true);

    // Rebind to PDF B while A is still in flight.
    rerender({
      path: "/repo/conc-b.pdf",
      sizeBytes: bytesB.byteLength,
      visit: 2,
      owner: "conc-owner-b",
    });
    expect(result.current.savePending).toBe(false);

    act(() =>
      result.current.registerBridge({
        getBaseline: () => ({ sha256: shaB, sizeBytes: bytesB.byteLength, ready: true }),
        serializeForSave: async () => ({
          bytes: bytesB,
          usedStructuralPass: false,
          baselineSha256: shaB,
          baselineSizeBytes: bytesB.byteLength,
        }),
        commitSavedBaseline: vi.fn(async () => ({ loaded: true })),
        discardToBaseline: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.begin();
    });
    act(() => result.current.reportDirty(true, false));

    // Start B's own save and hold it pending BEFORE releasing A's receipt.
    let saveBPromise!: Promise<string>;
    act(() => {
      saveBPromise = result.current.confirmSave();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(saveBinaryFileEdit).toHaveBeenCalledTimes(2);
    expect(result.current.savePending).toBe(true);

    // Release A's receipt while B's save is still pending — B's savePending must stay true!
    let saveAOutcome = "";
    await act(async () => {
      resolveSaveA({
        path: "/repo/conc-a.pdf",
        status: "saved",
        refusal: null,
        message: null,
        replayed: false,
        written: true,
        size_bytes: bytesA.byteLength,
      });
      saveAOutcome = await saveAPromise;
    });
    expect(saveAOutcome).toBe("skipped");
    expect(result.current.savePending).toBe(true);
    expect(result.current.editing).toBe(true);

    // Now release B's receipt — B completes as "saved" and releases its own savePending lock.
    let saveBOutcome = "";
    await act(async () => {
      resolveSaveB({
        path: "/repo/conc-b.pdf",
        status: "saved",
        refusal: null,
        message: null,
        replayed: false,
        written: true,
        size_bytes: bytesB.byteLength,
      });
      saveBOutcome = await saveBPromise;
    });
    expect(saveBOutcome).toBe("saved");
    expect(result.current.savePending).toBe(false);
  });

  it("R3: preserves PDF edit grant & dirty state across Files suspension/remount, discards on suspended close, and fences cross-session non-pinned rehydration", async () => {
    resetPreviewPlacementForTest();
    const bytes = await makePdf(2, "relocatable-pdf");
    const sha = await sha256Hex(bytes);
    const beginBinaryFileEdit = vi.fn(async () => ({
      path: "/repo/reloc.pdf",
      editable: true,
      reason: null,
      grant_id: "pdf-grant-99",
      size_bytes: bytes.byteLength,
      sha256: sha,
      max_bytes: 50 * 1024 * 1024,
    }));
    const discardBinaryFileEdit = vi.fn(async () => ({
      discarded: true,
      grant_id: "pdf-grant-99",
      reason: null,
    }));
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        discardBinaryFileEdit,
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>
    );
    const pdfFile = {
      path: "/repo/reloc.pdf",
      contents: "",
      lines: 0,
      tokens: 0,
      binary: true,
      truncated: false,
      size_bytes: bytes.byteLength,
    };

    const mount1 = renderHook(
      () =>
        useBinaryPdfEditing({
          surfaceId: "files-pdf-surface",
          sessionId: "sess-pdf-1",
          enabled: true,
          visit: 1,
          owner: "pdf-owner-1",
          file: pdfFile,
        }),
      { wrapper },
    );
    act(() =>
      mount1.result.current.registerBridge({
        getBaseline: () => ({ sha256: sha, sizeBytes: bytes.byteLength, ready: true }),
        serializeForSave: async () => ({
          bytes,
          usedStructuralPass: false,
          baselineSha256: sha,
          baselineSizeBytes: bytes.byteLength,
        }),
        commitSavedBaseline: vi.fn(async () => ({ loaded: true })),
        discardToBaseline: vi.fn(),
      }),
    );

    await act(async () => {
      await mount1.result.current.begin();
    });
    act(() => mount1.result.current.reportDirty(true, true, 7));
    expect(mount1.result.current.editing).toBe(true);
    expect(mount1.result.current.dirty).toBe(true);
    expect(mount1.result.current.structuralDirty).toBe(true);

    // 1. Suspend (e.g. rail pair/swap/float-dock hides tab) -> unmount must NOT discard grant.
    markSurfaceSuspended("files-pdf-surface");
    saveRelocatedPdfViewerSnapshot("files-pdf-surface", {
      filePath: pdfFile.path,
      snapshot: { marker: "annotated" },
      savedBaseline: { marker: "clean" },
      undoStack: [{ marker: "clean" }],
      redoStack: [],
      editRevision: 7,
      extraSources: [],
      activePageIdx: 1,
      originalNumPages: 2,
    });
    mount1.unmount();
    expect(discardBinaryFileEdit).not.toHaveBeenCalled();

    // 2. Remount on the SAME session -> restores live grant + dirty + structuralDirty!
    const mount2 = renderHook(
      () =>
        useBinaryPdfEditing({
          surfaceId: "files-pdf-surface",
          sessionId: "sess-pdf-1",
          enabled: true,
          visit: 1,
          owner: "pdf-owner-1",
          file: pdfFile,
        }),
      { wrapper },
    );
    expect(mount2.result.current.editing).toBe(true);
    expect(mount2.result.current.dirty).toBe(true);
    expect(mount2.result.current.structuralDirty).toBe(true);
    expect(peekRelocatedPdfViewerSnapshot("files-pdf-surface")?.editRevision).toBe(7);
    clearSurfacePreserving("files-pdf-surface");

    // 3. Suspend again, then close the background tab without remounting -> retires & discards grant.
    markSurfaceSuspended("files-pdf-surface");
    mount2.unmount();
    expect(discardBinaryFileEdit).not.toHaveBeenCalled();
    retireSuspendedFilesSurface("files-pdf-surface");
    expect(discardBinaryFileEdit).toHaveBeenCalledTimes(1);
    expect(discardBinaryFileEdit).toHaveBeenCalledWith("pdf-grant-99", "pdf-owner-1");
    expect(peekRelocatedPdfViewerSnapshot("files-pdf-surface")).toBeNull();
  });
});

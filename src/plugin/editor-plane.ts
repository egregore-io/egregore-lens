/**
 * C42 Editor Plane plugin door (`kernel:editor-plane`).
 *
 * Public types + frozen `EDITOR_LIMITS` re-exported by `@lens/plugin`.
 * Zero CodeMirror, Lezer, file, clipboard, or network types/imports cross this boundary.
 */
import { createElement } from "react";
import { createEditorDocument, documentInternals } from "@/ui/features/editor/core/document";
import { LensEditor } from "@/ui/features/editor/core/LensEditor";
import {
  EDITOR_LIMITS,
  MARK_TONES,
  type AcknowledgeSavedResult,
  type C39AnchorResult,
  type C39FileRange,
  type ContextContributedItem,
  type ContextContributionRequest,
  type ContributeContextItems,
  type DisposeResult,
  type DocumentPhase,
  type EditorChangeNotice,
  type EditorCommandId,
  type EditorCursor,
  type EditorDocumentEvent,
  type EditorDocumentHandle,
  type EditorDocumentId,
  type EditorDocumentInput,
  type EditorDocumentSelection,
  type EditorDocumentState,
  type EditorKeyAction,
  type EditorLanguage,
  type EditorMark,
  type EditorMarkAction,
  type EditorMenuAction,
  type EditorMenuItem,
  type EditorPresentation,
  type EditorRange,
  type EditorSaveRequest,
  type EditorTextCommand,
  type EditorViewProps,
  type FacilityStatus,
  type FlushResult,
  type FrozenAnchor,
  type LensEditorComponent,
  type LineBreakKind,
  type MarkTone,
  type ReplaceRangeRequest,
  type ReplaceRangeResult,
  type RunCommandResult,
  type SetMarksResult,
  type TrackedRange,
  type TrackRangeResult,
} from "@/ui/features/editor/core/types";

export { EDITOR_LIMITS, MARK_TONES };
export type {
  AcknowledgeSavedResult,
  C39AnchorResult,
  C39FileRange,
  ContextContributedItem,
  ContextContributionRequest,
  ContributeContextItems,
  DisposeResult,
  DocumentPhase,
  EditorChangeNotice,
  EditorCommandId,
  EditorCursor,
  EditorDocumentEvent,
  EditorDocumentHandle,
  EditorDocumentId,
  EditorDocumentInput,
  EditorDocumentSelection,
  EditorDocumentState,
  EditorKeyAction,
  EditorLanguage,
  EditorMark,
  EditorMarkAction,
  EditorMenuAction,
  EditorMenuItem,
  EditorPresentation,
  EditorRange,
  EditorSaveRequest,
  EditorTextCommand,
  EditorViewProps,
  FacilityStatus,
  FlushResult,
  FrozenAnchor,
  LensEditorComponent,
  LineBreakKind,
  MarkTone,
  ReplaceRangeRequest,
  ReplaceRangeResult,
  RunCommandResult,
  SetMarksResult,
  TrackedRange,
  TrackRangeResult,
};

export type EditorPlaneFacilities = Readonly<{
  search: FacilityStatus;
  menu: FacilityStatus;
  vim: FacilityStatus;
  markdownLive: FacilityStatus;
}>;

export type EditorPlaneOpenResult =
  | Readonly<{ status: "ok"; document: EditorDocumentHandle }>
  | Readonly<{ status: "limit" }>
  | Readonly<{ status: "retired" }>;

export interface EditorPlaneContract {
  readonly version: 1;
  readonly facilities: EditorPlaneFacilities;
  openDocument(input: EditorDocumentInput): EditorPlaneOpenResult;
  readonly Editor: LensEditorComponent;
}

export interface EditorPlaneLifetime {
  readonly pluginId: string;
  isCurrent(): boolean;
  isRetiring(): boolean;
  registerDocument(handle: EditorDocumentHandle): void;
  ownsDocument(handle: EditorDocumentHandle): boolean;
  liveCount(): number;
  retire(): void;
}

const DEFAULT_FACILITIES: EditorPlaneFacilities = Object.freeze({
  search: Object.freeze({ available: true }),
  menu: Object.freeze({ available: true }),
  vim: Object.freeze({ available: false, reason: "Experimental preview mode" }),
  markdownLive: Object.freeze({ available: false, reason: "Experimental preview mode" }),
});

/**
 * Per-activation editor plane lifetime.
 * On retirement (deactivation, retry, failure, or supersession), synchronously
 * disposes every live owned document BEFORE cutting off callbacks so each still
 * delivers its final `reason: "dispose"` notice (C42).
 */
export function createEditorPlaneLifetime(pluginId: string): EditorPlaneLifetime {
  let active = true;
  let retiring = false;
  const liveDocs = new Set<EditorDocumentHandle>();
  const ownedDocs = new WeakSet<EditorDocumentHandle>();

  return Object.freeze({
    pluginId,
    isCurrent: () => active,
    isRetiring: () => retiring,
    registerDocument(handle: EditorDocumentHandle) {
      liveDocs.add(handle);
      ownedDocs.add(handle);
      documentInternals(handle).onDisposed(() => {
        liveDocs.delete(handle);
      });
    },
    ownsDocument: (handle: EditorDocumentHandle) => ownedDocs.has(handle),
    liveCount: () => liveDocs.size,
    retire() {
      if (!active) return;
      active = false;
      retiring = true;
      try {
        for (const doc of [...liveDocs]) {
          try {
            doc.dispose({ unsaved: "consumer-owns" });
          } catch {
            // Isolate individual document disposal failures.
          }
        }
      } finally {
        liveDocs.clear();
        retiring = false;
      }
    },
  });
}

export function createEditorPlaneContract(
  lifetime: EditorPlaneLifetime,
): EditorPlaneContract {
  const ActivationBoundEditor: LensEditorComponent = function ActivationBoundEditor(
    props: EditorViewProps,
  ) {
    if (!lifetime.isCurrent()) {
      return createElement(
        "div",
        { role: "status", className: "lens-editor-status" },
        "This editor is no longer active.",
      );
    }
    if (!props.document || !lifetime.ownsDocument(props.document)) {
      return createElement(
        "div",
        { role: "status", className: "lens-editor-status" },
        "This document does not belong to the active editor plane.",
      );
    }
    return createElement(LensEditor, props);
  };

  return Object.freeze({
    version: 1,
    facilities: DEFAULT_FACILITIES,
    openDocument(input: EditorDocumentInput): EditorPlaneOpenResult {
      if (!lifetime.isCurrent()) {
        return Object.freeze({ status: "retired" });
      }
      if (lifetime.liveCount() >= EDITOR_LIMITS.documentsPerOwner) {
        return Object.freeze({ status: "limit" });
      }

      const rawOnChange = input.onChange;
      const rawOnSaveRequest = input.onSaveRequest;
      const fencedInput: EditorDocumentInput = {
        ...input,
        ...(rawOnChange
          ? {
              onChange: (notice: EditorChangeNotice) => {
                // Allow normal notices while active, and final `dispose` notices during retirement.
                if (lifetime.isCurrent() || (lifetime.isRetiring() && notice.reason === "dispose")) {
                  rawOnChange(notice);
                }
              },
            }
          : {}),
        ...(rawOnSaveRequest
          ? {
              onSaveRequest: (req: EditorSaveRequest) => {
                if (lifetime.isCurrent()) {
                  rawOnSaveRequest(req);
                }
              },
            }
          : {}),
      };

      const doc = createEditorDocument(fencedInput);
      lifetime.registerDocument(doc);
      return Object.freeze({ status: "ok", document: doc });
    },
    Editor: ActivationBoundEditor,
  });
}

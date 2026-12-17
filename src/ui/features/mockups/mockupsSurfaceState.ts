import type {
  SurfaceInstanceStateContract,
  SurfaceInstanceStateDefinition,
} from "@/ui/workbench/contracts";
import type { MockupDocument } from "./mockupHeader";
import type { DesignRunSelection } from "./designRun/designRunModel";

export type MockupsViewMode = "canvas" | "list" | "pages";
export type MockupsCanvasMode = "look" | "note";
export type MockupsReviewTool = "note" | "edit";

export type MockupsSurfaceState = {
  doc: MockupDocument | null;
  view: MockupsViewMode;
  notesOpen: boolean;
  canvasMode: MockupsCanvasMode;
  reviewTool: MockupsReviewTool;
  /** C47 R: the last selection per design run in this pane, and the run view (pane state only). */
  runSelections: Record<string, DesignRunSelection>;
  runMode: "canvas" | "structured";
};

export const mockupsSurfaceState: SurfaceInstanceStateDefinition = {
  create: () => ({
    doc: null,
    view: "canvas",
    notesOpen: false,
    canvasMode: "note",
    reviewTool: "note",
    runSelections: {},
    runMode: "canvas",
  }),
};

function readRunSelections(value: unknown): Record<string, DesignRunSelection> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, DesignRunSelection> = {};
  for (const [runId, sel] of Object.entries(value as Record<string, unknown>).slice(-64)) {
    const s = sel as Partial<DesignRunSelection> | null;
    if (s && [s.revision, s.screen, s.state, s.viewport].every((v) => typeof v === "string" && v.length > 0 && v.length <= 64)) {
      out[runId] = { revision: s.revision!, screen: s.screen!, state: s.state!, viewport: s.viewport! };
    }
  }
  return out;
}

function isMockupDocument(value: unknown): value is MockupDocument {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<MockupDocument>;
  if (typeof candidate.path !== "string" || !candidate.path.trim()) return false;
  if (candidate.ticketId !== undefined && typeof candidate.ticketId !== "string") return false;
  if (candidate.sourceAgent !== undefined && typeof candidate.sourceAgent !== "string") return false;
  return true;
}

export function readMockupsSurfaceState(
  contract: SurfaceInstanceStateContract | undefined,
): MockupsSurfaceState {
  const snapshot = contract?.snapshot;
  if (!snapshot) {
    return {
      doc: null,
      view: "canvas",
      notesOpen: false,
      canvasMode: "note",
      reviewTool: "note",
      runSelections: {},
      runMode: "canvas",
    };
  }
  const rawDoc = snapshot.doc;
  const doc: MockupDocument | null = isMockupDocument(rawDoc)
    ? {
        path: rawDoc.path,
        ...(rawDoc.ticketId ? { ticketId: rawDoc.ticketId } : {}),
        ...(rawDoc.sourceAgent ? { sourceAgent: rawDoc.sourceAgent } : {}),
      }
    : null;
  const view: MockupsViewMode =
    snapshot.view === "list" || snapshot.view === "pages" || snapshot.view === "canvas"
      ? snapshot.view
      : "canvas";
  const canvasMode: MockupsCanvasMode =
    snapshot.canvasMode === "look" || snapshot.canvasMode === "note"
      ? snapshot.canvasMode
      : "note";
  const reviewTool: MockupsReviewTool =
    snapshot.reviewTool === "edit" || snapshot.reviewTool === "note"
      ? snapshot.reviewTool
      : "note";
  return {
    doc,
    view,
    notesOpen: snapshot.notesOpen === true,
    canvasMode,
    reviewTool,
    runSelections: readRunSelections(snapshot.runSelections),
    runMode: snapshot.runMode === "structured" ? "structured" : "canvas",
  };
}

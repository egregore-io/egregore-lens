import {
  createBoundedLocalRecords,
  useBoundedLocalRecord,
} from "@/ui/features/chat/interactive/boundedLocalRecords";
import type { Point2D } from "./reviewCardPosition";

const STORAGE_KEY = "egregore-lens.review-card-positions.v1";
const MAX_RECORDS = 128;

function readPoint(value: unknown): Point2D | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return null;
  }
  return { x, y };
}

const reviewCardPositionStore = createBoundedLocalRecords<Point2D>({
  storageKey: STORAGE_KEY,
  maxRecords: MAX_RECORDS,
  read: readPoint,
});

export function getRememberedReviewCardPosition(
  filePath: string,
): Point2D | null {
  if (!filePath) return null;
  return reviewCardPositionStore.get(filePath);
}

export function setRememberedReviewCardPosition(
  filePath: string,
  pos: Point2D | null,
): void {
  if (!filePath) return;
  if (pos === null) {
    reviewCardPositionStore.set(filePath, null);
    return;
  }
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
  reviewCardPositionStore.set(filePath, { x: pos.x, y: pos.y });
}

export function useRememberedReviewCardPosition(
  filePath: string,
): Point2D | null {
  const record = useBoundedLocalRecord(reviewCardPositionStore, filePath);
  return filePath ? record : null;
}

export function resetRememberedReviewCardPositionsForTest(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage failures in test cleanup.
  }
  reviewCardPositionStore.reload();
}

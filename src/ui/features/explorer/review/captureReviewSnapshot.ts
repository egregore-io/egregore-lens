export type ReviewSnapshotBounds = { x: number; y: number; width: number; height: number };
type ReviewSnapshot = { sha256: string };
type ReviewSnapshotBridge = {
  captureReviewSnapshot?(bounds: ReviewSnapshotBounds): Promise<ReviewSnapshot>;
};

/** Capture only the supplied visible document bounds in client CSS pixels. */
export async function captureReviewSnapshot(bounds: ReviewSnapshotBounds): Promise<ReviewSnapshot> {
  const bridge = typeof window === "undefined" ? undefined :
    window.lensElectron as (NonNullable<Window["lensElectron"]> & ReviewSnapshotBridge) | undefined;
  if (!bridge?.captureReviewSnapshot) throw new Error("Review snapshots require the Lens desktop app.");
  return bridge.captureReviewSnapshot(bounds);
}

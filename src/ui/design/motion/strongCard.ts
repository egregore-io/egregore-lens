import type { LensGraphicsStatus } from "@/types/electron";

/** Whether Lens draws on a card of its own and not on the graphics inside the processor. Not known counts as no. */
export function drawsOnStrongCard(status: LensGraphicsStatus | null | undefined): boolean {
  // `cards` holds only what can be chosen: a computer with one card has none there.
  return !!status && !status.softwareRendering && status.activeCardIntegrated === false;
}

/** Says it once it is known, and again when it changes. */
export function watchStrongCard(tell: (strong: boolean) => void): () => void {
  const api = window.lensElectron;
  if (!api?.graphicsGetStatus) return () => {};
  let over = false;
  const ask = () => {
    void api.graphicsGetStatus?.().then((status) => { if (!over) tell(drawsOnStrongCard(status)); }).catch(() => {});
  };
  ask();
  const stop = api.onGraphicsStatus?.(ask);
  return () => {
    over = true;
    stop?.();
  };
}

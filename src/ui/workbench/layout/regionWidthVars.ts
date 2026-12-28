const writtenHeaders = new WeakMap<HTMLElement, { rail: string; side: string }>();
const writtenSides = new WeakMap<HTMLElement, string>();
const lastByScope = new WeakMap<object, { rail: string; side: string }>();

function scopeFor(el: Element): object {
  return el.closest(".lens-app-shell") ?? el.ownerDocument;
}

function writeToHeader(header: HTMLElement, rail: string, side: string): void {
  const prev = writtenHeaders.get(header);
  if (!prev || prev.rail !== rail) {
    header.style.setProperty("--rail-panel-width-px", rail);
  }
  if (!prev || prev.side !== side) {
    header.style.setProperty("--side-panel-width-px", side);
  }
  if (!prev || prev.rail !== rail || prev.side !== side) {
    writtenHeaders.set(header, { rail, side });
  }
}

function writeToSide(sideEl: HTMLElement, side: string): void {
  if (writtenSides.get(sideEl) !== side) {
    sideEl.style.setProperty("--side-panel-width-px", side);
    writtenSides.set(sideEl, side);
  }
}

export function publishRegionWidths(
  rail: string,
  side: string,
  anchorEl: HTMLElement | null,
  sideEl: HTMLElement | null,
): void {
  const scope = anchorEl ? scopeFor(anchorEl) : sideEl ? scopeFor(sideEl) : document;
  lastByScope.set(scope, { rail, side });
  const headers = document.querySelectorAll<HTMLElement>(".lens-app-header");
  for (const header of headers) {
    if (scopeFor(header) === scope || !header.closest(".lens-app-shell")) {
      writeToHeader(header, rail, side);
    }
  }
  if (sideEl) {
    writeToSide(sideEl, side);
  }
}

export function applyLastRegionWidthsToHeader(header: HTMLElement | null): void {
  if (!header) return;
  const last = lastByScope.get(scopeFor(header));
  if (!last) return;
  writeToHeader(header, last.rail, last.side);
}

export function applyLastSideWidthToElement(sideEl: HTMLElement | null): void {
  if (!sideEl) return;
  const last = lastByScope.get(scopeFor(sideEl));
  if (!last) return;
  writeToSide(sideEl, last.side);
}

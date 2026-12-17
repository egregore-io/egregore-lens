import type { SlideZoom } from "./types";

export type SlidesPendingTextDraft = {
  dataPath: string;
  slideIndex: number;
  text: string;
};

export type SlidesPendingNotesDraft = {
  slideIndex: number;
  notes: string;
};

export type SlidesViewState = {
  activeSlideIndex: number;
  zoom: SlideZoom;
  filmstripOpen: boolean;
  toolsPinned?: boolean;
  notesOpen: boolean;
  selectedDataPath: string | null;
  inlineTextDraft?: SlidesPendingTextDraft | null;
  notesDraft?: SlidesPendingNotesDraft | null;
};

const MAX_CACHE_ENTRIES = 32;
const viewStateCache = new Map<string, SlidesViewState>();

export function slidesViewCacheKey(filePath: string, grantId?: string | null): string {
  return `${filePath}\0${grantId && grantId.trim() ? grantId : "read"}`;
}

export function getCachedSlidesViewState(
  filePath: string,
  grantId?: string | null,
): SlidesViewState | null {
  const key = slidesViewCacheKey(filePath, grantId);
  const hit = viewStateCache.get(key);
  if (hit) {
    // Refresh LRU order.
    viewStateCache.delete(key);
    viewStateCache.set(key, hit);
    return { ...hit };
  }
  // When entering edit mode for the first time with a brand-new grant, inherit
  // the user's current read-mode viewport state for the same deck.
  if (grantId) {
    const readHit = viewStateCache.get(slidesViewCacheKey(filePath, null));
    if (readHit) {
      return { ...readHit };
    }
  }
  return null;
}

export function setCachedSlidesViewState(
  filePath: string,
  grantId: string | null | undefined,
  state: SlidesViewState,
): void {
  const key = slidesViewCacheKey(filePath, grantId);
  viewStateCache.delete(key);
  viewStateCache.set(key, { ...state });
  // Keep the read-mode viewport entry aligned so save-rotation (grant-1 -> grant-2)
  // or returning to Read mode stays on the same slide, zoom, filmstrip & notes drawer.
  if (grantId) {
    const readKey = slidesViewCacheKey(filePath, null);
    viewStateCache.delete(readKey);
    viewStateCache.set(readKey, {
      ...state,
      selectedDataPath: null,
      inlineTextDraft: null,
      notesDraft: null,
    });
  }
  while (viewStateCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = viewStateCache.keys().next().value;
    if (oldestKey === undefined) break;
    viewStateCache.delete(oldestKey);
  }
}

export function deleteCachedSlidesViewState(
  filePath: string,
  grantId?: string | null,
): void {
  viewStateCache.delete(slidesViewCacheKey(filePath, grantId));
}

export function clearSlidesViewStateCacheForTest(): void {
  viewStateCache.clear();
}

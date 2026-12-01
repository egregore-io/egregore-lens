export { useExplorerPortImpl } from "./explorerPortImpl";
export { useExplorerSurfaceState } from "./useExplorerSurfaceState";
export {
  useFileEditing,
  type FileEditBinding,
  type FileEditWriter,
  type FileSaveOutcome,
  type OpenFileEdit,
  type SavedFileEdit,
  type SaveFileEdit,
} from "./useFileEditing";
export {
  useFileVersionRecovery,
  versionCacheKey,
  type FileVersionPreview,
} from "./useFileVersionRecovery";
export {
  requestExplorerFileOpen,
  type ExplorerFileOpenRequest,
} from "./explorerOpenRequests";
export {
  PREVIEW_PLACEMENT_STORAGE_KEY,
  applyPreviewPlacementToLayout,
  buildLeftDockedLayout,
  clearRelocatedSnapshots,
  clearSurfaceRelocating,
  consumeRelocatedBinaryEditSnapshot,
  consumeRelocatedExplorerSnapshot,
  currentFilesPlacement,
  findFilesSurfaceId,
  getPreviewPlacement,
  isChatSurface,
  isFilesDockedLeft,
  isFilesDockedRight,
  isFilesFloating,
  isSurfaceRelocating,
  markSurfaceRelocating,
  peekRelocatedBinaryEditSnapshot,
  resetPreviewPlacementForTest,
  resolveActiveChatSide,
  resolvePreviewSide,
  saveRelocatedBinaryEditSnapshot,
  saveRelocatedExplorerSnapshot,
  setPreviewPlacement,
  subscribePreviewPlacement,
  usePreviewPlacement,
  usePreviewPlacementMode,
  type ChatSide,
  type FilesPlacement,
  type PreviewPlacementMode,
  type RelocatedBinaryEditSnapshot,
  type RelocatedExplorerSnapshot,
  type ResolvedPreviewSide,
} from "./previewPlacement";

// Page comments and owner (iteration 6, lane A4: C-056 to C-058). Mounted into
// the page renderer's comment slot at integration.
export {
  PageBlockCommentButton,
  PageCommentBlockFrame,
  PageCommentsLayer,
  PageCommentsProvider,
  PageOwnerChip,
  usePageCommentsContext,
  type PageCommentsLayerProps,
  type PageCommentsProviderProps,
  type PageOwnerChipProps,
} from "./PageComments";
export {
  PAGE_BLOCK_ID_ATTRIBUTE,
  PAGE_COMPONENT_BLOCK_KIND,
  pageBlockId,
  pageCommentBlocks,
  ownerIsPageAuthor,
  type PageCommentBlock,
  type PageCommentBlockKind,
} from "./pageCommentBlocks";
export type { PageCommentsController, PageCommentsOptions } from "./usePageComments";
export { pageCommentBlocksFromAnchors, registerPageComments } from "./mount";

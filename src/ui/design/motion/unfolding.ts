/** Something in the page is about to unfold or to fold again. Whoever scrolls that page hears of it
 * before it scrolls, so that what was pressed can stay under the pointer. */
export const UNFOLDING = "lens-unfolding";

export type Unfolding = CustomEvent<{ open: boolean }>;

export function tellUnfolding(place: HTMLElement, open: boolean): void {
  place.dispatchEvent(new CustomEvent(UNFOLDING, { bubbles: true, detail: { open } }));
}

import type { AppPageId } from "./viewRef";
import type { ViewRef } from "./viewRef";

/**
 * Maps an `AppPageId` to the canonical top-level `ViewRef` for that page.
 *
 * - `extensions` / `agents` → `{ kind:"app-page", page }`
 * - `profiles` / `scaffolds` → `{ kind:"marketplace", page, subView:{ kind:"catalog" } }`
 *
 * A fresh open always lands on the `catalog` sub-view; Task 9 handles
 * internal marketplace sub-view navigation (catalog → detail).
 */
export function appPageViewRef(page: AppPageId): ViewRef {
  return page === "profiles" || page === "scaffolds"
    ? { kind: "marketplace", page, subView: { kind: "catalog" } }
    : { kind: "app-page", page };
}

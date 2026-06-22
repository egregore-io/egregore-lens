import { viewRefEquals, type ViewRef } from "./viewRef";

/**
 * Asserts that the navigation history head matches the live derived main view.
 *
 * Returns silently when:
 *   - `derived` is null (transient: no navigable main — not a violation)
 *   - `head` equals `derived` (the happy path)
 *
 * Throws when `head` and `derived` are both non-null but differ.  This means
 * a main-view change occurred without going through `navigation.to` or
 * `navigation.reconcile` (spec §5.6.3).
 *
 * Wired dev/test-only in NavigationProvider.  In DEV mode a mismatch is logged
 * via console.error (surfaces via RegionErrorBoundary-adjacent logging, no
 * hard crash).  In TEST mode the throw propagates so the test can assert it.
 */
export function assertNavHeadMatchesView(
  head: ViewRef | undefined,
  derived: ViewRef | null,
): void {
  if (derived === null) return; // no navigable main (transient) — not a violation
  if (head !== undefined && viewRefEquals(head, derived)) return;
  throw new Error(
    `assertNavHeadMatchesView: history head ${JSON.stringify(head)} does not match the live main view ` +
      `${JSON.stringify(derived)} — a main change bypassed navigation.to/reconcile (spec §5.6.3).`,
  );
}

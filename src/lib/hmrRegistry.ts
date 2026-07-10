/**
 * Vite HMR re-runs registration side effects (plugin activation, manifest setup) while
 * singleton registries survive the module swap — so a duplicate-id guard that hard-throws
 * kills the re-activating plugin until a manual reload (bit lens.nexus 2026-07-10: "Chat
 * pane binding resolver is already registered" took down every nexus surface after a dev
 * edit). Under HMR the correct semantic is REPLACE, loudly.
 *
 * `import.meta.hot` exists only in dev-server-served modules: production builds and
 * vitest keep the hard error, which is what catches REAL double-registrations (two
 * plugins claiming one id).
 */
let hmrActive = Boolean(import.meta.hot);

export function hmrCanReplaceRegistrations(): boolean {
  return hmrActive;
}

/** Warn-and-replace bookkeeping for a registry hitting a duplicate id under HMR. */
export function warnHmrReplacement(registry: string, id: string): void {
  console.warn(
    `[${registry}] "${id}" re-registered under HMR; replacing the previous registration.`,
  );
}

export function setHmrReplaceableForTest(value: boolean): void {
  hmrActive = value;
}

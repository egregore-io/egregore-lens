// Compile-time build flavor (vite.config.ts `define`): true in the dev server
// and the prealpha build, false in release builds.
declare const __LENS_EDITOR_PREVIEW__: boolean;
declare const __LENS_EGREGORE_CHAT__: boolean;
// True in the dev server and in tests; false in a build unless the
// environment variable LENS_PANE_SPLITTING is "1".
declare const __LENS_PANE_SPLITTING__: boolean;

// Standard Lens releases use Nexus conversations. Keep the native chat UI
// available for development without changing session/runtime initialization.
export const egregoreChatEnabled = __LENS_EGREGORE_CHAT__;

// Whether a pane can be split. Off in builds: everything opens as a tab, and
// only the terminals keep a pane of their own at the bottom of the work area.
export const paneSplittingEnabled = __LENS_PANE_SPLITTING__;

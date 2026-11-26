## 3. The 3 Decisions That Are Yours

1. **Ratify `kernel:editor-plane` as the single plugin door to the editor?**
   Plugins must declare `kernel:editor-plane` to use `ctx.editorPlane`, and a build check blocks plugins from importing CodeMirror directly.
   **Recommendation: Yes.** Keeps one fast, consistent editor across Lens and RealmForge with no duplicate CodeMirror bundles.

2. **Open files with mixed line endings (LF + CRLF) as read-only with a clear banner, rather than silently rewriting them to LF?**
   Pure LF, CRLF, and CR files remain editable and preserve their exact line endings; only mixed-ending files open read-only with an explanation.
   **Recommendation: Yes.** Matches Lens's exact-bytes safety rule (C29/C30) so opening a file never silently corrupts a repo's line endings.

3. **Keep Vim and Live Markdown Preview behind the opt-in Experimental preview switch, while Right-click Menu and Find & Replace stay always-on?**
   Menu (your 11-23 call) and Find & Replace (Source & Edit views) are already on by default; Vim and Live Preview stay opt-in until they pass parity checks.
   **Recommendation: Yes.** Ships the solid everyday tools to everyone now while keeping unfinished modes safely gated.

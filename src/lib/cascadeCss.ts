// Shared injector for runtime CSS that participates in the theming spine
// (layer-order.css): theme CSS → lens-theme, appearance deltas →
// lens-appearance, user snippets → lens-user. Wrapping in the layer keeps
// precedence a property of the cascade order alone — no !important, no
// inline styles, no specificity games. Inline theme-token writes are BANNED
// (theme-unification-plan.md): they beat every layer and silently make
// tokens un-themable.

export function injectCascadeLayerCss(
  styleId: string,
  layer: "lens-theme" | "lens-appearance" | "lens-user",
  css: string | null,
): void {
  if (typeof document === "undefined") return;
  let node = document.getElementById(styleId) as HTMLStyleElement | null;
  if (!css) {
    node?.remove();
    return;
  }
  if (!node) {
    node = document.createElement("style");
    node.id = styleId;
    document.head.appendChild(node);
  }
  node.textContent = `@layer ${layer} {\n${css}\n}`;
}

import type { HTMLAttributes } from "react";
import "./pluginLogo.css";

export type PluginLogoAssets = Readonly<Record<string, string>>;

export function bundledPluginLogoAssets(): PluginLogoAssets {
  return import.meta.glob("../../plugins/**/*.svg", {
    eager: true,
    query: "?url",
    import: "default",
  }) as Record<string, string>;
}

function PluginGlyph({ className, ...rest }: HTMLAttributes<HTMLSpanElement>) {
  return <span aria-hidden="true" className={className} {...rest}>⬡</span>;
}

export function resolvePluginLogo(
  pluginId: string,
  logo: string | undefined,
  assets: PluginLogoAssets,
) {
  if (logo === undefined) return PluginGlyph;
  const key = `../../plugins/${pluginId}/${logo}`;
  const url = Object.hasOwn(assets, key) ? assets[key] : undefined;
  if (!url) {
    throw new Error(
      `[plugin-gate] ${pluginId}: lens-plugin.json#logo asset not found. Add "${logo}" inside the plugin folder or remove logo.`,
    );
  }
  const maskImage = `url(${JSON.stringify(url)})`;
  return function PluginLogo({ className, style, ...rest }: HTMLAttributes<HTMLSpanElement>) {
    return (
      <span
        aria-hidden="true"
        className={["lens-plugin-logo", className].filter(Boolean).join(" ")}
        style={{ ...style, maskImage, WebkitMaskImage: maskImage }}
        {...rest}
      />
    );
  };
}

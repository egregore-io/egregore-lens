# Plugin logo

The optional top-level manifest field `logo` declares a plugin-local monochrome
SVG mark, for example `"logo": "assets/logo.svg"`. It is presentation data, not
an executable frontend entry. The same mark is used for extension listings,
sidebar entries, tabs and plugin pane-picker contributions before activation.

- Core never chooses branding by plugin identity. Plugins own their assets.
- Paths are relative to the plugin folder, at most 256 characters, with safe
  filename segments and a lowercase `.svg` extension. Absolute paths, traversal,
  URLs, backslashes, whitespace, percent escapes, queries and fragments fail
  manifest validation in both languages.
- Bundled registration resolves the exact asset from the plugin's own build-time
  asset map. A declared missing asset fails that plugin alone, with a gate error.
- An omitted logo retains the generic hexagon placeholder. Native picker icons
  remain unchanged. Legacy plugin picker icon names apply only without a logo.
- Rendering uses an external SVG alpha mask, not injected SVG markup. The mark
  inherits `currentColor`, keeps existing icon sizing and forwards chrome props
  such as `className` and `data-swap`. It is decorative beside existing labels.
- This is a bundled-asset contract; it does not add remote URLs, filesystem reads
  from the renderer, animation or runtime marketplace asset fetching.

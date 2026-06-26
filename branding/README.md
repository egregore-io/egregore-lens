# Lens — Branding

Curated copies of the brand assets, fonts, and design/product docs. **These are
copies** — the live sources stay where the app and tooling reference them
(`public/`, project-root `DESIGN.md`/`PRODUCT.md`, `src/…`). Treat this folder as
the brand kit; treat the in-code sources as the source of truth.

## Contents
- `logo/` — the Egregore sigil family
  - `black-sigil.svg` — transparent black sigil (used in-app as a CSS **mask**,
    tinted to the theme text color; see `src/ui/features/chat/chat-shell.css`)
  - `white-sigil.svg` — transparent white sigil
  - `black-sigil-on-white.svg` / `.png` — black sigil on a white background (new)
  - `black-sigil.png` — raster black sigil
  - `favicon.svg` — app favicon
  - `newchat-logo.png` — reference screenshot of the logo in context
- `fonts/inter/` — Inter (Regular/Medium/SemiBold/Bold) + `LICENSE.txt`
- `DESIGN.md` — "Obsidian Void" design system (copy of root `/DESIGN.md`)
- `PRODUCT.md` — product positioning + brand personality (copy of root `/PRODUCT.md`)

## In-code brand sources (the real truth)
- **Name:** `src/lib/branding.ts` → `PRODUCT_NAME = "Lens"` (Egregore = runtime, Lens = product)
- **Color tokens:** `src/ui/design/foundations/tokens.css` (`--lens-*`)
- **Type:** `src/app/styles/fonts.css` (`@font-face` Inter) + `src/ui/design/foundations/typography.css` (`--lens-font-ui`, sizes)
- **Dynamic appearance:** `src/lib/appearance.ts` (injects/derives tokens at runtime; feature CSS uses `oklch()` / `color-mix()`)
- **Sigil usage:** `src/ui/features/chat/chat-shell.css` (mask), `src/ui/features/app-pages/marketplace/CatalogWidgets.tsx`

---

## Cross-check: did the live app deviate from the docs?

**Verdict:** the *core palette, font, and logo are faithful.* The drift is mostly
the **docs being stale relative to the app** — plus the documented theming token
*names* don't match the real ones, which matters because DESIGN.md §7 sells the
token API as the user-theming contract.

### Faithful (doc = app) ✅
- Canvas blacks: `--lens-bg-primary #000000`, `-secondary #0a0a0a`, `-tertiary #121212`,
  `-hover #1c1c1c`, `surface-raised #161616`, `surface-inset #040404`.
- Text: primary `#ffffff`, secondary `#eaeaea`, muted `#8f8f8f`.
- Accent token + hover: `--lens-accent #2563eb` / `--lens-accent-hover #3b82f6`.
- Border-strong `#2c2c2c`; chat width `56rem`; base UI size `15px`; **Inter** UI font.

### Deviations (doc ≠ app) ⚠️
1. **Accent identity contradicts itself.** DESIGN.md §2 calls the accent
   "**Clinical Emerald** `#10b981`", but the app (and §6's own token API) use
   **blue `#2563eb`**. The §2 emerald prose is stale; the live accent is blue.
2. **Theming token NAMES drifted (highest impact).** §6 documents
   `--lens-text-normal` and `--lens-text-accent`. The app has **`--lens-text-primary`**
   (no `--lens-text-normal`) and **`--lens-accent`** (no `--lens-text-accent`). A
   theme author following DESIGN.md targets variables that don't exist.
3. **`--lens-border-subtle` value drift.** Doc: `#1c1c1c` (solid). App:
   `rgba(255,255,255,0.04)` (translucent). The solid `#1c1c1c` is actually the
   app's `--lens-bg-hover`.
4. **Undocumented dynamic appearance layer.** DESIGN.md presents a static-hex
   theme; the app layers a runtime **OKLCH-derived** appearance system
   (`src/lib/appearance.ts`, `oklch()`/`color-mix()` in feature CSS). Not mentioned.
5. **Font-size override.** Base `--lens-font-ui-size` is `15px` (doc + tokens), but
   `src/app/styles/shell-base.css` bumps it to **`17px`** in the shell context.
6. **Doc under-documents the real token surface.** The app also ships status colors
   (`--lens-good/danger/warning`), 8 project colors (`--lens-project-*`), syntax
   colors, scrollbar tokens, and a z-index ladder — none in DESIGN.md.
7. **Chat font: undocumented + unbundled (live-verified).** DESIGN.md §3 lists only
   `Inter` (UI) + the mono stack. But the chat targets `--lens-font-chat` =
   `"Google Sans Flex", "Google Sans Text", "Google Sans", Inter, …` (`appearance.ts:242`),
   and **only Inter is bundled** (`public/fonts/inter/`; Google Sans Flex is absent
   from the app's loaded webfonts). On a clean machine the chat falls back to **Inter**
   while the design intent is Google Sans Flex. Bundle it, or drop it from the stack.
   (UI chrome is genuinely Inter — live-confirmed.)

### Recommended doc fixes (when picked up)
- §2: replace "Clinical Emerald" accent with blue `#2563eb` (or decide emerald is the
  intent and change the token — pick one).
- §6: rename `--lens-text-normal` → `--lens-text-primary`, drop/rename
  `--lens-text-accent`, fix `--lens-border-subtle`'s value, and document the
  appearance/OKLCH layer + the status/project/syntax token families.
- Note the `17px` shell font-size override or fold it into the documented scale.

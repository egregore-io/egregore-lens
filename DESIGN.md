# Design System: Obsidian Void & Custom CSS Theming

## 1. Visual Theme & Atmosphere

The **Obsidian Void** visual identity represents a premium, high-tech, publication-grade dark workspace. It rejects the muddy, warm campfire-brown tones of the past in favor of a cold, high-contrast, clinical dark mode. 

The screen feels desaturated, razor-sharp, and highly technical. The canvas is absolute pitch-black (`#000000`), forcing the layout grids to stand out clearly. Text is presented in crisp, pure white (`#ffffff`) for primary headlines, paired with desaturated, high-readability grays (`#8f8f8f` to `#a3a3a3`) for reading copy. Bold and semi-bold weights (600, 700) are utilized deliberately on labels, table headers, and status widgets to establish clean typography-driven boundaries without relying on heavy decorative lines.

Instead of heavy artificial drop shadows, depth is achieved using ghostly thin border lines (`#262626` or semi-transparent `rgba(255, 255, 255, 0.06)`) and flat, restrained panel fills. Accent highlights are desaturated and desaturated (e.g. muted slate-blue, desaturated amber `#f59e0b` for code block keywords) to keep visual noise minimal. Premium interactions (such as the main Call-to-Action buttons or active sidebar sessions) utilize tight border highlights or single, high-polish, semi-transparent overlays (`rgba(255, 255, 255, 0.04)`).

**Key Characteristics:**
- **Absolute Dark Canvas**: A pure black background (`#000000` / `#050505`) that anchors the operating workbench.
- **High-Contrast Typography**: Crisp white primary text (`#ffffff`) with desaturated gray copy, using structured typographic weights (up to bold) for readability.
- **Ghostly Outlines**: Thin borders (`rgba(255, 255, 255, 0.06)`) and panel-separators replace shadows.
- **Restrained Highlights**: Monochromatic accents, desaturated earth-swatches, and glassy highlights.
- **Glassy Overlays**: Semi-transparent user bubbles (`rgba(255, 255, 255, 0.05)`) and cards that lay flush with the canvas.
- **Obsidian-Style Custom CSS**: Fully customizable look and feel using dynamic stylesheet loading.

---

## 2. Color Palette & Roles

### Core Canvas Colors
- **Absolute Void** (`#000000`): The page background — pure black base.
- **Header Black** (`#050505`): The solid global header bar panel.
- **Slate Panel** (`#0c0c0c` / `#0a0a0a`): The deep charcoal gray background used for sidebar rails, resizable panels, and auxiliary cards.
- **Overlay Floating** (`#111111`): Background for context menus, dropdowns, and modal dialog sheets.

### Text & Readable Colors
- **High-Contrast Text** (`#ffffff`): Titles, primary labels, and high-emphasis indicators.
- **Readable Gray** (`#eaeaea`): Standard body paragraphs, chat items, and input text.
- **Desaturated Muted** (`#8f8f8f` / `#a3a3a3`): Secondary descriptions, timestamps, and secondary table data.
- **Clinical Emerald** (`#10b981` / `#34d399`): desaturated accents for code block keyword markers and positive notifications.

### Interactive Borders & Fills
- **Slate Divider** (`#262626`): Standard grid borders and card boundaries.
- **Invisible Border** (`rgba(255, 255, 255, 0.06)`): Microscopic borders for active highlights and glassy panels.
- **Active Overlay** (`rgba(255, 255, 255, 0.04)`): The background fill for active list items, sidebar items, and button hovers.
- **Focus Halo** (`rgba(255, 255, 255, 0.16)`): Muted white-halo focus ring instead of saturated colors.

---

## 3. Typography Rules

### Font Family
- **Interface & UI**: `Inter`, system sans-serif. Clean, crisp, geometric.
- **Monospace & Code**: `SFMono-Medium`, `JetBrains Mono`, `Consolas`, system monospace. Extremely tight letter-spacing for high technical density.

### Typographical Weights
- **Normal (400)**: General body copy, chat transcript reads.
- **Medium (500)**: Interface buttons, input fields, labels.
- **Semi-Bold (600)**: Component headers, active item text, table attributes.
- **Bold (700)**: Section headings, page titles, critical actions.

### Hierarchy & Scale

| Role | Size | Weight | Line Height | Letter Spacing | Use Cases |
|------|------|--------|-------------|----------------|-----------|
| Page Title | 22px | 600 | 1.25 | -0.01em | Settings main title, Workspace titles |
| Surface Header | 18px | 600 | 1.30 | -0.01em | Active chat title, Panel headers |
| Component Header | 15px | 600 | 1.35 | 0 | Card headings, Group labels |
| Body / Chat normal | 15px | 400 | 1.50 | 0 | Chat transcript, file text reading |
| Nav / UI text | 13px | 500 | 1.35 | 0 | Sidebars, buttons, active menu states |
| Tiny Details | 11px | 500 | 1.20 | 0.02em | Micro-labels, timestamps, metadata |
| Code block font | 13px | 400 | 1.45 | 0 | Embedded code fragments and files |

---

## 4. Component Stylings

### Resizing Handles & Dividers
- **Inactive Divider**: Standard `#262626` line (width `1px` or virtual `1.5px` hitzone).
- **Hover/Active Glow**: The dividing line transitions to `rgba(255, 255, 255, 0.2)` or `bg-white/20` over a `200ms` window when hovered or dragged.

### Workspace Sidebar Rows (ProjectsRail)
- **Inactive Row**: Desaturated gray text (`#8f8f8f`), transparent backdrop.
- **Hover Row**: Light gray text (`#ffffff`), subtle background fill (`rgba(255, 255, 255, 0.02)`).
- **Active Highlight**: Pure white text (`#ffffff`), structured container outline (`border border-white/5 bg-white/[0.04]`), sharp `6px` radius.

### Chat Transcript & Composer
- **User Bubble**: Placed flush on the canvas using desaturated translucent panels:
  - Background: `rgba(255, 255, 255, 0.05)`
  - Border: `1px solid rgba(255, 255, 255, 0.06)`
  - Border Radius: `12px`
- **Composer Box**: Flat deep base (`#050505`), thin desaturated border (`border-white/10`), monochromatic desaturated action CTAs.

### Pretext & File Viewer Tables
- Beautiful, high-density structured tables:
  - Table Border: `1px solid rgba(255, 255, 255, 0.08)` with collapse modeling.
  - Header (`th`): Flat deep background (`#121212`), high-contrast white text, semibold weight (`650` / `700`), structured padding (`8px 14px`).
  - Row Cell (`td`): Thin bottom lines (`rgba(255, 255, 255, 0.04)`), desaturated secondary gray text (`#a3a3a3`).

---

## 5. Layout & Border Radii

### Border Radius Scale
- **0px (Flat)**: Splitting panels, resizing dividers, layout edge bounds.
- **4px**: Small tags, code blocks, color selectors.
- **6px**: Standard interactive list items (sidebar rows, menu actions, settings tabs).
- **8px**: Button elements, select dropdown forms, input components.
- **12px**: Chat bubbles, popup panels, system card containers.
- **16px**: Interactive dialog panels, onboarding helper cards.
- **50px (Pill)**: Main CTA buttons, round switches.

### Spacing Guidelines
- **Base Grid Scale**: Multiples of `4px` (`4px`, `8px`, `12px`, `16px`, `24px`, `32px`).
- **Sidebar Padding**: `10px` internal margins.
- **Chat Container Max-Width**: Centered reading column limited to `--lens-chat-max-width` (default `56rem` or `900px`).

---

## 6. Obsidian-Style Custom CSS & Theming Architecture

To achieve true, absolute customizability modeled after **Obsidian**, `egregore-lens` implements a dynamic theme loading substrate. Users can completely redefine the workspace aesthetics simply by writing custom stylesheets.

### 1. File Structure & Local Storage
All themes and micro-snippets are stored in the user's local operating system directory under `$LENS_DATA_HOME` (`~/.local/share/egregore-lens`):
```text
$LENS_DATA_HOME/
├── themes/
│   └── [theme-id]/
│       ├── manifest.json       # Metadata: Theme name, Author, Description, Version
│       └── theme.css           # Core stylesheet re-declaring properties and custom styles
└── snippets/
    ├── [snippet-name].css      # Micro-stylesheets loaded on top of the active theme
    └── enabled-snippets.json   # Local list tracking which snippets are enabled
```

### 2. Dynamic Injection Mechanics
The React application loads custom styles imperatively. In the document `<head>`, Lens registers two dedicated, empty `<style>` elements:
```html
<head>
  <!-- Standard global style sheets -->
  <link rel="stylesheet" href="/assets/index.css">
  
  <!-- Dynmically loaded overrides -->
  <style id="lens-theme-override"></style>
  <style id="lens-snippets-override"></style>
</head>
```
*   **Active Theme Loading**: When an external theme is selected, the application calls the Python/Tauri IPC bridge `load_theme_css(theme_id)` and writes the string directly to `#lens-theme-override` text contents.
*   **Active Snippet Loading**: When a snippet is toggled, all active snippet stylesheets in the directory are compiled together and injected directly to `#lens-snippets-override`.

### 3. The CSS Variable API (Standard Custom Contract)
Theme developers override the core interface values by declaring variables under the `:root` pseudo-class inside their custom `theme.css`. The application guarantees support for these core tokens:

```css
:root {
  /* Canvas backgrounds */
  --lens-bg-primary: #000000;         /* Primary window pane canvas */
  --lens-bg-secondary: #0a0a0a;       /* Side panel rails, navigation rails */
  --lens-bg-tertiary: #121212;        /* Cards, inner containers, settings frames */
  --lens-bg-hover: #1c1c1c;           /* Item hover indicators */
  --lens-surface-raised: #161616;     /* Raised elements like buttons, select headers */
  --lens-surface-inset: #040404;      /* Embedded regions like input boxes */

  /* Text elements */
  --lens-text-normal: #ffffff;        /* Default high-contrast text color */
  --lens-text-muted: #8f8f8f;         /* Muted descriptions, secondary labels */
  --lens-text-accent: #3b82f6;        /* Highlight text, active hyperlinks */

  /* Borders & Dividers */
  --lens-border-subtle: #1c1c1c;      /* Fine clinical guidelines */
  --lens-border-strong: #2c2c2c;      /* Strong boundaries, active grids */

  /* Core Accent Elements */
  --lens-accent: #2563eb;             /* Call to actions, active highlights, switch colors */
  --lens-accent-hover: #3b82f6;       /* Accent hover states */
  --lens-shadow-elevated: 0 16px 48px rgba(0, 0, 0, 0.85); /* Premium floating overlay shadow */

  /* Scale Configuration */
  --lens-radius: 0.5rem;              /* Primary corner rounding token */
  --lens-font-ui-size: 15px;          /* Base UI text scale size */
  --lens-chat-max-width: 56rem;       /* Max text display reading width in chats */
}
```

---

## 7. Do's and Don'ts

### Do
*   **Always use CSS variables**: Declare styling properties strictly using semantic CSS properties (`var(--lens-...)`). This ensures user stylesheets can hook into and modify any component's color or font family instantly.
*   **Keep borders hairline thin**: Use `1px` borders with low opacity grays. Heavy outlines clash with the technical Obsidian Void visual system.
*   **Keep the canvas pitch-black**: Backgrounds should stay dark charcoal or pure black to maximize visual contrast with text.
*   **Support desaturated earth tones**: For priority states or badges, prefer desaturated variations (slate, desaturated amber, desaturated terracotta) rather than intense primary reds or blues.

### Don't
*   **No hardcoded hex values in inline components**: Writing `className="bg-[#2f80ed]"` or `style={{ background: "#222" }}` is strictly prohibited. It breaks user custom themes entirely since custom CSS sheets cannot override hardcoded values safely.
*   **No heavy glow elements or bulky shadows**: These add visual noise. The clinical void should remain exceptionally crisp and flat.
*   **Do not break layout boundaries**: Ensure resizable layout panels maintain accurate drag states without leaving ghost borders.

---
date: 2026-05-31
status: draft
topic: Design system migration using Parallax base elements
---

# 02 - Design System Migration

## Goal

Copy Parallax's good base design discipline into Lens without copying
the parts that do not fit Lens chat and workbench behavior.

Lens should end with:

```text
design/foundations
design/primitives
design/patterns
```

## Copy From Parallax

Copy or adapt:

- colors,
- typography,
- space,
- radius,
- elevation,
- reset,
- simple primitive component shape,
- toolbar/row/section/status patterns.

Good Parallax source files:

```text
egregore-parallax/src/design/foundations/colors.css
egregore-parallax/src/design/foundations/typography.css
egregore-parallax/src/design/foundations/space.css
egregore-parallax/src/design/foundations/radius.css
egregore-parallax/src/design/foundations/elevation.css
egregore-parallax/src/design/foundations/reset.css
egregore-parallax/src/design/primitives/*
egregore-parallax/src/design/patterns/Toolbar.tsx
egregore-parallax/src/design/patterns/Row.tsx
egregore-parallax/src/design/patterns/SectionHeader.tsx
egregore-parallax/src/design/patterns/StatusBadge.tsx
```

## Do Not Copy As-Is

Do not copy:

- Parallax animation behavior,
- Parallax pill groups,
- Parallax public class names,
- route assumptions,
- app shell assumptions.

Use `lens-*` class names and `--lens-*` tokens. Do not expose
`parallax-*` as Lens API.

## CSS Sharding And Token Authority

CSS should stay sharded. The migration target is not one giant stylesheet.
The target is:

```text
src/design/foundations/*.css   global tokens and reset authority
src/design/primitives/*.css    feature-neutral primitive behavior
src/design/patterns/*.css      reusable workbench pattern behavior
src/workbench/chrome/*.css     workbench chrome-only layout behavior
src/features/*/*.css           feature-local composition
src/extensions/*/*.css         extension-local composition
```

The authority line is:

- foundations define raw values,
- primitives and patterns expose reusable UI vocabulary,
- shells, surfaces, features, and extensions consume `--lens-*` tokens,
- extension authors should depend on public design primitives/patterns and
  public contribution protocols, not private shell or surface classes.

Allowed hardcoded values:

- token definitions inside `src/design/foundations/`,
- non-theme geometry where a token would be dishonest, such as `0`, `1fr`,
  `100%`, grid counts, icon box sizes, or CodeMirror-internal measurements,
- runtime geometry passed by React for measured layout, virtual rows, window
  bounds, drag positions, and resize handles.

Disallowed outside foundations:

- raw hex/rgb/hsl/oklch colors,
- feature-local accent palettes,
- inline theme colors,
- copy-source public names such as `parallax-*`,
- extension CSS that reaches into private workbench internals.

This lets Lens keep CSS close to the thing it styles while still having one
maintainable authority for color, spacing, radius, typography, elevation,
motion, and future theme surfaces.

## Foundation Migration

Create:

```text
src/design/foundations/
  tokens.css
  typography.css
  space.css
  radius.css
  elevation.css
  motion.css
  index.css
```

Token strategy:

```css
:root {
  --lens-bg-primary: #000000;
  --lens-bg-secondary: #0a0a0a;
  --lens-bg-tertiary: #121212;
  --lens-surface-raised: #161616;
  --lens-text-primary: #ffffff;
  --lens-text-secondary: #eaeaea;
  --lens-text-muted: #8f8f8f;
  --lens-border-subtle: rgba(255, 255, 255, 0.04);
  --lens-border-default: rgba(255, 255, 255, 0.08);
  --lens-border-strong: #2c2c2c;
  --lens-accent: #2563eb;
}
```

Compatibility aliases remain:

```css
:root {
  --background: var(--lens-bg-primary);
  --foreground: var(--lens-text-primary);
  --card: var(--lens-bg-secondary);
  --muted-foreground: var(--lens-text-muted);
  --border: var(--lens-border-subtle);
}
```

## Primitive Migration

Create:

```text
src/design/primitives/
  Button.tsx
  IconButton.tsx
  Surface.tsx
  Stack.tsx
  Cluster.tsx
  Grid.tsx
  Divider.tsx
  Text.tsx
  Input.tsx
  ScrollArea.tsx
  Popover.tsx
  DropdownMenu.tsx
  index.ts
```

Rules:

- primitives are feature-neutral,
- primitives own their behavior directly and do not wrap shadcn
  compatibility files,
- primitives do not know about chat, sessions, extensions, or windows,
- primitives define stable props before extensions depend on them.

## Pattern Migration

Create:

```text
src/design/patterns/
  Toolbar.tsx
  Row.tsx
  SectionHeader.tsx
  StatusBadge.tsx
  KeyboardHint.tsx
  ResizeHandle.tsx
  TabStrip.tsx
  EmptyState.tsx
  WindowFrame.tsx
  ModalFrame.tsx
  Toast.tsx
  PopoverFrame.tsx
  Chip.tsx
  Pill.tsx
  PillGroup.tsx
  index.ts
```

Lens-specific requirements:

- `Pill` must support model, permission, scaffold, extension, and tool
  use cases.
- `Chip` must support compact tool/thought/status display.
- `WindowFrame` must support docked and floating panes.
- `PopoverFrame` must be stable enough for extension use.
- `Toast` must go through `stores/ui`, not feature-local state.

## Motion Rules

Lens motion should be restrained.

Allowed:

- opacity fade,
- transform fade for popovers/modals,
- short color/border transitions,
- height animation only for non-virtualized local content.

Avoid:

- bounce effects,
- springy chat row expansion,
- animations that alter virtual row measurements during streaming,
- animating hidden tool content that is not in the DOM.

## Validation

- `npm run build` passes.
- Visual changes are intentionally reviewed.
- Legacy Tailwind-style semantic aliases still work only as temporary CSS
  aliases; shadcn compatibility wrappers are not a supported target.
- `src/ui/components/ui` stays deleted now that design primitives own
  replacement behavior.
- Extension docs point authors at `src/design/*`, not private UI files.

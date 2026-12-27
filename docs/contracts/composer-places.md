# Places in the message composer

Under Obsidian Deco the composer is a frame: a bar on top, one line to write on, and a line
under the box. The frame knows no item. Whatever stands around the box is registered by the
part of Lens that owns it, as a chip of its extension host:

    host.chips.register({ id, label, place, order, Render })

| Place | Where | A chip draws |
| --- | --- | --- |
| `bar-left`, `bar-right` | the bar on top | a word or a number; with `useComposerDrawer` it opens its content under the bar |
| `under-left`, `under-right` | under the box | a word that can be pressed |
| `plus`, `model-menu` | the two menus | a menu row |

Rules:

- `order` places a chip, smallest first. Chips without one come last, sorted by extension and
  chip id. The order in which extensions load never matters.
- A chip with nothing to say renders `null`. A place without content takes no room; without
  anything in the bar there is no bar.
- A chip that throws takes only itself away. The text and Send stay.
- A chip reads its chat with `useChatContract`, the box with `useComposerControls` and what
  happens now with `useComposerActivity`.
- Under every other theme and on the phone nothing registered here is drawn.
- What a program does not report is not shown. An agent's running command appears while its chat
  reports a step as running; changed files appear only where Lens itself knows them.

The chat's own chips are in `src/ui/features/chat/composer/composerItems.tsx`. Tests:
`composerFrame.test.tsx`.

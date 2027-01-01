# Dialog windows

`ModalDialog` (also exported as `DialogFrame`) is the one frame of every window that opens over
something and asks, shows or lets one choose. It draws the ground, the edge, what lies behind, the
head with its close key, the keys at the end and the place on a phone; it keeps the focus inside,
gives it back afterwards and lets Escape close the topmost window only.

Its look is a handful of values, `--lens-dialog-*` in `tokenRegistry.ts`, which a theme sets. A
window never brings a ground, an edge, a corner or a backdrop of its own: `oneFrame.test.ts` fails
when one does. What a window may choose:

- `title`, `note` (what it says, under the title), `tools` (keys beside the close key)
- `footer`: the keys. One may be `primary`, which is bright. What takes something away is
  `destructive`, which is red. `data-side="start"` puts a key on the other side.
- `placement`: `center`, `top` where the content changes its height, `side` for a panel at the edge
- `kind="shows"` for a window that shows something to read or look at and asks nothing. A theme can
  give those another ground, `--lens-dialog-shows-ground`; without it the window asks
- `size="large"` for something to read, or `--dialog-width` in the CSS of `panelClassName`
- `layout="own"` when the content brings its head, its margins and its scrolling

Lines to choose from are `lens-dialog-rows` with `lens-dialog-row`; the chosen one has
`aria-checked`, `aria-pressed` or `data-chosen`, and a tick.

`ConfirmDialog` and `PromptDialog` are the two ready-made windows for a question and for one value.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { expect, it } from "vitest";

const root = process.cwd();
const FRAME = "src/ui/design/patterns/frames/dialogFrame.css";

function files(folder: string, ending: RegExp): string[] {
  return readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .map((name) => relative(root, join(root, folder, name)).split(sep).join("/"))
    .filter((name) => ending.test(name) && !/node_modules|\/dist\/|\.test\.|__tests__/.test(name));
}
const read = (path: string) => readFileSync(join(root, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every rule with its own declarations; nested rules stand for themselves. */
function rules(css: string): { selector: string; body: string }[] {
  const found: { selector: string; body: string }[] = [], open: { selector: string; body: string }[] = [];
  let text = "";
  for (const sign of css) {
    if (sign === "{") {
      const cut = text.lastIndexOf(";") + 1, top = open[open.length - 1];
      if (top) top.body += text.slice(0, cut);
      open.push({ selector: text.slice(cut).replace(/\s+/g, " ").trim(), body: "" });
      text = "";
    } else if (sign === "}") {
      const rule = open.pop();
      if (rule) found.push({ ...rule, body: rule.body + text });
      text = "";
    } else text += sign;
  }
  return found;
}

/** What lies over the whole window, or its page, and is no dialog window. */
const NO_DIALOG: Record<string, string> = {
  ".lens-dialog-frame-overlay": "the frame itself",
  ".lens-ticket-popup-layer": "a whole ticket page; the frame's value lies behind it",
  "& .lens-phone-sheet-overlay": "the frame of a phone's sheets, with the same values",
  ".lens-assoc-modal-backdrop": "a picture, as large as it goes",
  ".pdf-history-backdrop": "a list inside the viewer of a file",
  ".nx-vendor-view": "the provider's own page",
  ".nx-md-sheet-backdrop": "a sheet inside the page of machines",
  ".nx-ns-sheet-backdrop": "a sheet inside the page of Nexus",
  ".nx-pm-sheet-backdrop": "a sheet inside the page of accounts",
  ".nx-inbox-scrim": "lies over one chat only",
  ".usage-sheet-overlay": "a sheet inside the page of a project",
  "& .lens-files-scrim": "behind the drawer of files on a phone",
  ".dr-scrim": "behind the lists of a mock-up run",
};

it("draws what lies behind a dialog in one place", () => {
  const strangers = [...files("src", /\.css$/), ...files("plugins", /\.css$/)].flatMap((path) => rules(read(path))
    .filter(({ selector, body }) => /::backdrop/.test(selector) ? path !== FRAME
      : /position:\s*(fixed|absolute)/.test(body) && /(^|[;\s])inset:\s*0(\s|;|$)/.test(body) && /background(-color)?:/.test(body)
        && /(overlay|backdrop|scrim|modal|dialog|shade|veil|vendor-view|popup-layer)[\w-]*$/.test(selector) && !(selector in NO_DIALOG))
    .map(({ selector }) => `${path}: ${selector}`));
  expect(strangers, "use ModalDialog or DialogFrame; its look comes from the dialog values of the theme").toEqual([]);
});

it("lets no window paint the shared frame over", () => {
  const painted = [...files("src", /\.css$/), ...files("plugins", /\.css$/)].filter((path) => path !== FRAME).flatMap((path) => rules(read(path))
    .filter(({ selector, body }) => /\.lens-dialog-frame(-overlay)?$/.test(selector.replace(/\[[^\]]*\]/g, "")) && /(background|border(-radius)?|box-shadow|backdrop-filter):/.test(body))
    .map(({ selector }) => `${path}: ${selector}`));
  expect(painted).toEqual([]);
});

/** Parts that say they are a modal dialog without the shared component. */
const OWN_MARKUP = [
  "plugins/lens.nexus/ui/components/VendorView.tsx",
  "src/ui/extensions/action-board/ActionBoardAssociations.tsx",
  "src/ui/extensions/action-board/ActionBoardTicketPopup.tsx",
  "src/ui/features/chat/attachments/ChatImageGallery.tsx",
  "src/ui/features/references/chips/referenceOverlay.tsx",
];

it("opens every window with the shared component, and never the browser's own", () => {
  const sources = [...files("src", /\.tsx$/), ...files("plugins", /\.tsx$/)].filter((path) => !path.startsWith("src/ui/design/") && !path.startsWith("plugins/lens.activity/"));
  const own = sources.filter((path) => /aria-modal="true"/.test(read(path)));
  expect(own.sort()).toEqual(OWN_MARKUP);
  expect(sources.filter((path) => /\bwindow\.(confirm|alert|prompt)\(/.test(read(path)))).toEqual([]);
  // The tabs of the phone reopen with the browser's Forward key, which needs the native element. The frame draws it.
  expect(sources.filter((path) => /<dialog\b/.test(read(path)))).toEqual(["src/ui/workbench/chrome/MobileHeader.tsx"]);
});

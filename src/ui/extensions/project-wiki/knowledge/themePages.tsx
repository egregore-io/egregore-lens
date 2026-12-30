import type { ComponentType, ReactNode } from "react";
import { CodeBlock, LiveExample } from "./LiveExample";
import { Table, TokenReference, TokenSamples } from "./TokenTables";
import { MEASURES, THEME_TOKENS } from "./tokenFacts";

export type GuidePage = Readonly<{
  id: string; name: string; lead: ReactNode;
  /** Without the list of its parts at the side. */ wide?: boolean;
  /** Fills the whole space, with nothing beside it. */ whole?: boolean;
  /** Stands around the article and can put something beside it. */ frame?: ComponentType<{ children: ReactNode; onPage(id: string): void }>;
  parts: readonly Readonly<{ id: string; title: string | null; body: ReactNode }>[];
}>;
/** Opens another page of the same chapter from within a text. */
export type OpenPage = (id: string) => void;

const Note = ({ children }: { children: ReactNode }) => <p className="kb-note">{children}</p>;
const mixed = (from: string, share: number, into = "text-primary") =>
  `color-mix(in srgb, var(--lens-${from}) ${share}%, ${into === "transparent" ? into : `var(--lens-${into})`})`;
const lines = (tokens: readonly (readonly [string, string])[]) => tokens.map(([name, value]) => `  --lens-${name}: ${value};`).join("\n");

const THREE = [["bg-primary", "#0b1a1f"], ["text-primary", "#eaf6f4"], ["accent", "#4fb0c6"]] as const; // lens-style-allow: a theme somebody may copy.
const THREE_PALE = [["bg-primary", "#f3f8f8"], ["text-primary", "#10262c"], ["accent", "#1b6f84"]] as const; // lens-style-allow: a theme somebody may copy.
const GROUNDS = ([["bg-secondary", 97], ["bg-tertiary", 94], ["bg-hover", 90], ["surface-inset", 98], ["surface-raised", 91], ["surface-selected", 83],
  ["surface-panel", 97], ["surface-panel-alt", 94], ["surface-control", 97], ["surface-control-hover", 90], ["surface-subtle", 97], ["surface-muted", 90],
  ["surface-hover-strong", 83]] as const).map(([name, share]) => [name, mixed("bg-primary", share)] as const);
const TEXTS_AND_LINES = [["text-secondary", mixed("text-primary", 90, "bg-primary")], ["text-muted", mixed("text-primary", 62, "bg-primary")],
  ["text-faint", mixed("text-primary", 45, "transparent")], ["bg-active", mixed("text-primary", 7, "transparent")],
  ["border-subtle", mixed("text-primary", 6, "transparent")], ["border-default", mixed("text-primary", 11, "transparent")],
  ["border-strong", mixed("text-primary", 20, "transparent")], ["border-focus", mixed("accent", 60, "transparent")],
  ["accent-hover", mixed("accent", 82)], ["accent-faint", mixed("accent", 14, "transparent")], ["text-on-accent", "var(--lens-bg-primary)"]] as const;
export const COMPLETE_THEME = `:root {
  /* yours */
${lines(THREE)}

  /* the grounds, mixed from them */
${lines(GROUNDS)}

  /* texts, lines and the accent */
${lines(TEXTS_AND_LINES)}
}

:root[data-theme="light"] {
${lines(THREE_PALE)}
}
`;

const SHAPE = `:root {
  --lens-radius-lg: 3px;
  --lens-radius-xl: 4px;
  --lens-radius-md: 2px;
  --lens-radius-row: 2px;
  --lens-radius-sm: 1px;
  --lens-radius-menu: 4px;
  --lens-border-default: rgb(255 255 255 / 0.22);
}
`;
const TYPE = `:root {
  --lens-font-ui: Georgia, serif;
  --lens-font-code: "Courier New", monospace;
  --lens-font-ui-size: 19px;
}
`;
const MOTION = `:root {
  --lens-duration-fast: 160ms;
  --lens-duration-standard: 420ms;
  --lens-easing-standard: cubic-bezier(0.3, 1.4, 0.5, 1);
}
`;
const MATTE = `:root {
  --lens-surface-raised: #1d2b30;
  --lens-shadow-popover: 0 20px 50px #000c;
}

:root[data-surface="matte"] {
  --lens-surface-raised: #16201f;
  --lens-shadow-popover: none;
}
`;
const PRESETS = `{
  "presets": [
    {
      "kind": "theme",
      "id": "harbour-card",
      "name": "Harbour",
      "desc": "Deep water, pale light.",
      "swatches": ["#0b1a1f", "#4fb0c6", "#eaf6f4"],
      "theme_id": "harbour"
    },
    {
      "kind": "appearance",
      "id": "warm-accent",
      "name": "Warm accent",
      "swatches": ["#000000", "#e8a15c"],
      "settings": { "accent": "#e8a15c" }
    }
  ]
}
`;
const OWN_FONT = `@font-face {
  font-family: "Harbour Sans";
  src: url("data:font/woff2;base64,…") format("woff2");
}

:root {
  --lens-font-ui: "Harbour Sans", system-ui, sans-serif;
}
`;

export const themePages = (open: OpenPage): readonly GuidePage[] => {
  const colours = <button type="button" className="kb-link" onClick={() => open("colours-and-light")}>Colours and light</button>;
  return [
    { id: "create-a-theme", name: "Create a theme",
      lead: "A theme changes how Lens looks: its colours, corners, type and motion. It is a folder with two text files. Lens reads them as they are, so there is nothing to build and nothing to install.",
      parts: [
        { id: "folder", title: "Make the folder", body: <>
          <p>Give your theme a folder of its own inside the themes folder of Lens. The quickest way there: open <b>Settings, Appearance</b>, press <b>More</b> and then <b>My folder</b>. The folder <code>themes</code> is inside.</p>
          <Table head={["System", "Themes folder"]} rows={[["Linux, macOS", <code>~/.config/egregore-lens/themes/</code>], ["Windows", <code>{"%USERPROFILE%\\.config\\egregore-lens\\themes\\"}</code>]]} />
          <CodeBlock name="What it looks like">{"themes/\n  harbour/\n    manifest.json\n    theme.css"}</CodeBlock>
          <p>A folder name starts with a letter or a digit. After that, letters, digits, spaces, dots, dashes and underscores work, up to 128 characters.</p>
        </> },
        { id: "manifest", title: "Declare it in the manifest", body: <>
          <p><code>manifest.json</code> says what the theme is called.</p>
          <CodeBlock name="manifest.json">{'{\n  "name": "Harbour",\n  "version": "1.0.0",\n  "author": "Your name"\n}\n'}</CodeBlock>
          <Table head={["Field", "What it does", "Without it"]} rows={[
            [<code>name</code>, "The name shown in Settings.", "The name of the folder"],
            [<code>version</code>, "Shown under the name.", "Nothing is shown"],
            [<code>author</code>, "Who made it. Lens reads it, but does not show it yet.", "Nothing"],
            [<code>minLensVersion</code>, "The oldest Lens it was made for. Lens reads it, but does not check it yet.", "Nothing"],
          ]} />
          <Note>The manifest can be missing or broken. The theme still works, and carries the name of its folder.</Note>
        </> },
        { id: "style-sheet", title: "Write the style sheet", body: <>
          <p><code>theme.css</code> gives values to <b>tokens</b>. A token is a name Lens uses instead of a colour or a size. Start with three: the ground, the text and the accent. Change them here and see what happens.</p>
          <LiveExample id="first" css={`:root {\n${lines(THREE)}\n}\n`} note="A small piece of Lens, wearing the file beside it." />
          <p>You will notice that the message, the menu and the box stay grey. Many steps of the ground have values of their own. {colours} shows how to take them along with a few lines.</p>
        </> },
        { id: "choose", title: "Choose it in Lens", body: <ol>
          <li>Go to <b>Settings, Appearance</b>, press <b>More</b> and then <b>Look again</b>.</li>
          <li>Choose yours under <b>Other themes and looks</b>.</li>
          <li>Changed a line? Press <b>Look again</b>, or run <b>Reload themes</b> from the command palette.</li>
        </ol> },
      ] },
    { id: "colours-and-light", name: "Colours and light", lead: "Colours go from the broad to the fine. You set a few, and mix the others from them.", parts: [
      { id: "three", title: "The three at the top", body: <>
        <TokenSamples names={THREE.map(([name]) => name)} counted />
        <p>The numbers show what follows by itself. Text carries much of Lens along, the ground only little: its steps, such as panels, menus and hovered rows, are set one by one.</p>
      </> },
      { id: "complete", title: "A complete colour theme", body: <>
        <p>This file sets every ground, text and line. It names only three colours. The other {GROUNDS.length + TEXTS_AND_LINES.length} are mixed from them, so light needs just the same three again.</p>
        <LiveExample id="complete" wide css={COMPLETE_THEME} note="On the left of each line stands the colour that comes of it. Switch to Light: the same lines give other colours." />
      </> },
      { id: "dark-and-light", title: "Dark and light", body: <>
        <Table head={["Selector", "When it holds"]} rows={[[<code>:root</code>, "Always. In light too, until you say otherwise."],
          [<code>:root[data-theme="light"]</code>, "Only in light."], [<code>:root[data-surface="matte"]</code>, "Only on the Matte surface."]]} />
        <Note>The most common mistake: a dark colour under <code>:root</code> and nothing for light. Then it is dark in light too. People choose dark or light themselves, so a theme should work in both.</Note>
      </> },
      { id: "states", title: "Colours that say something", body: <>
        <p>These four carry a meaning. You may change the shade, but keep green for good and red for failed.</p>
        <TokenSamples names={["good", "warning", "danger", "live"]} />
      </> },
      { id: "code", title: "Colours of code", body: <>
        <p>The editor, the changes and the code in a chat use the same tokens.</p>
        <TokenSamples names={["keyword", "string", "number", "function", "property", "type", "comment", "plain"].map(name => `syntax-${name}`)} />
      </> },
    ] },
    { id: "shape-type-and-motion", name: "Shape, type and motion", lead: "A theme is more than its colours. Corners, lines, fonts, shadows and the speed of things have tokens too.", parts: [
      { id: "corners", title: "Corners and lines", body: <>
        <p>Corners are named by what they belong to, from a chip to a panel. Change a number in the file: the example and every part below it follow.</p>
        <LiveExample id="shape" css={SHAPE}><TokenSamples example="shape" names={["radius-sm", "radius-md", "radius-lg", "radius-row", "radius-menu", "radius-xl", "border-width"]} /></LiveExample>
      </> },
      { id: "type", title: "Type", body: <>
        <p>Change a font or the size, and the samples below follow.</p>
        <LiveExample id="type" css={TYPE}><TokenSamples example="type" names={["font-ui", "font-code", "font-ui-size"]} /></LiveExample>
        <p>Name a font that is installed on the computer, and give others to fall back to. If somebody chose a font or a size in Settings, that choice wins.</p>
      </> },
      { id: "motion", title: "Motion", body: <>
        <p>Three durations and two curves. Lens uses them for menus, rows, dialogs and buttons.</p>
        <LiveExample id="motion" css={MOTION} plays note="Press Play it, or choose another name on the left.">
          <p>Press a track. The left one moves as Lens does today, the right one as your file says.</p>
          <TokenSamples example="motion" names={["duration-fast", "duration-standard", "duration-slow", "easing-standard", "easing-emphasized"]} />
        </LiveExample>
        <Note>Not every movement listens to these yet. Some have a fixed speed. And when somebody asks their computer for less motion, Lens keeps the durations at 1 ms. Do not set them again for that case.</Note>
      </> },
      { id: "surface", title: "Glass and Matte", body: <>
        <p>People choose between two surfaces. Glass has light edges and shadows, Matte lies flat. If your theme sets shadows, say what they are on Matte.</p>
        <LiveExample id="matte" css={MATTE} surfaces />
      </> },
    ] },
    { id: "beyond-tokens", name: "Beyond tokens", lead: "The file is a real style sheet. You can write your own rules, add fonts, and offer variations.", parts: [
      { id: "rules", title: "Your own rules", body: <>
        <p>Any CSS works. This one gives the message box the accent as its edge while somebody writes in it. Our own Deco has rules of this kind too.</p>
        <CodeBlock name="theme.css">{".lens-composer-shell:focus-within {\n  border-color: var(--lens-accent);\n}\n"}</CodeBlock>
        <Note>Reach for a token first. Tokens are made for themes. Class names are not, and can change with any version of Lens.</Note>
      </> },
      { id: "wins", title: "What wins", body: <>
        <p>Lens puts style sheets into layers. A higher layer always wins, however a rule is written, so you never need <code>!important</code>.</p>
        <Table head={["Layer", "What is in it"]} rows={[["4  Snippets", "Single style sheets a person switched on"], ["3  Settings", "Only what the person changed: accent, colours, font, size"],
          [<b>2  Your theme</b>, <b>theme.css</b>], ["1  Lens", "Everything we ship"]]} />
      </> },
      { id: "files", title: "Fonts and pictures", body: <>
        <p>Lens reads <code>theme.css</code> and nothing beside it. An address such as <code>url(font.woff2)</code> does not lead to your folder, and <code>@import</code> does nothing. Put the file into the style sheet itself:</p>
        <CodeBlock name="theme.css">{OWN_FONT}</CodeBlock>
        <p>The whole file may be up to 1 MB.</p>
      </> },
      { id: "snippets", title: "Snippets", body: <p>A small change that should work with every theme is a snippet: one <code>.css</code> file in the folder <code>snippets</code>, beside <code>themes</code>. Each has its own switch in <b>Settings, Appearance</b>, <b>More</b>, under <b>Styles from your folder</b>.</p> },
      { id: "presets", title: "Presets", body: <>
        <p><code>presets.json</code> in the themes folder gives a theme a description and three swatches, or offers a variation without any CSS.</p>
        <CodeBlock name="presets.json">{PRESETS}</CodeBlock>
      </> },
      { id: "limits", title: "What a theme cannot change", body: <ul>
        <li>Where things stand on a screen.</li><li>The shapes of the drawings. Their colours have tokens.</li>
        <li>{MEASURES} fixed sizes of the layout.</li><li>The words, the icons and the sounds.</li>
      </ul> },
    ] },
    { id: "token-reference", name: "Token reference", wide: true, lead: `All ${THEME_TOKENS.length} tokens a theme can set, with the values Lens starts from.`,
      parts: [{ id: "all", title: null, body: <TokenReference /> }] },
    { id: "check-and-share", name: "Check and share", lead: "What to look at before others use your theme, and what to do when something is wrong.", parts: [
      { id: "check", title: "Before you share it", body: <ul className="kb-checks">
        <li>Look at it in dark and in light.</li><li>Look at it on Glass and on Matte.</li><li>Text should stand out from its ground by at least 4.5 to 1.</li>
        <li>Waiting, done and failed can be told apart.</li><li>A chosen row, a hovered row and the field in use can be seen.</li>
        <li>Open a chat, a project, the Action Board, Settings and a dialog.</li>
      </ul> },
      { id: "share", title: "Share it", body: <>
        <p>Send the folder, for example as a zip file. The other person puts it into their themes folder and presses <b>Look again</b>. There is no gallery yet.</p>
        <p>Count up <code>version</code> when you change something, so people can tell which one they have.</p>
      </> },
      { id: "trouble", title: "When something is wrong", body: <Table head={["What you see", "What to do"]} rows={[
        ["The theme is not in the list", <>The file must be called <code>theme.css</code> and lie directly in the theme’s own folder. Then press Look again.</>],
        ["It has the name of the folder", "The manifest is missing, or has a mistake in it. Often it is a comma after the last line."],
        ["One colour does not change", "The name is not a token, or the person set that colour in Settings. Settings wins."],
        ["Everything after one line is lost", "A bracket was not closed."],
        ["Light looks dark", <>Give light its own values. See {colours}.</>],
        ["One of our themes looks different", <>Your folder has the same name as ours, for instance <code>obsidian-deco</code>. Then yours takes its place. Rename it.</>],
        ["You want everything back", "Choose Obsidian Void, the look Lens has without a theme. Your files stay where they are."],
      ]} /> },
    ] },
  ];
};

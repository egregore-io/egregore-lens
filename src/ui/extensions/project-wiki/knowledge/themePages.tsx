import type { ReactNode } from "react";
import { CodeBlock, LiveExample } from "./LiveExample";
import { Table, TokenReference, TokenSamples } from "./TokenTables";
import { ownAppPages } from "./ownAppPages";
import { THEME_TOKENS } from "./tokenFacts";

export type GuidePage = Readonly<{
  id: string; name: string; lead: ReactNode;
  /** Without the list of its parts at the side. */ wide?: boolean;
  /** Fills the whole space, with nothing beside it. */ whole?: boolean;
  parts: readonly Readonly<{ id: string; title: string | null; body: ReactNode }>[];
}>;
/** Opens another page of the same chapter from within a text. */
export type OpenPage = (id: string) => void;

const Note = ({ children }: { children: ReactNode }) => <p className="kb-note">{children}</p>;
const json = (value: object) => JSON.stringify(value, null, 2);

const DARK = { ground: "#0b1a1f", ink: "#eaf6f4", accent: "#4fb0c6" }; // lens-style-allow: a theme somebody may copy.
const LIGHT = { ground: "#f3f8f8", ink: "#10262c", accent: "#1b6f84" }; // lens-style-allow: a theme somebody may copy.
export const FIRST_THEME = { name: "Harbour", dark: { whole: DARK } };
export const BOTH_SIDES = { name: "Harbour", dark: { whole: DARK }, light: { whole: LIGHT } };
const RAISED = { name: "Harbour", dark: { whole: DARK, basic: { "surface-raised": "#1d3a42", "text-secondary": "#c4dcd9" } } }; // lens-style-allow: a theme somebody may copy.
const SHAPE = { name: "Harbour", basic: { "radius-sm": "1px", "radius-md": "2px", "radius-row": "2px", "radius-lg": "3px", "radius-xl": "4px", "radius-menu": "4px", "border-default": "rgb(255 255 255 / 0.22)" } };
const TYPE = { name: "Harbour", basic: { "font-ui": "Georgia, serif", "font-code": "'Courier New', monospace" } };
const MOTION = { name: "Harbour", basic: { "duration-fast": "160ms", "duration-standard": "420ms", "easing-standard": "cubic-bezier(0.3, 1.4, 0.5, 1)" } };
const MATTE = { name: "Harbour", dark: { basic: { "surface-raised": "#1d2b30", "shadow-popover": "0 20px 50px #000c" } }, matte: { basic: { "surface-raised": "#16201f", "shadow-popover": "none" } } }; // lens-style-allow: a theme somebody may copy.
const PARTS = { name: "Harbour", components: { card: { ground: "surface-raised", edge: "transparent" }, rail: { row: { chosen: { ground: "accent-faint" } } } } };
const PALETTE = { name: "Bubblegum", dark: { whole: { ground: "#1a0a14", ink: "#ffeaf6", accent: "#ff4fb4" } }, light: { whole: { ground: "#fff2f9", ink: "#3a0d28", accent: "#c4127f" } } }; // lens-style-allow: a palette somebody may copy.
/** Everything a file on these pages says, for the test that every name in it exists. */
export const EXAMPLES = [FIRST_THEME, BOTH_SIDES, RAISED, SHAPE, TYPE, MOTION, MATTE, PARTS, PALETTE];

export const themePages = (open: OpenPage): readonly GuidePage[] => {
  const go = (page: string, name: string) => <button type="button" className="kb-link" onClick={() => open(page)}>{name}</button>;
  const colours = go("colours-and-light", "Colours and light");
  return [
    { id: "create-a-theme", name: "Create a theme",
      lead: "A theme is a folder with one file in it: theme.json. It says how Lens looks, from three colours to a single key. You write it, save it, and Lens wears it. There is nothing to compile and nothing to install.",
      parts: [
        { id: "today", title: null, body: <Note>Lens is being built to this chapter step by step. Working today: <code>theme.json</code>, palettes, and files of your own for the pictures, the board and the small card of a ticket. Themes with a <code>theme.css</code> go on working.</Note> },
        { id: "folder", title: "Make the folder", body: <>
          <p>Open <b>Settings, Appearance</b>, press <b>More</b> and then <b>My folder</b>. In the folder <code>themes</code> make one for your theme.</p>
          <Table head={["System", "Themes folder"]} rows={[["Linux, macOS", <code>~/.config/egregore-lens/themes/</code>], ["Windows", <code>{"%USERPROFILE%\\.config\\egregore-lens\\themes\\"}</code>]]} />
          <CodeBlock name="What it looks like">{"themes/\n  harbour/\n    theme.json"}</CodeBlock>
          <p>It can also be a link to a folder somewhere else, for example in Git.</p>
        </> },
        { id: "three", title: "Three colours are a theme", body: <>
          <p>The ground, the ink and the accent. Lens mixes everything else from them: panels, menus, quiet text, lines. Change one and see.</p>
          <LiveExample id="first" theme={FIRST_THEME} note="A small piece of Lens, wearing the file beside it." />
        </> },
        { id: "more", title: "What else can stand in it", body: <>
          <Table head={["Field", "What it is for"]} rows={[
            [<code>name</code>, "The name in Settings"],
            [<code>buildsOn</code>, "Another theme to start from. What you leave out comes from it, and in the end from Lens"],
            [<><code>dark</code>, <code>light</code></>, <>The two sides. See {colours}</>],
            [<><code>whole</code>, <code>basic</code>, <code>components</code></>, <>Values, from the broad to the fine. See {go("single-parts", "Single parts")}</>],
            [<code>matte</code>, "What is different on the Matte surface"],
            [<><code>brand</code>, <code>words</code>, <code>icons</code>, <code>views</code></>, <>Your own name, and what you draw yourself. See {go("make-lens-your-own", "Make Lens your own")}</>],
          ]} />
          <p>If a name is wrong, Lens says so and offers the right one. The rest of the file still holds.</p>
        </> },
        { id: "choose", title: "Choose it in Lens", body: <p>Go to <b>Settings, Appearance</b> and choose your theme. From then on, every time you save the file, Lens changes at once.</p> },
      ] },
    { id: "layers", name: "The four layers", lead: "How Lens looks is made of four things. Each can be combined with every other.", parts: [
      { id: "four", title: null, body: <Table head={["Layer", "What it decides", "For example"]} rows={[
        [<b>Theme</b>, "Shapes, type, pictures, and what it draws itself", "Deco, Starlight"], [<b>Light or dark</b>, "Which side of the theme", "Obsidian, Alabaster"],
        [<b>Palette</b>, "The colours", "Default, Bubblegum"], [<b>Surface</b>, "How light falls on it", "Glass, Matte"],
      ]} /> },
      { id: "palette", title: "Palettes", body: <>
        <p>Every theme brings colours of its own. They are its palette called Default. A palette on its own is a single file with colours and nothing else, and fits every theme:</p>
        <CodeBlock name="palettes/bubblegum.json">{json(PALETTE)}</CodeBlock>
      </> },
      { id: "person", title: "The person comes last", body: <p>An accent, a contrast or a font that somebody chose in Settings lies on top of all four. It changes just that, and the rest of your theme stays.</p> },
    ] },
    { id: "colours-and-light", name: "Colours and light", lead: "You set a few colours, and Lens mixes the others from them. Where you want another one, you say so.", parts: [
      { id: "both", title: "Dark and light", body: <>
        <p>They are two sides of one theme, each with its own three colours. If you write only one side, people are offered only that one.</p>
        <LiveExample id="both" theme={BOTH_SIDES} note="Switch between Dark and Light." />
      </> },
      { id: "basic", title: "The basic colours", body: <>
        <p>Under <code>basic</code> you set one of the mixed colours yourself. The {go("token-reference", "Token reference")} has all their names.</p>
        <LiveExample id="basic" theme={RAISED} note="The menu and the message are lighter now. Everything else is still mixed." />
      </> },
      { id: "states", title: "Colours that say something", body: <>
        <p>These four carry a meaning. You may change the shade, but keep green for good and red for failed.</p>
        <TokenSamples names={["good", "warning", "danger", "live"]} />
      </> },
      { id: "code", title: "Colours of code", body: <>
        <p>The editor, the changes and the code in a chat use the same ones.</p>
        <TokenSamples names={["keyword", "string", "number", "function", "property", "type", "comment", "plain"].map(name => `syntax-${name}`)} />
      </> },
    ] },
    { id: "shape-type-and-motion", name: "Shape, type and motion", lead: "A theme is more than its colours. Corners, lines, fonts, shadows and the speed of things have names too.", parts: [
      { id: "corners", title: "Corners and lines", body: <>
        <p>Corners are named by what they belong to, from a chip to a panel.</p>
        <LiveExample id="shape" theme={SHAPE}><TokenSamples example="shape" names={["radius-sm", "radius-md", "radius-lg", "radius-row", "radius-menu", "radius-xl", "border-width"]} /></LiveExample>
      </> },
      { id: "type", title: "Type", body: <>
        <LiveExample id="type" theme={TYPE}><TokenSamples example="type" names={["font-ui", "font-code"]} /></LiveExample>
        <p>Name a font that is on the computer, and others to fall back to. Or put a font file into the folder of your theme. If somebody chose a font in Settings, that choice wins.</p>
      </> },
      { id: "motion", title: "Motion", body: <>
        <LiveExample id="motion" theme={MOTION} plays note="Press Play it, or choose another name on the left.">
          <p>Press a track. The left one moves as Lens does today, the right one as your file says.</p>
          <TokenSamples example="motion" names={["duration-fast", "duration-standard", "duration-slow", "easing-standard", "easing-emphasized"]} />
        </LiveExample>
        <p>When somebody asks their computer for less motion, Lens keeps still, whatever a theme says.</p>
      </> },
      { id: "surface", title: "Glass and Matte", body: <>
        <p>Glass has light edges and shadows, Matte lies flat. Every theme works with both. Under <code>matte</code> you say what should be different there.</p>
        <LiveExample id="matte" theme={MATTE} surfaces />
      </> },
    ] },
    { id: "single-parts", name: "Single parts", lead: "Three colours reach all of Lens. If one thing should be different, you name just that thing.", parts: [
      { id: "levels", title: "From the broad to the fine", body: <>
        <Table head={["What you name", "What it reaches"]} rows={[
          [<><code>whole</code>: ground, ink, accent</>, "All of Lens"], [<><code>basic</code>: a basic colour, a corner, a font</>, "Every place with that job"],
          [<><code>components</code>: a card, the rail</>, "That component, everywhere"], ["A part of it", "The title of the card"], ["A state of it", "The chosen row"],
        ]} />
        <p>The finer one wins, wherever it stands in the file. There is no other rule. What you do not name follows the level above it.</p>
      </> },
      { id: "components", title: "Name a part", body: <>
        <CodeBlock name="theme.json">{json(PARTS)}</CodeBlock>
        <p>A value is a colour or the name of a basic one. Prefer the name: <code>surface-raised</code> goes on fitting when the ground changes. The {go("token-reference", "Token reference")} says for each part where it stands in the file.</p>
      </> },
      { id: "snippets", title: "When a value is not enough", body: <>
        <p>To draw a part of Lens differently, use a view: {go("make-lens-your-own", "Make Lens your own")}.</p>
        <p>For a small change that should work with every theme there are snippets: one <code>.css</code> file in the folder <code>snippets</code>, beside <code>themes</code>. A snippet can reach everything and can also break the look, and class names change with any version of Lens.</p>
      </> },
    ] },
    ...ownAppPages(open),
    { id: "token-reference", name: "Token reference", wide: true, lead: `All ${THEME_TOKENS.length} values a theme can set, where they stand in theme.json, and what Lens starts from.`,
      parts: [{ id: "all", title: null, body: <TokenReference /> }] },
    { id: "check-and-share", name: "Check and share", lead: "What to look at before others use your theme, and what to do when something is wrong.", parts: [
      { id: "check", title: "Before you share it", body: <ul className="kb-checks">
        <li>Look at it in dark and in light.</li><li>Look at it on Glass and on Matte.</li><li>Text should stand out from its ground by at least 4.5 to 1.</li>
        <li>Waiting, done and failed can be told apart.</li><li>A chosen row, a hovered row and the field in use can be seen.</li>
        <li>Open a chat, a project, the Action Board, Settings and a dialog.</li>
      </ul> },
      { id: "share", title: "Share it", body: <>
        <p>Send the folder, for example as a zip file. The other person puts it into their themes folder and chooses it in Settings. There is no gallery yet.</p>
        <p>If your theme draws parts of Lens itself, Lens asks the other person once before it uses it.</p>
      </> },
      { id: "trouble", title: "When something is wrong", body: <Table head={["What you see", "What to do"]} rows={[
        ["The theme is not in the list", <>The file must be called <code>theme.json</code> and lie directly in the theme’s own folder.</>],
        ["Settings says a name is unknown", "The name is misspelled. Lens offers the nearest one."],
        ["Nothing changes when you save", "The file is not complete, often because of a comma. Lens keeps the last look that worked, and Settings says where."],
        ["One colour does not change", "Something finer in the file sets it, or the person chose it in Settings. Settings wins."],
        ["Only dark is offered", <>Give light its own three colours. See {colours}.</>],
        ["One of our themes looks different", <>Your folder has the same name as ours, for instance <code>obsidian-deco</code>. Then yours takes its place. Rename it.</>],
        ["You want everything back", "Choose Obsidian Void, the look Lens has without a theme. Your files stay where they are."],
      ]} /> },
    ] },
  ];
};

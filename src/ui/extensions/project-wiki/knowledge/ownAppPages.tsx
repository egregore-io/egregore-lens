import type { ReactNode } from "react";
import { CodeBlock } from "./LiveExample";
import { OwnLens } from "./OwnLens";
import { Table } from "./TokenTables";
import type { GuidePage, OpenPage } from "./themePages";

const Note = ({ children }: { children: ReactNode }) => <p className="kb-note">{children}</p>;
const Planned = () => <Note>This is how it will work. It is written down first, and Lens is then built to it. Today a theme sets tokens and writes CSS.</Note>;
const names = (...all: string[]) => <>{all.map((name, at) => <span key={name}>{at ? <br /> : null}<code>{name}</code></span>)}</>;

const VIEW = `# {props.tickets.length} tickets

{props.tickets.map((ticket) => (
  <Row key={ticket.id} onPress={() => props.move(ticket, "next")}>
    <b>{ticket.title}</b> <Stage of={ticket} />
  </Row>
))}
`;
const APP = `import Boat from "./boat.mdx"

<Grid columns="1fr 22rem">
  <Place name="board" />
  <Place name="chat" />
</Grid>

<Boat />
`;
const FOLD = `import { useState } from "react"

export const Fold = ({ title, children }) => {
  const [open, setOpen] = useState(false)
  return <section>
    <button onClick={() => setOpen(!open)}>{title}</button>
    {open && children}
  </section>
}

<Fold {...props} />
`;
const USE = `import Fold from "./fold.mdx"

# {props.ticket.title}

<Fold title="What happened">
  <LatestUpdate />
</Fold>
`;
const FOLDER = `themes/
  harbour/
    manifest.json   name, brand, words, icons, and the places you draw
    theme.css       tokens
    mark.svg
    icons/          one file for each icon you change
    views/          one MDX file for each place you draw
      board.mdx
      fold.mdx      a component of your own
`;

/** Every place that a theme can draw itself: what Lens hands it, what one can do there, and what the theme decides. */
export const PLACES: readonly (readonly ReactNode[])[] = [
  [names("app"), "The places one can go to and which is open, what waits for the person, the panes", "Go to a place, search, open and close panes", "A rail or none, and where everything stands"],
  [names("rail"), "Agents, projects, pages, what is pinned, counts", "Open, pin, order, fold", "Its form and its side"],
  [names("bar"), "The open tabs, which is in front, who waits", "Choose, close, move, open a new one", "Tabs, cards, a list"],
  [names("pane"), "What is in it, whether it is in use, large or alone", "Make large, split, close, open in a window", "Frame, corners, head, the gap between two"],
  [names("board"), "Tickets, stages, the filter, which one is open", "Move, open, make, filter", "Columns, a list, a village"],
  [names("ticket"), "All it holds, its talk and its history", "Change a field, answer, move it on", "Order and form of its parts"],
  [names("chat"), "Messages, steps, what is being written, questions", "Send, stop, answer, open a file", "Bubbles, lines, the page of a book"],
  [names("composer"), "The text, files, model, permission, room left", "Write, send, attach, choose a model", "Its form, and where its buttons are"],
  [names("peek.ticket", "peek.agent", "peek.file", "peek.decision", "peek.page", "peek.channel"), "Title and state, up to 8 parts with 20 rows each, up to 4 actions", "Its actions, and opening it", "Everything one sees. It stays beside what it belongs to"],
  [names("chip.tool"), "Which tool, on what, and whether it runs, is done or failed", "Open the file, show what was sent and what came back", "A row, a card, a sign"],
  [names("chip.ticket", "chip.agent", "chip.file", "chip.page"), "What it points to, and its state", "Peek, open", "A word, a mark, a picture"],
  [names("agent", "project", "settings", "files"), "What the page is about", "All that the page of Lens can do", "The whole page"],
  [names("empty"), "Which page has nothing yet", "The first thing one can do there", "Picture and words"],
];

export const ownAppPages = (open: OpenPage): readonly GuidePage[] => [
  { id: "make-lens-your-own", name: "Make Lens your own",
    lead: "A theme can change how a peek looks, lay out a screen anew, redraw all of Lens, and give it your own name. In the end nobody has to see that it is Lens. Everything uses the same tokens, and every theme does it the same way.",
    parts: [
      { id: "try", title: "See how far it goes", body: <><Planned /><OwnLens /></> },
      { id: "same-tokens", title: "The same tokens everywhere", body: <p>Change the colours above and go through the versions. The village and the harbour change too, because they ask for the same tokens as the rail and the cards. So a view fits every set of colours, dark or light, and a theme that sets only colours fits every view.</p> },
      { id: "halves", title: "What Lens gives you, and what is yours", body: <>
        <p>Every place in Lens has two halves. Lens keeps what the place knows and what one can do there. How it looks belongs to the theme. That is why pressing a ticket moves it on in every version above, though none of them looks like another.</p>
        <p><button type="button" className="kb-link" onClick={() => open("every-place")}>Every place</button> lists them all.</p>
      </> },
      { id: "view", title: "Write a view", body: <>
        <p>A view is an MDX file in the theme’s folder: text, with components in it. In <code>props</code> it gets what the place knows and what one can do there. This is a whole board as a plain list:</p>
        <CodeBlock name="views/board.mdx">{VIEW}</CodeBlock>
        <p>Then name it in the manifest:</p>
        <CodeBlock name="manifest.json">{'{\n  "name": "Harbour",\n  "views": { "board": "views/board.mdx" }\n}'}</CodeBlock>
        <p>You never compile anything. Save the file, and Lens draws it anew. If there is a mistake in it, Lens draws that place itself and tells you in Settings what is wrong. Outside the braces you write Markdown, inside them JavaScript and components.</p>
      </> },
      { id: "components", title: "The components you can use", body: <>
        <Table head={["In the file", "What it is"]} rows={[
          [names("Row", "Button", "Icon", "Stage"), "Small parts of Lens. They follow your tokens and can be reached with the keyboard"],
          [names("Grid", "Stack"), "They lay things beside or below each other"],
          [names("Ticket", "Agent", "File", "Page"), "The chips of Lens, each with its peek"],
          [names("Place"), "A whole place, drawn by your theme or by Lens"],
          [names("div", "svg", "button"), "Everything a web page knows"],
        ]} />
        <p>With <code>Place</code> you put the whole app together. Here the board and the chat stand side by side, without a rail:</p>
        <CodeBlock name="views/harbour.mdx">{APP}</CodeBlock>
      </> },
      { id: "own-components", title: "Your own components", body: <>
        <p>A component of your own is an MDX file too. This one folds open and remembers whether it is open:</p>
        <CodeBlock name="views/fold.mdx">{FOLD}</CodeBlock>
        <p>Import it where you need it. It can hold parts of Lens and other components of yours:</p>
        <CodeBlock name="views/peek.mdx">{USE}</CodeBlock>
        <p>A theme can import its own files and React, and nothing else.</p>
      </> },
      { id: "start-from-lens", title: "Start from what Lens draws", body: <p>Every place comes as an MDX file that looks exactly as it does today. Copy it into your theme and change only what you want to be different.</p> },
      { id: "brand", title: "Your own name on it", body: <>
        <Table head={["In the manifest", "Where it shows"]} rows={[
          [<code>brand</code>, "The name and the mark: title of the window, first page, rail, About"],
          [<code>words</code>, "What Lens calls a ticket, a project, an agent or a session, on every page"],
          [<code>icons</code>, "Every icon has a name for what it means. Put a picture under that name and it changes everywhere"],
          [<code>sounds</code>, "The sign that somebody waits for you"],
        ]} />
        <CodeBlock name="manifest.json">{'{\n  "name": "Harbour",\n  "brand": { "name": "Harbour", "mark": "mark.svg" },\n  "words": { "ticket": "boat" },\n  "icons": { "ticket": "icons/boat.svg", "send": "icons/sail.svg" }\n}'}</CodeBlock>
        <p>The name of the program on the computer, its icon there and the installer are made when Lens is packed. For those, pack a Lens of your own that brings your theme along.</p>
      </> },
      { id: "left-out", title: "What you leave out", body: <ul>
        <li>With <code>buildsOn</code> a theme builds on another one. What it does not draw comes from there, and in the end from Lens.</li>
        <li>When Lens learns something new, it shows up in your theme too, drawn by Lens until you draw it yourself.</li>
        <li>When a view fails, Lens draws that place. One can always get back to Appearance.</li>
        <li>Before a theme from somebody else draws anything, Lens asks you once. Its files can contain code, like a plugin.</li>
        <li>The themes that come with Lens use this way too. Lens never asks for a theme by its name.</li>
      </ul> },
    ] },
  { id: "every-place", name: "Every place", wide: true,
    lead: "These are the places a theme can draw itself. A place that is not in your manifest is drawn by the theme you build on, or by Lens.",
    parts: [
      { id: "places", title: null, body: <><Planned /><Table head={["Place", "What you are given", "What one can do there", "What is yours"]} rows={PLACES} /></> },
      { id: "folder", title: "The folder", body: <CodeBlock name="What it looks like">{FOLDER}</CodeBlock> },
      { id: "kept", title: "What every view keeps", body: <ul>
        <li><b>The keyboard.</b> What one can press, one can also reach and press without a mouse.</li>
        <li><b>Tokens.</b> A view asks for a token, never for a colour of its own.</li>
        <li><b>Who waits.</b> When somebody waits for the person, it can be seen.</li>
        <li><b>What things do.</b> A view can put an action anywhere, but not change it. A pane can look like anything, and still splits, closes and moves as everywhere.</li>
      </ul> },
      { id: "closed", title: "Closed at first", body: <p>Only <code>opening</code>, the opening animation. A theme can bring one, and Lens still shows its own.</p> },
    ] },
];

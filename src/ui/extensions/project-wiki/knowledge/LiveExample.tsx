import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Choice } from "./Choice";
import { colouredCode } from "./colouredCode";
import { hexOf, openBracket, unknownToken, wornBy } from "./tokenFacts";

type Look = Readonly<{ mode: "dark" | "light"; surface: "glass" | "matte" }>;
const DARK: Look = { mode: "dark", surface: "glass" };

/** A part of the page that wears a theme: the look Lens starts from, or the one of the example named. */
export function Wear({ look = DARK, wears, className = "", children }: { look?: Look; wears?: string; className?: string; children: ReactNode }) {
  return <div className={`kb-wear ${className}`} data-theme={look.mode} data-surface={look.surface} data-wears={wears}>{children}</div>;
}

/** The style sheet of the example above, for the samples that follow it. */
const ExampleCss = createContext("");
export const useExampleCss = () => useContext(ExampleCss);

type Seen = Readonly<{ colour: string; ground: string }>;
/** For each line the colours that come of it, worked out by the browser inside the theme the line belongs to. */
function useLineColours(css: string, look: Look, wears?: string) {
  const probe = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState<readonly (readonly Seen[])[]>([]);
  useLayoutEffect(() => {
    const box = probe.current?.firstElementChild as HTMLElement | null;
    const ink = box?.firstElementChild as HTMLElement | null;
    if (!box || !ink) return;
    let { mode, surface } = look;
    setSeen(css.split("\n").map(line => {
      if (line.includes("{")) {
        mode = line.includes('data-theme="light"') ? "light" : look.mode;
        surface = line.includes('data-surface="matte"') ? "matte" : look.surface;
      }
      box.dataset.theme = mode;
      box.dataset.surface = surface;
      const value = line.match(/^\s*[\w-]+\s*:\s*([^;]+);?\s*(?:\/\*.*)?$/)?.[1];
      return (value ? [value] : line.match(/#[0-9a-f]{6}\b/gi) ?? []).slice(0, 3).flatMap(text => {
        ink.style.backgroundColor = "";
        ink.style.backgroundColor = text;
        if (!ink.style.backgroundColor) return [];
        const colour = getComputedStyle(ink).backgroundColor;
        return colour === "rgba(0, 0, 0, 0)" ? [] : [{ colour, ground: getComputedStyle(box).getPropertyValue("--lens-bg-primary") }];
      });
    }));
  }, [css, look, wears]);
  return { seen, probe: <div ref={probe} hidden><Wear wears={wears}><i /></Wear></div> };
}

function Gutter({ seen }: { seen: readonly (readonly Seen[])[] }) {
  return <div className="kb-gutter" aria-hidden="true">{seen.map((line, index) => (
    <div key={index}>{line.map(({ colour, ground }, at) => (
      <s key={at} title={hexOf(colour) ?? undefined} style={{ background: `linear-gradient(${colour}, ${colour}), ${ground}` }} />
    ))}</div>
  ))}</div>;
}

function CopyButton({ text }: { text: string }) {
  const [said, setSaid] = useState("Copy");
  return <button type="button" onClick={() => {
    void navigator.clipboard.writeText(text).then(() => setSaid("Copied"), () => setSaid("Not copied"));
    window.setTimeout(() => setSaid("Copy"), 1400);
  }}>{said}</button>;
}

/** A file one can only read and copy. */
export function CodeBlock({ name, children: text }: { name: string; children: string }) {
  const { seen, probe } = useLineColours(text, DARK);
  const coloured = /\.(css|json)$/.test(name) && seen.some(line => line.length);
  return (
    <figure className="kb-code">
      <div className="kb-code-head"><span>{name}</span><CopyButton text={text} /></div>
      <div className="kb-edit" data-swatches={coloured || undefined}>{coloured && <Gutter seen={seen} />}<pre>{colouredCode(name, text)}</pre></div>
      {probe}
    </figure>
  );
}

/** A small piece of Lens: chats at the side, a message, a menu, the message box. */
function PieceOfLens({ turn, onTurn }: { turn: number; onTurn(): void }) {
  const [chosen, choose] = useState(0);
  const [away, setAway] = useState(false);
  const shown = useRef(turn);
  useLayoutEffect(() => {
    if (shown.current === turn) return;
    shown.current = turn;
    setAway(true);
    choose(at => (at + 1) % 3);
    const back = window.setTimeout(() => setAway(false), 520);
    return () => window.clearTimeout(back);
  }, [turn]);
  return (
    <div className="kb-piece">
      <div className="kb-piece-rail">{["Tilda", "Milo", "Nora"].map((name, at) => (
        <button key={name} type="button" aria-pressed={at === chosen} onClick={() => choose(at)}><i />{name}</button>
      ))}</div>
      <div className="kb-piece-chat">
        <p className="kb-piece-mine">Is the front page ready?</p>
        <p>Yes, see <b>front.tsx</b>.</p>
        <div className="kb-piece-box"><span>Write to Tilda</span><button type="button" onClick={onTurn}>Send</button></div>
      </div>
      <div className="kb-piece-menu" data-away={away || undefined}>
        {["Open beside", "Copy", "Remove"].map(label => <button key={label} type="button" onClick={onTurn}>{label}</button>)}
      </div>
    </div>
  );
}

/** A theme.css one can change, and a piece of Lens that wears it. What stands inside follows it too. */
export function LiveExample({ id, css: first, note, surfaces, plays, wide, children }: {
  id: string; css: string; note?: string; surfaces?: boolean; plays?: boolean; wide?: boolean; children?: ReactNode;
}) {
  const [css, setCss] = useState(first);
  const [mode, setMode] = useState<Look["mode"]>("dark");
  const [surface, setSurface] = useState<Look["surface"]>("glass");
  const [turn, setTurn] = useState(0);
  const look = useMemo<Look>(() => ({ mode, surface }), [mode, surface]);
  const field = useRef<HTMLTextAreaElement>(null);
  const behind = useRef<HTMLDivElement>(null);
  const { seen, probe } = useLineColours(css, look, id);
  const unknown = unknownToken(css);
  const follow = () => {
    const text = field.current;
    if (!text) return;
    for (const layer of behind.current?.querySelectorAll<HTMLElement>(".kb-gutter, pre") ?? []) {
      layer.scrollTop = text.scrollTop;
      layer.scrollLeft = text.scrollLeft;
    }
  };
  useLayoutEffect(() => {
    const text = field.current;
    if (!text) return;
    text.style.height = "0";
    text.style.height = `${Math.min(560, text.scrollHeight + 4)}px`;
    follow();
  }, [css]);
  return (
    <ExampleCss.Provider value={css}>
      <style>{wornBy(id, css)}</style>
      <figure className="kb-code" data-wide={wide || undefined}>
        <div className="kb-code-head">
          <span>theme.css</span>
          {css !== first && <button type="button" onClick={() => setCss(first)}>Undo my changes</button>}
          <CopyButton text={css} />
        </div>
        <div className="kb-live">
          <div className="kb-edit" data-swatches data-writes ref={behind}>
            <Gutter seen={seen} />
            <pre aria-hidden="true">{colouredCode("theme.css", css)}{"\n"}</pre>
            <textarea ref={field} spellCheck={false} aria-label="theme.css, you can change it" value={css}
              onScroll={follow} onChange={event => setCss(event.target.value)} />
          </div>
          <div className="kb-live-side">
            <Wear look={look} wears={id}><PieceOfLens turn={turn} onTurn={() => setTurn(turn + 1)} /></Wear>
            <div className="kb-live-keys">
              <Choice label="Light or dark" value={mode} onChange={setMode} options={[["dark", "Dark"], ["light", "Light"]]} />
              {surfaces && <Choice label="Surface" value={surface} onChange={setSurface} options={[["glass", "Glass"], ["matte", "Matte"]]} />}
              {plays && <button type="button" className="kb-link" onClick={() => setTurn(turn + 1)}>Play it</button>}
            </div>
          </div>
        </div>
        {(openBracket(css) || unknown) && <p className="kb-code-says" role="status">{openBracket(css)
          ? "A bracket is open. Everything after it is lost." : <>Lens knows no token called <code>{unknown}</code>.</>}</p>}
        {note && <figcaption>{note}</figcaption>}
        {probe}
      </figure>
      {children}
    </ExampleCss.Provider>
  );
}

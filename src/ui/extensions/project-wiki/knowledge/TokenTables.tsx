import { Input } from "@/ui/design/primitives";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Token } from "@/ui/design/tokens/tokenRegistry";
import { placeInFile } from "@/ui/theme-file/themeFile";
import { useExampleCss, Wear } from "./LiveExample";
import { THEME_TOKENS, hexOf, movedBy, tokenOf } from "./tokenFacts";

export function Table({ head, rows, className = "" }: { head: readonly ReactNode[]; rows: readonly (readonly ReactNode[])[]; className?: string }) {
  return (
    <div className={`kb-table ${className}`}><table>
      <thead><tr>{head.map((cell, at) => <th key={at} scope="col">{cell}</th>)}</tr></thead>
      <tbody>{rows.map((row, at) => <tr key={at}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
    </table></div>
  );
}

const CODE_SAMPLES: Record<string, readonly [string, string, string]> = {
  keyword: ["", "const", " page"], string: ["open(", '"front"', ")"], number: ["wait(", "900", ")"], function: ["", "open", "(page)"],
  property: ["page.", "width", ""], type: ["page: ", "Harbour", ""], comment: ["", "// later", ""], plain: ["", "page", " = 900"],
};
const STATE_SAMPLES: Record<string, string> = { good: "Done", warning: "Waits for you", danger: "Failed", live: "At work" };
const SAMPLES: Record<string, ReactNode> = {
  "radius-sm": <><span className="kb-s-chip">Harbour</span><span className="kb-s-chip">Pier</span></>,
  "radius-md": <><span className="kb-s-key">Keep</span><span className="kb-s-key">Undo</span></>,
  "radius-lg": <><span className="kb-s-field">Write</span><span className="kb-s-send">Send</span></>,
  "radius-row": <span className="kb-s-rows"><span data-on>Tilda</span><span>Milo</span></span>,
  "radius-menu": <span className="kb-s-menu"><span>Open beside</span><span>Copy</span></span>,
  "radius-xl": <span className="kb-s-panel"><b>Board</b><span>Three things wait</span></span>,
  "border-width": <span className="kb-s-panel" data-line><span>Three things wait</span></span>,
  "font-ui": <span style={{ fontFamily: "var(--lens-font-ui)" }}>Front page</span>,
  "font-code": <span style={{ fontFamily: "var(--lens-font-code)" }}>open("front")</span>,
  "font-ui-size": <span style={{ fontSize: "var(--lens-font-ui-size)" }}>Front page</span>,
  "bg-primary": <span className="kb-s-window"><i /><span /></span>,
  "text-primary": <span className="kb-s-heading">Front page</span>,
  accent: <><span style={{ color: "var(--lens-accent)" }}>front.tsx</span><span className="kb-s-send">Send</span></>,
};

function Sample({ name, gone, onGo }: { name: string; gone: boolean; onGo(): void }) {
  if (name in SAMPLES) return SAMPLES[name];
  if (name in STATE_SAMPLES) return <span className="kb-s-state" style={{ color: `var(--lens-${name})` }}>{STATE_SAMPLES[name]}</span>;
  if (name.startsWith("syntax-")) {
    const [before, word, after] = CODE_SAMPLES[name.slice(7)];
    return <span className="kb-s-code"><i>{before}</i><span style={{ color: `var(--lens-${name})` }}>{word}</span><i>{after}</i></span>;
  }
  const speed = name.startsWith("duration") ? `var(--lens-${name}) var(--lens-easing-standard)` : `900ms var(--lens-${name})`;
  return <button type="button" className="kb-s-track" data-gone={gone || undefined} aria-label={`Play ${name}`} onClick={onGo}><i style={{ transition: `translate ${speed}` }} /></button>;
}

const inPixels = (value: string) => /rem$/.test(value) ? `${Math.round(parseFloat(value) * 160) / 10}px`
  : value.startsWith("cubic-bezier") ? value.replace(/^cubic-bezier\(|\)$/g, "") : value.includes(",") ? value.split(",")[0].replace(/"/g, "") : value;

function SampleRow({ name, example, counted }: { name: string; example?: string; counted?: boolean }) {
  const [gone, setGone] = useState(false);
  const css = useExampleCss();
  const pair = useRef<HTMLDivElement>(null);
  const [values, setValues] = useState<readonly string[]>([]);
  useLayoutEffect(() => {
    if (example) setValues([...pair.current?.children ?? []].map(part => inPixels(getComputedStyle(part).getPropertyValue(`--lens-${name}`).trim())));
  }, [css, example, name]);
  const sample = <Sample name={name} gone={gone} onGo={() => setGone(!gone)} />;
  return (
    <tr>
      <td><code>{name}</code><small>{tokenOf(`--lens-${name}`)?.for}</small></td>
      <td><div className="kb-pair" ref={pair}>
        <Wear className="kb-sample">{sample}</Wear>
        {example ? <Wear wears={example} className="kb-sample">{sample}</Wear> : <Wear look={{ mode: "light", surface: "glass" }} className="kb-sample">{sample}</Wear>}
      </div></td>
      {example && <td>{values[0] !== values[1] && <del>{values[0]}</del>}{values[1]}</td>}
      {counted && <td>{movedBy(`--lens-${name}`)}</td>}
    </tr>
  );
}

/** Tokens shown on the part they are for: in dark and light, or before and after the example they belong to. */
export function TokenSamples({ names, example, counted }: { names: readonly string[]; example?: string; counted?: boolean }) {
  return (
    <div className="kb-table kb-samples"><table>
      <thead><tr><th scope="col">Token</th><th scope="col"><div className="kb-pair"><span>{example ? "Lens" : "Dark"}</span><span>{example ? "With the file above" : "Light"}</span></div></th>
        {example && <th scope="col">Value</th>}{counted && <th scope="col">Others it moves</th>}</tr></thead>
      <tbody>{names.map(name => <SampleRow key={name} name={name} example={example} counted={counted} />)}</tbody>
    </table></div>
  );
}

const KINDS: Record<string, string> = { surface: "Grounds", text: "Texts", border: "Lines", color: "Colours", font: "Fonts", "font-size": "Sizes of text",
  radius: "Corners", space: "Distances", elevation: "Shadows", motion: "Motion", "z-index": "Layers", alias: "Other names" };
const PLACES: Record<string, string> = { rail: "Left rail", plate: "Panes and pages", surfaces: "Surfaces", controls: "Controls", text: "Text and code", chat: "Chat",
  messageBox: "Message box", card: "Cards", dialog: "Dialogs", window: "Window", drawings: "Drawings", drawing: "Drawings", board: "Action Board",
  projects: "Projects", ticket: "Tickets", switch: "Switch", chip: "Chips", overlays: "Overlays", row: "Rows", tabs: "Tabs" };
const isBasic = (token: Token) => token.level === 1 || token.level === 2;
const groupOf = (token: Token) => ("place" in token ? PLACES[token.place.split(".")[0]] : undefined) ?? KINDS[token.kind] ?? "Other names";
const BASIC_GROUPS = [...new Set(THEME_TOKENS.filter(isBasic).map(groupOf))];
const PART_GROUPS = [...new Set(THEME_TOKENS.filter(token => !isBasic(token)).map(groupOf))].filter(group => !BASIC_GROUPS.includes(group)).sort();

const FITS: Record<string, string> = { surface: "background", color: "background", text: "color", border: "border-color", radius: "border-radius",
  elevation: "box-shadow", space: "width", "font-size": "font-size", font: "font-family" };

function ValueCell({ token, value, mode }: { token: Token; value: string; mode: "dark" | "light" }) {
  const hex = hexOf(value);
  const fits = token.kind === "alias" && hex ? "background" : FITS[token.kind];
  const drawn = value && value !== "initial" && fits && CSS.supports(fits, value);
  const said = hex ?? (!value || value === "initial" ? "not set" : value.length > 30 ? `${value.slice(0, 29)}…` : value);
  return (
    <>
      {drawn && <span className="kb-value" data-mode={mode} data-kind={fits}>
        <i style={{ [fits.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase())]: value }}>{fits === "font-size" ? "Aa" : /^(color|font-family)$/.test(fits) ? "Front page" : null}</i>
      </span>}
      <span title={value}>{said}</span>
    </>
  );
}

export function TokenReference() {
  const [find, setFind] = useState("");
  const [group, setGroup] = useState("");
  const dark = useRef<HTMLDivElement>(null);
  const light = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => setReady(true), []);
  const shown = useMemo(() => {
    const words = find.toLowerCase().split(/\s+/).filter(Boolean);
    return THEME_TOKENS.filter(token => (words.length || group ? !group || groupOf(token) === group : isBasic(token))
      && words.every(word => `${placeInFile(token)} ${token.name} ${token.for} ${groupOf(token)}`.toLowerCase().includes(word)));
  }, [find, group]);
  const values = useMemo(() => {
    if (!ready) return null;
    const read = (box: HTMLElement | null) => {
      const style = getComputedStyle(box!.firstElementChild!);
      return shown.map(token => style.getPropertyValue(token.name).trim());
    };
    return { dark: read(dark.current), light: read(light.current) };
  }, [ready, shown]);
  return (
    <>
      <div className="kb-find-tokens">
        <Input bare type="search" aria-label="Search the tokens" placeholder="dialog, radius, duration" value={find}
          onChange={event => { setFind(event.target.value); if (event.target.value) setGroup(""); }} />
        <select aria-label="Part of Lens" value={group} onChange={event => { setGroup(event.target.value); setFind(""); }}>
          <option value="">Basic tokens</option>
          <optgroup label="Basic">{BASIC_GROUPS.map(name => <option key={name}>{name}</option>)}</optgroup>
          <optgroup label="Parts of Lens">{PART_GROUPS.map(name => <option key={name}>{name}</option>)}</optgroup>
        </select>
      </div>
      <p className="kb-quiet" role="status">{shown.length} {shown.length === 1 ? "token" : "tokens"}{!find && !group ? ", the basic ones" : ""}</p>
      <div hidden ref={dark}><Wear><i /></Wear></div>
      <div hidden ref={light}><Wear look={{ mode: "light", surface: "glass" }}><i /></Wear></div>
      {values && shown.length > 0 && <Table className="kb-reference" head={["In theme.json", "Dark", "Light"]} rows={shown.map((token, at) => [
        <><code>{placeInFile(token)}</code><small>{token.for}</small></>,
        <ValueCell token={token} value={values.dark[at]} mode="dark" />, <ValueCell token={token} value={values.light[at]} mode="light" />,
      ])} />}
    </>
  );
}

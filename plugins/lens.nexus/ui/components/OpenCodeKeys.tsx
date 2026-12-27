import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, KeyRound } from "lucide-react";
import {
  KEY_MAKERS, keyErrorText, makerName, makerOfKey, refusedKeyText,
  type KeyMaker, type OpenCodeKeys as Keys, type SavedKey,
} from "../opencodeKeys";
import "./opencodeKeys.css";

export const STAYS = "It stays on this computer. OpenCode in a terminal can use it too.";

/** Marked until it loses the focus: a ring is for somebody who moves with Tab. */
export function markPlaced(target: HTMLElement) {
  target.dataset.placed = "";
  target.addEventListener("blur", () => { delete target.dataset.placed; }, { once: true });
}
export function placeFocus(target: HTMLElement) {
  markPlaced(target);
  target.focus({ preventScroll: true });
}

/**
 * One field for a key, and one answer. What is typed lives in this field's state only, and is
 * gone when it was saved, when the maker is changed by hand, and when the field goes away.
 */
export function OpenCodeKeyField({ save, maker: fixed, action, label, autoFocus, quiet, onSaved }: {
  save: Keys["save"];
  /** Set where the person chose the maker already; otherwise the field asks. */
  maker?: KeyMaker;
  action: { idle: string; busy: string };
  /** The field's name; left out, it is drawn above the field. */
  label?: string;
  autoFocus?: boolean;
  /** Leave out the words about where the key stays; they are on the page already. */
  quiet?: boolean;
  onSaved(maker: KeyMaker): void;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const makers = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState("");
  const [chosen, choose] = useState<KeyMaker | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [tab, setTab] = useState<KeyMaker | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => { if (autoFocus) field.current?.focus({ preventScroll: true }); }, [autoFocus]);
  const maker = fixed ?? chosen;
  const ready = !!typed.trim() && !!maker && !busy;

  function type(value: string) {
    setTyped(value);
    setProblem(null);
    const guess = makerOfKey(value.trim());
    if (!fixed && guess) choose(guess);
  }
  function chooseByHand(next: KeyMaker) {
    if (busy || next === chosen) return;
    // A key pasted for one maker is never offered to another.
    if (chosen) setTyped("");
    setProblem(null);
    choose(next);
  }
  function move(event: KeyboardEvent<HTMLButtonElement>, at: number) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (at + step + KEY_MAKERS.length) % KEY_MAKERS.length;
    setTab(KEY_MAKERS[next]!.id);
    makers.current?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  }
  async function submit() {
    if (!ready || !maker) return;
    const other = makerOfKey(typed.trim());
    if (other && other !== maker && maker !== "opencode") {
      setProblem(`This looks like a key from ${makerName(other)}, not from ${makerName(maker)}.`);
      field.current?.focus();
      return;
    }
    setBusy(true);
    setProblem(null);
    let answer: string | null;
    try {
      const verdict = await save(maker, typed.trim());
      answer = verdict === "works" ? null : refusedKeyText(verdict, maker);
    } catch (error) {
      answer = keyErrorText(error, "Lens could not confirm that the key was saved. Try again.");
    }
    if (!alive.current) return;
    setBusy(false);
    if (answer === null) {
      setTyped("");
      onSaved(maker);
      return;
    }
    setProblem(answer);
    field.current?.focus();
  }

  return <form className="nx-key-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {!label && <label className="nx-key-label" htmlFor={id}>Paste the key</label>}
    <div className="nx-key-well">
      <input ref={field} id={id} type="password" autoComplete="off" autoCapitalize="off" spellCheck={false}
        aria-label={label} aria-describedby={id + "-say"} aria-invalid={problem ? true : undefined}
        placeholder={fixed ? undefined : "sk-…"} value={typed} readOnly={busy} onChange={event => type(event.target.value)} />
      <button type="submit" className="nx-key-go" disabled={!ready}>{busy ? action.busy : action.idle}</button>
    </div>
    {!fixed && <>
      <span className="nx-key-label" id={id + "-from"}>It is from</span>
      <div ref={makers} className="nx-key-makers" role="radiogroup" aria-labelledby={id + "-from"}>
        {KEY_MAKERS.map((row, at) => <button key={row.id} type="button" role="radio" aria-checked={maker === row.id}
          tabIndex={row.id === (tab ?? maker ?? KEY_MAKERS[0]!.id) ? 0 : -1} aria-disabled={busy || undefined}
          onFocus={() => setTab(row.id)} onKeyDown={event => move(event, at)} onClick={() => chooseByHand(row.id)}>{row.name}</button>)}
      </div>
    </>}
    <p className="nx-key-say" id={id + "-say"} role="status" data-tone={problem ? "bad" : undefined}>
      {busy && maker ? `Asking ${makerName(maker)}…` : problem ?? (quiet ? null : STAYS)}
    </p>
  </form>;
}

type Say = { good?: boolean; text: string };

/** Saved keys and the field for one more: the same part in the model menu and under Accounts. */
export function OpenCodeKeys({ keys, found, autoFocus }: {
  keys: Keys;
  /** How many models a maker has in the list now; undefined while that is not known. */
  found?: (maker: KeyMaker) => number | undefined;
  autoFocus?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [replacing, setReplacing] = useState<KeyMaker | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [works, setWorks] = useState<KeyMaker | null>(null);
  const [say, setSay] = useState<Say | null>(null);
  const { saved } = keys;
  const form = adding || replacing !== null || !saved.length;
  // Focus follows what replaced the pressed control, once it is on the page.
  const wanted = useRef<string | null>(autoFocus ? "input, [data-key-add]" : null);
  useLayoutEffect(() => {
    if (!wanted.current) return;
    const target = root.current?.querySelector<HTMLElement>(wanted.current);
    if (!target) return;
    wanted.current = null;
    placeFocus(target);
  });

  function open(maker: KeyMaker | null) {
    setReplacing(maker);
    setAdding(maker === null);
    setRemoving(null);
    setSay(null);
    setWorks(null);
    wanted.current = "input";
  }
  function close() {
    setReplacing(null);
    setAdding(false);
    wanted.current = "[data-key-add]";
  }
  async function remove(key: SavedKey) {
    if (busy) return;
    setBusy(true);
    try {
      await keys.remove(key);
      setSay({ text: `The ${makerName(key.maker)} key is removed.` });
      wanted.current = "[data-key-add], input";
    } catch (error) {
      setSay({ text: keyErrorText(error, "Lens could not confirm that the key was removed. Try again.") });
      wanted.current = "[data-key-add], input";
    } finally {
      setBusy(false);
      setRemoving(null);
    }
  }
  const count = works && found?.(works);

  return <div ref={root} className="nx-keys">
    {saved.map(key => {
      const name = makerName(key.maker);
      return <div key={key.id} className="nx-key-saved" role="group" aria-label={`${name} key`}>
        <b>{name}</b><i role="img" aria-label="A key is saved">••••••••</i>
        {removing === key.id ? <>
          <p>This also removes it from OpenCode in a terminal.</p>
          <span><button type="button" data-key-keep disabled={busy} onClick={() => {
            setRemoving(null);
            wanted.current = "[data-key-add], input";
          }}>Keep it</button>
          <button type="button" disabled={busy} onClick={() => void remove(key)}>{busy ? "Removing" : "Remove"}</button></span>
        </> : <span>
          <small>{works === key.maker ? "Works" : "Saved"}</small>
          <button type="button" aria-label={`Replace the ${name} key`} onClick={() => open(key.maker)}>Replace</button>
          <button type="button" aria-label={`Remove the ${name} key`} onClick={() => {
            setSay(null);
            setRemoving(key.id);
            wanted.current = "[data-key-keep]";
          }}>Remove</button>
        </span>}
      </div>;
    })}
    {form ? <>
      <OpenCodeKeyField key={replacing ?? "new"} save={keys.save} maker={replacing ?? undefined}
        label={replacing ? `Paste the new ${makerName(replacing)} key` : undefined}
        action={{ idle: "Check", busy: "Checking" }} onSaved={maker => {
          close();
          setWorks(maker);
        }} />
      {saved.length > 0 && <button type="button" className="nx-key-row" onClick={close}>Cancel</button>}
    </> : <button type="button" data-key-add className="nx-key-row" onClick={() => open(null)}>
      <KeyRound size={15} aria-hidden="true" />Add another key</button>}
    {(works || say) && <p className="nx-key-say" role="status" data-tone={works ? "good" : undefined}>
      {works ? <><Check size={14} aria-hidden="true" />{count
        ? `Works. ${count} ${count === 1 ? "model" : "models"} from ${makerName(works)} ${count === 1 ? "is" : "are"} in the list now.`
        : "Works. The key is saved."}</> : say!.text}
    </p>}
  </div>;
}

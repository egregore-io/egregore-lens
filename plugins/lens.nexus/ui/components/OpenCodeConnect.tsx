import { useLayoutEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { KEY_MAKERS, makerName, type KeyMaker, type OpenCodeKeys } from "../opencodeKeys";
import { refusalText, type SignInRefusal } from "../signInRefusal";
import { HarnessMark } from "./HarnessMark";
import { OpenCodeKeyField, STAYS, placeFocus } from "./OpenCodeKeys";
import "./opencodeConnect.css";

/** Why the question comes up again after a start was refused. */
export type ConnectReason = SignInRefusal | "free_limit";
const WHY = (why: ConnectReason) => why === "free_limit" ? "The free models are used up for now."
  : why === "sign_in" ? "OpenCode needs a key or an account." : refusalText(why, "OpenCode", "start", true);

/** The one question after Lens installed OpenCode: its own account, a key, or the free models. */
export function OpenCodeConnect({ keys, why, looking, onSignIn, onDone }: {
  keys: OpenCodeKeys;
  /** Null right after the installation. */
  why?: ConnectReason | null;
  /** Nexus has not said yet what can be connected. Going on for free works already. */
  looking: boolean;
  /** Only where Nexus can sign in to OpenCode without a terminal. */
  onSignIn?(): void;
  onDone(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [maker, setMaker] = useState<KeyMaker | null>(null);
  const from = useRef<KeyMaker | null>(null);
  useLayoutEffect(() => {
    if (maker) { from.current = maker; return; }
    const active = document.activeElement;
    const back = from.current && root.current?.querySelector<HTMLElement>(`[data-maker=${from.current}]`);
    if (back) placeFocus(back);
    // The message box went away under the person's hands. The question takes over, not a button.
    else if (!active || active === document.body) root.current?.querySelector("h1")?.focus({ preventScroll: true });
  }, [maker]);

  if (maker) {
    const { name, page } = KEY_MAKERS.find(row => row.id === maker)!;
    return <div ref={root} className="nx-connect" onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMaker(null);
    }}>
      <h1 className="nx-first-greeting">Paste your {name} key.</h1>
      <p>{STAYS}</p>
      <OpenCodeKeyField key={maker} maker={maker} save={keys.save} label={`Paste your ${name} key`} autoFocus quiet
        action={{ idle: "Connect", busy: "Checking" }} onSaved={onDone} />
      <div className="nx-connect-links">
        <a href={page} target="_blank" rel="noreferrer">Get a key from {name}</a>
        <button type="button" onClick={() => setMaker(null)}>Back</button>
      </div>
    </div>;
  }
  return <div ref={root} className="nx-connect">
    {why ? <h1 className="nx-first-greeting" tabIndex={-1}>{WHY(why)}</h1> : <h1 className="nx-first-greeting" tabIndex={-1}><b><HarnessMark harness="opencode" decorative />OpenCode</b> is ready.</h1>}
    {looking ? <p role="status">{why ? "Looking for what you can connect." : "Looking for what you can connect."}</p> : <>
      <p>{why === "free_limit" ? "We recommend a subscription for OpenCode. To go on, connect" : why ? "To go on, connect" : "We recommend a subscription: the free models have a limit and can stop in the middle of the work. Connect"} {onSignIn ? "an account or an API key" : "an API key"}.
        {why && " Your message is kept."}</p>
      <section className="nx-connect-front" aria-label="OpenCode account">
        <b>OpenCode account</b>
        <p>Claude, GPT, Gemini and open models with one {onSignIn ? "sign-in" : "key"}. Pay for what you use, or subscribe from $10 a month.</p>
        {onSignIn ? <>
          <button type="button" className="nx-connect-go" onClick={onSignIn}>Sign in</button>
          <button type="button" className="nx-connect-own" data-maker="opencode" onClick={() => setMaker("opencode")}>I have an OpenCode key</button>
        </> : <button type="button" className="nx-connect-go" data-maker="opencode" onClick={() => setMaker("opencode")}>Paste a key</button>}
      </section>
      <h2 id="nx-connect-others">Or use a key from</h2>
      <div className="nx-connect-others" role="group" aria-labelledby="nx-connect-others">
        {KEY_MAKERS.filter(({ id }) => id !== "opencode").map(({ id }) =>
          <button key={id} type="button" data-maker={id} onClick={() => setMaker(id)}>{makerName(id)}</button>)}
      </div>
    </>}
    <button type="button" className="nx-connect-free" onClick={onDone}>Continue with the free models<ArrowRight size={15} aria-hidden="true" /></button>
  </div>;
}

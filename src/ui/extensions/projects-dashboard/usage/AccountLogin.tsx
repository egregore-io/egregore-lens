import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/ui/design/primitives";
import type { OAuthProvider, UsageAccount, UsageProvider } from "@/ports/usage/UsagePort";
import { profiles, type UsageData } from "./usagePresentation";

type Login = {
  slot: number;
  phase: "starting" | "key" | "browser";
  loginId?: string;
  opener: HTMLElement;
};
const isOAuth = (provider: UsageProvider): provider is OAuthProvider =>
  provider === "claude" || provider === "codex" || provider === "agy";

type FailedAttempt = {
  slot: number;
  message: string;
  opener: HTMLElement;
};

export function useAccountLogin(provider: UsageProvider, usage: UsageData) {
  const name = profiles[provider].name;
  const [login, setLogin] = useState<Login | null>(null);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState<FailedAttempt | null>(null);
  const [sending, setSending] = useState(false);
  const current = useRef<Login | null>(null);
  const inFlight = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const actions = useRef(usage);
  actions.current = usage;

  function finish(attempt: Login, feedback: string, retryMessage?: string) {
    if (current.current !== attempt) return;
    current.current = null;
    if (panel.current?.contains(document.activeElement)) returnFocus.current = attempt.opener;
    setLogin(null);
    setMessage(retryMessage ? "" : feedback);
    setFailed(retryMessage ? { slot: attempt.slot, message: retryMessage, opener: attempt.opener } : null);
    setSending(false);
    inFlight.current = false;
  }

  useEffect(() => {
    if (!login && returnFocus.current) {
      returnFocus.current.focus({preventScroll: true});
      returnFocus.current = null;
    }
    if (login?.phase === "browser") panel.current?.querySelector("button")?.focus({preventScroll: true});
  }, [login]);

  async function cancel() {
    const attempt = current.current;
    if (!attempt) return;
    let feedback = "";
    if (attempt.loginId && isOAuth(provider)) {
      if (inFlight.current) return;
      inFlight.current = true;
      setSending(true);
      try {
        const result = await actions.current.cancelSignIn(provider, attempt.slot, attempt.loginId);
        if (result?.in_flight) {
          feedback = `Sign-in cancelled. A previously started ${name} request may still finish, but no credentials will be saved.`;
        }
      } catch {
        inFlight.current = false;
        setSending(false);
        setMessage("Could not cancel sign-in. Try again.");
        return;
      }
    }
    finish(attempt, feedback);
  }

  useEffect(() => () => {
    const attempt = current.current;
    current.current = null;
    if (attempt?.loginId && isOAuth(provider)) {
      void actions.current.cancelSignIn(provider, attempt.slot, attempt.loginId).catch(() => {});
    }
  }, [provider]);

  async function start(opener: HTMLElement, account?: UsageAccount) {
    if (current.current) return;
    const free = account ?? usage.accounts.find(a => a.provider === provider && !a.connected);
    let attempt: Login = {slot: free?.slot ?? 0, phase: "starting", opener};
    current.current = attempt;
    setMessage(""); setFailed(null); setLogin(attempt);
    try {
      if (!free) attempt.slot = await actions.current.addAccount(provider);
      if (current.current !== attempt) return;
      if (!isOAuth(provider)) {
        attempt = {...attempt, phase: "key"};
      } else {
        const result = await actions.current.beginSignIn(provider, attempt.slot);
        if (current.current !== attempt) {
          if (result.login_id && result.status === "pending") {
            await actions.current.cancelSignIn(provider, attempt.slot, result.login_id);
          }
          return;
        }
        if (result.status === "unconfigured") {
          finish(attempt, `Sign-in unavailable. Lens has no OAuth registration for ${name}.`);
          return;
        }
        if (result.status === "complete") { finish(attempt, "Account connected."); return; }
        if (!result.login_id) throw new Error();
        attempt = {...attempt, loginId: result.login_id, phase: "browser"};
      }
      current.current = attempt;
      setLogin(attempt);
    } catch { finish(attempt, "Could not start sign-in. Try again."); }
  }

  useEffect(() => {
    if (!login || login.phase !== "browser" || !login.loginId || !isOAuth(provider)) return;
    const loginId = login.loginId;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const check = async () => {
      if (stopped || current.current !== login) return;
      if (!inFlight.current) {
        try {
          const result = await actions.current.completeSignIn(provider, login.slot, loginId);
          if (stopped || current.current !== login) return;
          if (result.status === "complete") { finish(login, "Account connected."); return; }
          if (result.status === "expired") {
            finish(login, "", "Sign-in timed out.");
            return;
          }
          if (result.status === "failed") {
            const summary = result.step && result.detail
              ? `Sign-in failed at ${result.step} (${result.detail}).`
              : (result.error || "Sign-in could not be completed.");
            finish(login, "", summary);
            return;
          }
        } catch {
          if (!stopped && current.current === login) {
            finish(login, "", "Could not check sign-in status.");
          }
          return;
        }
      }
      if (!stopped) timer = setTimeout(check, 2000);
    };
    timer = setTimeout(check, 1500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [login, provider]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = field.current, attempt = current.current;
    if (!attempt || !input?.value.trim() || inFlight.current) return;
    const value = input.value;
    input.value = "";
    inFlight.current = true;
    setSending(true); setMessage("");
    try {
      if (attempt.phase !== "key" || isOAuth(provider)) return;
      await actions.current.connectKey(provider, attempt.slot, value);
      finish(attempt, "Account connected.");
    } catch {
      if (current.current === attempt) setMessage("Could not connect this account. Check the details and try again.");
    } finally {
      if (current.current === attempt || current.current?.loginId === attempt.loginId) {
        inFlight.current = false; setSending(false);
      }
    }
  }

  const editor = login ? <div className="usage-login" ref={panel}>
    {login.phase === "key" ? <form onSubmit={submit} autoComplete="off">
      <label>{name} API key
        <input key={login.phase} autoFocus ref={field} type="password" required autoComplete="off"
          autoCapitalize="none" spellCheck={false} disabled={sending} /></label>
      <Button type="submit" size="xs" variant="outline" disabled={sending}>
        Connect account</Button>
      <Button type="button" size="xs" variant="ghost" onClick={() => void cancel()} disabled={sending}>Cancel</Button>
    </form> : <div className="usage-flex"><span role="status">{login.phase === "starting"
      ? "Starting sign-in…" : `Finish in the ${name} sign-in window. Waiting…`}</span>
      <Button type="button" size="xs" variant="ghost" onClick={() => void cancel()} disabled={sending}>Cancel</Button></div>}
    {message && <p role="status">{message}</p>}
  </div> : failed ? <div className="usage-login-result usage-flex" role="status">
    <span>{failed.message}</span>
    <Button type="button" size="xs" variant="outline"
      onClick={() => void start(failed.opener, { slot: failed.slot } as UsageAccount)}>Try again</Button>
    <Button type="button" size="xs" variant="ghost" onClick={() => setFailed(null)}>Close</Button>
  </div> : message ? <p className="usage-login-result" role="status">{message}</p> : null;
  return {start, editor, busy: !!login};
}

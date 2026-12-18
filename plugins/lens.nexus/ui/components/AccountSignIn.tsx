/**
 * Add a harness account, or sign an existing one in again, from Lens. Nexus
 * starts the harness's own login and Lens follows it: it opens the vendor
 * page in the browser, shows a device code, or opens a terminal tab running
 * Nexus's sign-in command, then polls until the login settles. The proxy is
 * one optional URL on the account and one optional override per agent.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, LogIn, Terminal } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { FormField } from "@/ui/design/patterns/forms";
import {
  ACCOUNTS_CHANGED,
  createNexusManagerClient,
  type AccountView,
  type IdentityProxyView,
  type LoginHarnessView,
  type LoginStatusResponse,
} from "../nexusManagerApi";
import {
  LOGIN_POLL_MS,
  displayLink,
  displayProxyUrl,
  isRemoteLensClient,
  isTerminalLoginState,
  parseProxyUrl,
  safeSignInArgv,
  sameHarness,
  withoutSecrets,
  type SignInHost,
} from "../accountSignIn";
import { HarnessMark } from "./HarnessMark";
import "./accountSignIn.css";

export type SignInTarget = Readonly<{
  /** Fix the harness (the agent's own). */
  harness?: string;
  /** Sign this account in again (re-sign-in). */
  account?: Pick<AccountView, "id" | "label" | "harness">;
  /** Suggest this agent for a new shared account without re-authenticating its current account. */
  preselectedAgentId?: string;
  /** Re-sign-in the account this agent uses for `harness`. */
  agentId?: string;
}>;

type Flow = LoginStatusResponse & { terminalOpened?: boolean };

function errorText(error: unknown): string {
  return withoutSecrets(error instanceof Error ? error.message : String(error)) || "Something went wrong.";
}

function useCopy(): [string | null, (key: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(key);
        window.setTimeout(() => setCopied((value) => (value === key ? null : value)), 1400);
      },
      () => {},
    );
  }, []);
  return [copied, copy];
}

/** "Proxy (optional)": one URL field, nothing more. */
export function ProxyField({
  value,
  onChange,
  error,
  disabled,
  hint,
  className,
  placeholder = "http://host:8080",
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  disabled?: boolean;
  hint?: ReactNode;
  className?: string;
  placeholder?: string;
}) {
  return (
    <FormField
      className={["nx-signin-field", className].filter(Boolean).join(" ")}
      label="Proxy (optional)"
      error={error ?? undefined}
    >
      <Input
        type="url"
        inputMode="url"
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {hint ? <span className="nx-signin-hint">{hint}</span> : null}
    </FormField>
  );
}

/** The Add account / Sign in again dialog. */
export function AccountSignInDialog({
  host,
  target = {},
  onClose,
  onSignedIn,
  onAssigned,
}: {
  host: SignInHost;
  target?: SignInTarget;
  onClose: () => void;
  onAssigned?: (agentIds: string[]) => void;
  onSignedIn?: (account: AccountView | null | undefined) => void;
}) {
  const remote = isRemoteLensClient();
  const client = useMemo(() => createNexusManagerClient(host.backend), [host.backend]);
  const [account, setAccount] = useState(target.account);
  const [lookingUp, setLookingUp] = useState(Boolean(!target.account && target.agentId && target.harness));
  const reSignIn = Boolean(account || target.agentId);
  const [harnesses, setHarnesses] = useState<LoginHarnessView[] | null>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [harness, setHarness] = useState("");
  const [label, setLabel] = useState("");
  const [proxy, setProxy] = useState("");
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [selected, setSelected] = useState(() => new Set(target.preselectedAgentId ? [target.preselectedAgentId] : []));
  const [assigning, setAssigning] = useState(false);
  const [assignmentError, setAssignmentError] = useState("");
  const [copied, copy] = useCopy();
  const live = useRef(true);
  const pending = useRef<string | null>(null);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (remote) return;
    let on = true;
    void client
      .loginHarnesses()
      .then((res) => {
        if (!on) return;
        const fixed = target.harness ?? account?.harness;
        const list = (Array.isArray(res?.harnesses) ? res.harnesses : []).filter(
          (h) => h && typeof h.harness === "string" && Array.isArray(h.modes) && h.modes.length,
        );
        const shown = fixed ? list.filter((h) => sameHarness(h.harness, fixed)) : list;
        setHarnesses(shown);
        setHarness((current) => current || shown[0]?.harness || "");
      })
      .catch((error) => on && setLoadError(errorText(error)));
    // Re-sign-in from an agent card: find the account it uses.
    if (!account && target.agentId && target.harness) {
      void client
        .listAccounts()
        .then((res) => {
          const used = res.accounts?.find(
            (a) => sameHarness(a.harness, target.harness) && a.attachedIdentities.some((i) => i.agentId === target.agentId),
          );
          if (on && used) setAccount(used);
        })
        .catch(() => {})
        .finally(() => on && setLookingUp(false));
    }
    return () => {
      on = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, remote]);

  const chosen = harnesses?.find((h) => h.harness === harness);
  const offersCode = Boolean(chosen?.modes.includes("device_code") && chosen.modes.length > 1);

  // Poll every 2s while pending; stop on a settled state or when the dialog closes.
  const loginId = flow?.loginId;
  const settled = isTerminalLoginState(flow?.state);
  useEffect(() => {
    if (!loginId || settled) return;
    let timer = 0;
    let on = true;
    const tick = () => {
      void client
        .loginStatus(loginId)
        .then((status) => {
          if (!on || !status) return;
          setFlow((prev) => (prev && prev.loginId === loginId ? { ...prev, ...status } : prev));
          if (isTerminalLoginState(status.state)) {
            pending.current = null;
            if (status.state === "succeeded") {
              window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
              onSignedIn?.(status.account);
            }
          } else timer = window.setTimeout(tick, LOGIN_POLL_MS);
        })
        .catch(() => {
          if (on) timer = window.setTimeout(tick, LOGIN_POLL_MS);
        });
    };
    timer = window.setTimeout(tick, LOGIN_POLL_MS);
    return () => {
      on = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, loginId, settled]);

  const cancelPending = useCallback(() => {
    const id = pending.current;
    pending.current = null;
    if (id) void client.loginCancel(id).catch(() => {});
  }, [client]);

  // Closing while a login is pending cancels it.
  useEffect(() => () => cancelPending(), [cancelPending]);

  const close = () => {
    if (assigning) return;
    cancelPending();
    onClose();
  };

  const start = async () => {
    const parsed = parseProxyUrl(proxy);
    if ("error" in parsed) {
      setProxyError(parsed.error);
      return;
    }
    if (!harness || lookingUp) return;
    setProxyError(null);
    setStartError(null);
    setStarting(true);
    try {
      const res = await client.loginStart({
        harness,
        ...(account ? { accountId: account.id } : label.trim() ? { label: label.trim() } : {}),
        ...(parsed.value ? { proxyUrl: parsed.value } : {}),
        ...(offersCode && deviceCode ? { preferDeviceCode: true } : {}),
      });
      if (!live.current) {
        if (res?.loginId) void client.loginCancel(res.loginId).catch(() => {});
        return;
      }
      if (!res?.loginId) throw new Error("Nexus did not start the sign-in.");
      pending.current = res.loginId;
      let terminalOpened: boolean | undefined;
      if (res.mode === "browser" && res.url) host.openUrl(res.url);
      if (res.mode === "terminal") {
        terminalOpened = safeSignInArgv(res.argv)
          ? host.openTerminal(res.loginId, res.argv, `Sign in · ${chosen?.label ?? res.harness}`)
          : false;
      }
      setFlow({ ...res, state: "pending", terminalOpened });
    } catch (error) {
      if (live.current) setStartError(errorText(error));
    } finally {
      if (live.current) setStarting(false);
    }
  };

  const retry = () => {
    setFlow(null);
    setStartError(null);
  };

  const harnessLabel = chosen?.label ?? (account ? account.harness : "");
  const title = reSignIn ? "Sign in again" : "Add account";
  let body: ReactNode;
  let footer: ReactNode;

  if (remote) {
    body = (
      <p className="nx-signin-lead" data-testid="nexus-signin-desktop-only">
        Sign in from your desktop Lens. Accounts can only be added on the machine that runs Nexus.
      </p>
    );
    footer = (
      <Button variant="outline" onClick={onClose}>
        Close
      </Button>
    );
  } else if (flow && flow.state === "succeeded") {
    const who = flow.expectedHandle || flow.account?.expectedHandle || flow.accountLabel || flow.account?.label;
    const agents = reSignIn ? [] : host.agentsForHarness?.(flow.harness) ?? [];
    const chosenAgents = agents.filter((agent) => selected.has(agent.id));
    const accountId = flow.account?.id || flow.accountId;
    const assign = async () => {
      if (assigning || !accountId || !chosenAgents.length) return;
      setAssigning(true);
      setAssignmentError("");
      const succeeded: string[] = [];
      const failed: string[] = [];
      for (const agent of chosenAgents) {
        try {
          await client.attachIdentityAccount(agent.id, accountId, true);
          succeeded.push(agent.id);
        } catch {
          failed.push(agent.name);
        }
      }
      if (succeeded.length) {
        window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
        onAssigned?.(succeeded);
      }
      if (!live.current) return;
      setAssigning(false);
      if (!failed.length) return onClose();
      setSelected(new Set(chosenAgents.filter((a) => !succeeded.includes(a.id)).map((a) => a.id)));
      setAssignmentError(`Couldn't switch ${failed.join(", ")}. Try again.`);
    };
    body = (
      <div className="nx-signin-form">
        <p className="nx-signin-result" role="status" data-state="succeeded">
          <Check size={16} aria-hidden="true" />
          {who ? `Signed in as ${withoutSecrets(who)}` : "Signed in"}
        </p>
        {agents.length && accountId ? (
          <div role="group" aria-label="Use this account for…" className="nx-signin-field">
            <strong>Use this account for…</strong>
            <p className="nx-signin-hint">Selected agents will switch from their current account. You can also assign this account later.</p>
            <div className="nx-signin-agents">
              {agents.map(({ id, name }) => (
                <label key={id} className="nx-signin-check">
                  <input type="checkbox" disabled={assigning} checked={selected.has(id)} onChange={() => {
                    const next = new Set(selected);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    setSelected(next);
                  }} />
                  {name}
                </label>
              ))}
            </div>
            {assignmentError && <p role="alert">{assignmentError}</p>}
          </div>
        ) : null}
      </div>
    );
    footer = chosenAgents.length && accountId ? (
      <>
        <Button variant="outline" disabled={assigning} onClick={onClose}>Skip</Button>
        <Button variant="primary" disabled={assigning} onClick={() => void assign()}>
          {assigning ? "Applying…" : "Use account"}
        </Button>
      </>
    ) : (
      <Button variant="primary" onClick={onClose}>Done</Button>
    );
  } else if (flow && settled) {
    const message =
      flow.state === "expired"
        ? "The sign-in timed out before it finished."
        : flow.state === "cancelled"
          ? "The sign-in was cancelled."
          : "The sign-in didn't finish.";
    body = (
      <div className="nx-signin-result" role="alert" data-state={flow.state}>
        <p>{message}</p>
        {flow.state === "failed" && flow.error ? <p className="nx-signin-hint">{withoutSecrets(flow.error)}</p> : null}
      </div>
    );
    footer = (
      <>
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" onClick={retry}>
          Try again
        </Button>
      </>
    );
  } else if (flow) {
    const cancelButton = (
      <Button variant="outline" onClick={close}>
        Cancel
      </Button>
    );
    if (flow.mode === "device_code") {
      body = (
        <div className="nx-signin-flow" data-mode="device_code">
          <p className="nx-signin-lead" role="status">
            Open the sign-in page and enter this code.
          </p>
          <div className="nx-signin-code" data-testid="nexus-signin-code">
            <code>{withoutSecrets(flow.userCode)}</code>
            <Button variant="outline" size="sm" onClick={() => copy("code", flow.userCode ?? "")}>
              {copied === "code" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copied === "code" ? "Copied" : "Copy code"}
            </Button>
          </div>
          {flow.url ? <p className="nx-signin-hint">{displayLink(flow.url)}</p> : null}
        </div>
      );
      footer = (
        <>
          {cancelButton}
          <Button variant="primary" disabled={!flow.url} onClick={() => flow.url && host.openUrl(flow.url)}>
            <ExternalLink size={14} aria-hidden="true" />
            Open sign-in page
          </Button>
        </>
      );
    } else if (flow.mode === "terminal") {
      const command = withoutSecrets(flow.commandDisplay ?? (flow.argv ?? []).join(" "));
      body = (
        <div className="nx-signin-flow" data-mode="terminal">
          <p className="nx-signin-lead" role="status">
            {flow.terminalOpened
              ? "Finish in the terminal tab…"
              : "Run this in a terminal on this machine, then finish there."}
          </p>
          <div className="nx-signin-code" data-variant="command">
            <Terminal size={14} aria-hidden="true" />
            <code>{command}</code>
            <Button variant="outline" size="sm" onClick={() => copy("command", command)}>
              {copied === "command" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copied === "command" ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      );
      footer = cancelButton;
    } else {
      body = (
        <div className="nx-signin-flow" data-mode="browser">
          <p className="nx-signin-lead" role="status">
            Finish signing in in your browser…
          </p>
          <p className="nx-signin-hint">
            {harnessLabel ? `${harnessLabel} opened its sign-in page.` : "The sign-in page opened."} Nothing you type
            there passes through Lens.
          </p>
        </div>
      );
      footer = (
        <>
          {cancelButton}
          <Button variant="outline" disabled={!flow.url} onClick={() => copy("link", flow.url ?? "")}>
            {copied === "link" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied === "link" ? "Copied" : "Copy link"}
          </Button>
        </>
      );
    }
  } else {
    body = (
      <form
        className="nx-signin-form"
        id="nx-signin-form"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
      >
        {account ? (
          <p className="nx-signin-lead nx-mgr-inline">
            <HarnessMark harness={account.harness} size={16} />
            {account.label}
          </p>
        ) : null}
        {harnesses === undefined && !loadError ? (
          <p className="nx-signin-hint" role="status">Checking which harnesses can sign in…</p>
        ) : loadError ? (
          <p className="nx-signin-hint" role="alert">{loadError}</p>
        ) : !harnesses?.length ? (
          <p className="nx-signin-hint">No harness on this machine can sign in from Lens.</p>
        ) : account ? null : (
          <FormField className="nx-signin-field" label="Harness">
            <Select
              aria-label="Harness"
              data-chevron="native"
              value={harness}
              disabled={starting || harnesses.length < 2}
              onChange={(event) => setHarness(event.currentTarget.value)}
            >
              {harnesses.map((h) => (
                <option key={h.harness} value={h.harness}>
                  {h.label || h.harness}
                </option>
              ))}
            </Select>
          </FormField>
        )}
        {!account && harnesses?.length ? (
          <FormField className="nx-signin-field" label="Name (optional)">
            <Input
              autoComplete="off"
              maxLength={64}
              placeholder={chosen ? `${chosen.label} · work` : "Work"}
              value={label}
              disabled={starting}
              onChange={(event) => setLabel(event.currentTarget.value)}
            />
          </FormField>
        ) : null}
        {harnesses?.length && !account ? (
          <ProxyField value={proxy} onChange={setProxy} error={proxyError} disabled={starting} />
        ) : null}
        {offersCode ? (
          <label className="nx-signin-check">
            <input type="checkbox" checked={deviceCode} disabled={starting} onChange={(e) => setDeviceCode(e.currentTarget.checked)} />
            Use a one-time code instead of opening the browser
          </label>
        ) : null}
        <p className="nx-signin-hint">
          {chosen?.defaultMode === "terminal" && !deviceCode
            ? `${chosen.label} signs in in a terminal tab.`
            : "You sign in on the provider's own page. Lens never sees your password or tokens."}
        </p>
        {startError ? (
          <p className="nx-signin-hint" role="alert">
            {startError}
          </p>
        ) : null}
      </form>
    );
    footer = (
      <>
        <Button variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" form="nx-signin-form" disabled={starting || !harness || lookingUp}>
          <LogIn size={14} aria-hidden="true" />
          {starting ? "Starting…" : "Sign in"}
        </Button>
      </>
    );
  }

  if (typeof document === "undefined") return null;
  return createPortal(
    <ModalDialog
      title={title}
      onClose={close}
      closeOnOverlayMouseDown={!flow || settled}
      overlayClassName="nx-modal-overlay"
      panelClassName="nx-modal-panel nx-signin-dialog"
      titlebarClassName="nx-modal-titlebar"
      footerClassName="nx-signin-actions"
      panelProps={{ "data-testid": "nexus-signin-dialog", "data-mode": flow?.mode, "data-state": flow?.state }}
      footer={footer}
    >
      {body}
    </ModalDialog>,
    document.body,
  );
}

/** One optional proxy override beside an agent's Account field. Shows the
 * route it uses when empty (the account's). Hidden when Nexus can't say. */
export function AgentProxyField({
  backend,
  agentId,
  className,
  onChanged,
}: {
  backend: SignInHost["backend"];
  agentId: string;
  className?: string;
  onChanged?: () => void;
}) {
  const client = useMemo(() => createNexusManagerClient(backend), [backend]);
  const [view, setView] = useState<IdentityProxyView | null>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    let on = true;
    void client
      .getIdentityProxy(agentId)
      .then((res) => {
        if (!on) return;
        const ok = res && typeof res === "object" && "effectiveProxyUrl" in res;
        setView(ok ? res : null);
        setDraft(ok ? displayProxyUrl(res.proxyUrl) : "");
      })
      .catch(() => on && setView(null));
    return () => {
      on = false;
    };
  }, [client, agentId]);
  useEffect(load, [load]);
  useEffect(() => {
    const reload = () => void load();
    window.addEventListener(ACCOUNTS_CHANGED, reload);
    return () => window.removeEventListener(ACCOUNTS_CHANGED, reload);
  }, [load]);
  if (!view) return null;
  const shown = displayProxyUrl(view.proxyUrl);
  const save = () => {
    if (draft.trim() === shown) return;
    const parsed = parseProxyUrl(draft);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setBusy(true);
    void client
      .setIdentityProxy(agentId, parsed.value)
      .then((res) => {
        const next = res && "effectiveProxyUrl" in res ? res : { ...view, proxyUrl: parsed.value };
        setView(next);
        setDraft(displayProxyUrl(next.proxyUrl));
        onChanged?.();
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };
  const effective = displayProxyUrl(view.effectiveProxyUrl);
  const hint = view.proxyUrl
    ? "This agent's own route."
    : effective
      ? `Uses the account's route: ${effective}`
      : "No proxy. Uses the account's route when it has one.";
  return (
    <form
      className={["nx-signin-agent-proxy", className].filter(Boolean).join(" ")}
      data-testid="nexus-agent-proxy"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) save();
      }}
    >
      <ProxyField
        value={draft}
        onChange={setDraft}
        error={error}
        disabled={busy}
        hint={hint}
        placeholder={!view.proxyUrl && effective ? effective : undefined}
      />
    </form>
  );
}

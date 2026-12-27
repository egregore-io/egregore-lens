/**
 * Sign in a harness account from Lens. Nexus starts the harness's OWN login
 * (vendor browser page, device code or its CLI in a terminal tab); Lens only
 * opens the link or the terminal and polls the result. Lens never sees,
 * stores, renders or logs a credential or token: every string shown passes
 * through `withoutSecrets`, sign-in links are never rendered with their query,
 * and proxy passwords are masked.
 */
import { humanErrorMessage } from "@/lib/humanErrors";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, createElectronTerminalProvider } from "@/ui/terminal/provider/electronTerminalProvider";
import { localShellsAvailable } from "@/ui/terminal/localShell";
import type { TerminalConnection, TerminalProvider } from "@/ui/terminal/provider/terminalProviderRegistry";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";
import { isRemoteMember } from "./model";
import type { NexusUi } from "./runtime";
import type { LoginState } from "./nexusManagerApi";

export const SIGNIN_TERMINAL_PROVIDER_ID = "lens.plugins.nexus.signin";
export const LOGIN_POLL_MS = 2_000;

/** What a sign-in needs from its host: links, terminals and the backend. */
export type SignInHost = Readonly<{
  backend: NexusUi["ctx"]["backend"];
  /** The Nexus Lens is connected to now, and its run; null while that is not known. */
  source(): string | null;
  agentsForHarness?(harness: string): { id: string; name: string }[];
  /** Opens a terminal tab that runs `argv`; false when this Lens cannot. */
  openTerminal(loginId: string, argv: readonly string[], title: string): boolean;
}>;

export function signInHostFromUi(ui: NexusUi): SignInHost | null {
  const ctx = ui?.ctx;
  if (!ctx?.backend) return null;
  return {
    backend: ctx.backend,
    source() {
      const status = ui.store?.getSnapshot()?.status;
      if (!status || ui.store.replacingPublishedAuthority) return null;
      const gen = status.sourceGeneration ?? ui.bridgeLive?.daemonBootId?.() ?? null;
      return JSON.stringify([status.gatewayUrl, gen]);
    },
    agentsForHarness(harness) {
      const agents = new Map<string, string>();
      for (const member of ui.store?.getSnapshot()?.members ?? []) {
        if (member.agentId && !isRemoteMember(member) && sameHarness(member.agent, harness))
          agents.set(member.agentId, member.name);
      }
      return Array.from(agents, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
    },
    openTerminal(loginId, argv, title) {
      // The tab runs in the person's own shell. Without one the window shows the command to copy.
      if (!ctx.terminal || !localShellsAvailable() || !safeSignInArgv(argv)) return false;
      ctx.terminal.open(signInTerminalBinding(loginId, argv, title), { title, placement: "tab" });
      return true;
    },
  };
}

export function isTerminalLoginState(state: LoginState | undefined): boolean {
  return state === "succeeded" || state === "failed" || state === "expired" || state === "cancelled";
}

/** Gateway mutations are local-operator only: the phone and paired devices
 * (the mobile web entry) cannot start a sign-in. */
export function isRemoteLensClient(): boolean {
  return typeof document !== "undefined" &&
    (document.documentElement.hasAttribute("data-lens-mobile") ||
      document.documentElement.hasAttribute("data-lens-phone"));
}

/** "antigravity" (sign-in id) and "agy" (agent harness) are the same harness. */
export function sameHarness(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (h: string | null | undefined) => {
    const v = (h ?? "").trim().toLowerCase();
    return v === "antigravity" ? "agy" : v;
  };
  return Boolean(norm(a)) && norm(a) === norm(b);
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+\S+/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g,
  /\b(?:access|refresh|id|auth|session)[_-]?token["'=:\s]+\S+/gi,
  /\b(?:password|passwd|secret|api[_-]?key)["'=:\s]+\S+/gi,
  /[A-Za-z0-9_+-]{32,}={0,2}/g,
];

/** Plain text safe to show: token-like runs and URL queries are hidden. */
export function withoutSecrets(text: string | null | undefined): string {
  let out = String(text ?? "");
  out = out.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, "$1");
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[hidden]");
  return out;
}

/** A sign-in link without its query or fragment (state, challenge…). */
export function displayLink(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return "";
  }
}

const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:", "socks4:"]);

/** The proxy URL to save: trimmed, null when empty, or an error to show. */
export function parseProxyUrl(raw: string): { value: string | null } | { error: string } {
  const value = raw.trim();
  if (!value) return { value: null };
  try {
    const url = new URL(value);
    if (PROXY_SCHEMES.has(url.protocol) && url.hostname) return { value };
  } catch {
    // fall through
  }
  return { error: "Enter a proxy URL such as http://host:8080" };
}

/** A proxy URL with any password masked. */
export function displayProxyUrl(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "•••";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return withoutSecrets(url);
  }
}

/** Only Nexus's own sign-in command may be typed into a terminal. */
export function safeSignInArgv(argv: readonly string[] | null | undefined): argv is readonly string[] {
  return Array.isArray(argv) && argv.length > 1 && argv.every((part) => typeof part === "string" && !/[\r\n\0]/.test(part)) &&
    /(?:^|\/)nexus$/.test(argv[0] ?? "");
}

export function shellQuote(argv: readonly string[]): string {
  return argv.map((part) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
}

function signInTerminalBinding(loginId: string, argv: readonly string[], title: string) {
  return {
    endpoint: {
      providerId: SIGNIN_TERMINAL_PROVIDER_ID,
      endpointId: `nexus-signin:${loginId}`,
      title,
      writable: true,
      resizePty: true,
      metadata: { argv: [...argv] },
    },
  };
}

const TYPED_KEY = "lens.nexus.signin.typed";

function typedOnce(endpointId: string): boolean {
  try {
    const seen = new Set<string>(JSON.parse(window.sessionStorage.getItem(TYPED_KEY) ?? "[]"));
    if (seen.has(endpointId)) return false;
    seen.add(endpointId);
    window.sessionStorage.setItem(TYPED_KEY, JSON.stringify([...seen].slice(-20)));
  } catch {
    // no storage: type it anyway
  }
  return true;
}

/** A fresh local shell tab that types Nexus's sign-in command once. The
 * harness's own CLI then asks for the login in that terminal. */
export function createSignInTerminalProvider(local: TerminalProvider = createElectronTerminalProvider()): TerminalProvider {
  return {
    async connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection> {
      const meta = endpoint.metadata as { argv?: unknown } | undefined;
      const argv = Array.isArray(meta?.argv) ? (meta.argv as string[]) : null;
      const connection = await local.connect({
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
        endpointId: endpoint.endpointId,
        title: endpoint.title,
        writable: true,
        resizePty: true,
      });
      return {
        ...connection,
        async start() {
          await connection.start?.();
          if (safeSignInArgv(argv) && typedOnce(endpoint.endpointId)) await connection.write(`${shellQuote(argv)}\r`);
        },
      };
    },
  };
}

/** What to say when Nexus refuses an account request. Its own words when they
 *  tell the person something, never a bare exit code or a method name. */
export function accountErrorText(error: unknown, fallback: string): string {
  const text = withoutSecrets(humanErrorMessage(error, fallback));
  if (/unsupported accountsV\d+ method/i.test(text)) return "This version of Nexus can't do this from Lens. Update Nexus and try again.";
  return /^plugin error: exit status/i.test(text) ? fallback : text;
}

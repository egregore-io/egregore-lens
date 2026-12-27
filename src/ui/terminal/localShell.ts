import type {
  SurfaceInstance,
  SurfaceOpenInput,
  TerminalPaneBinding,
} from "@/ui/workbench/protocol";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "./provider/electronTerminalProvider";

/**
 * The user's own shell: a real PTY from the Electron terminal host, rendered by the
 * same `TerminalPane` as agent terminals. The renderer names only the `user-shell` profile and
 * the folder; Lens main resolves the passwd login shell (`-l -i`, checked against
 * /etc/shells) and its allowlisted env (L1).
 *
 * Picker shells are keyed by folder. A session's Shell tab (story 3) instead uses the
 * exact session identity, independent of its starting cwd; only explicit Shell or Run
 * supplies that cwd, and its binding is reattach-only. The Main shell is the one folderless
 * endpoint. `operatorDrawer` is the wire name main checks for a managed Shell; it
 * predates Shell tabs and stays the IPC contract.
 */
export const LOCAL_SHELL_ENDPOINT_PREFIX = "local-shell";
export const LOCAL_SESSION_SHELL_ENDPOINT_PREFIX = "local-session-shell:";
export const LOCAL_SHELL_TITLE = "Shell";
/** The one Shell not tied to a session (Operator: "a main one can carry everything"). */
export const MAIN_SHELL_TITLE = "Main shell";

/** Whether to offer the person's own shell at all: what Lens main says this computer can do. An agent's
 * terminal is another thing and does not ask this. */
export const localShellsAvailable = (): boolean =>
  typeof window === "undefined" || window.lensElectron?.localShells !== false;

type LocalShellOptions = { operatorDrawer?: true; sessionKey?: string };

export function localShellTerminalBinding(
  cwd?: string | null,
  title: string = LOCAL_SHELL_TITLE,
  options: LocalShellOptions = {},
): TerminalPaneBinding {
  const sessionKey = options.operatorDrawer ? options.sessionKey : undefined;
  const folder = sessionKey ? null : cwd?.trim() || null;
  return {
    endpoint: {
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      endpointId: sessionKey
        ? `${LOCAL_SESSION_SHELL_ENDPOINT_PREFIX}${sessionKey}`
        : folder
          ? `${LOCAL_SHELL_ENDPOINT_PREFIX}:${folder}`
          : LOCAL_SHELL_ENDPOINT_PREFIX,
      title,
      writable: true,
      resizePty: true,
      ...(folder || options.operatorDrawer ? {
        metadata: {
          ...(folder ? { cwd: folder } : {}),
          ...(options.operatorDrawer ? { operatorDrawer: true } : {}),
        },
      } : {}),
    },
  };
}

/** Does this binding open the user's own local shell (not an agent's or a plugin's terminal)? */
export function isLocalShellBinding(binding: TerminalPaneBinding | undefined): boolean {
  return binding?.endpoint.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID;
}

/** Exact local session Shell projections are never durable layout state. */
export function localSessionShellKey(binding: TerminalPaneBinding | undefined): string | undefined {
  const endpointId = binding?.endpoint.endpointId;
  if (isLocalShellBinding(binding) && endpointId?.startsWith(LOCAL_SESSION_SHELL_ENDPOINT_PREFIX)) {
    return endpointId.slice(LOCAL_SESSION_SHELL_ENDPOINT_PREFIX.length) || undefined;
  }
  return undefined;
}

/** The drawer displays the runtime ID, never the namespaced endpoint string. */
export function localOperatorShellSessionId(binding: TerminalPaneBinding | undefined): string | undefined {
  const key = localSessionShellKey(binding);
  if (!key) return;
  try {
    const tuple: unknown = JSON.parse(decodeURIComponent(key));
    if (!Array.isArray(tuple) || !tuple.every((part) => typeof part === "string")) return;
    if (tuple[0] === "native" && tuple.length === 2) return tuple[1] || undefined;
    if (tuple[0] === "linked" && tuple.length === 5) return tuple[4] || undefined;
  } catch {
    return undefined;
  }
}

export function isLocalShellSurface(surface: SurfaceInstance | undefined): boolean {
  const endpoint = surface?.terminalBinding?.endpoint;
  if (surface?.kind !== "terminal" || !endpoint) return false;
  return (
    endpoint.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID &&
    (endpoint.endpointId === LOCAL_SHELL_ENDPOINT_PREFIX ||
      endpoint.endpointId.startsWith(`${LOCAL_SHELL_ENDPOINT_PREFIX}:`) ||
      endpoint.endpointId.startsWith(LOCAL_SESSION_SHELL_ENDPOINT_PREFIX))
  );
}

export function localShellOpenInput(
  options: LocalShellOptions & { cwd?: string | null; title?: string } = {},
): SurfaceOpenInput {
  const title = options.title ?? LOCAL_SHELL_TITLE;
  return {
    kind: "terminal",
    title,
    regionAffinity: options.operatorDrawer ? "bottom" : "right",
    terminalBinding: localShellTerminalBinding(options.cwd, title, options),
  };
}

/**
 * The Main shell tab (story 3): one per window, not tied to a session, on the folderless
 * local endpoint. `cwd` is only where it starts the first time; reopening jumps to it.
 */
export function mainShellOpenInput(cwd?: string | null): SurfaceOpenInput {
  const folder = cwd?.trim() || null;
  return {
    kind: "terminal",
    title: MAIN_SHELL_TITLE,
    terminalBinding: {
      endpoint: {
        providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
        endpointId: LOCAL_SHELL_ENDPOINT_PREFIX,
        title: MAIN_SHELL_TITLE,
        writable: true,
        resizePty: true,
        metadata: { ...(folder ? { cwd: folder } : {}), operatorDrawer: true },
      },
    },
  };
}

/** A session's Shell tab ("Sender · Shell"): the exact session endpoint, reattach-only. */
export function sessionShellOpenInput(sessionKey: string, title: string = LOCAL_SHELL_TITLE): SurfaceOpenInput {
  return {
    kind: "terminal",
    title,
    terminalBinding: localShellTerminalBinding(undefined, title, { operatorDrawer: true, sessionKey }),
  };
}

/** Is this the Main shell's binding? */
export function isMainShellBinding(binding: TerminalPaneBinding | undefined): boolean {
  return isLocalShellBinding(binding) && binding?.endpoint.endpointId === LOCAL_SHELL_ENDPOINT_PREFIX;
}

/** Restamp a picker's terminal open input with the project folder's shell endpoint. */
export function withLocalShellCwd(
  input: SurfaceOpenInput,
  cwd: string | null,
): SurfaceOpenInput {
  const endpoint = input.terminalBinding?.endpoint;
  if (
    input.kind !== "terminal" ||
    !endpoint ||
    endpoint.providerId !== LOCAL_ELECTRON_TERMINAL_PROVIDER_ID
  ) {
    return input;
  }
  const title = endpoint.title ?? input.title ?? LOCAL_SHELL_TITLE;
  return { ...input, terminalBinding: localShellTerminalBinding(cwd, title) };
}

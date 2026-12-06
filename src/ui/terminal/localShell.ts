import type {
  SurfaceInstance,
  SurfaceOpenInput,
  TerminalPaneBinding,
} from "@/ui/workbench/protocol";
import { LOCAL_ELECTRON_TERMINAL_PROVIDER_ID } from "./provider/electronTerminalProvider";

/**
 * The user's own shell (T-970): a real PTY from the Electron terminal host, rendered by the
 * same `TerminalPane` as agent terminals. The renderer names only the `user-shell` profile and
 * the folder; Lens main resolves the passwd login shell (`-l -i`, checked against
 * /etc/shells) and its allowlisted env (T-975 L1).
 *
 * Standalone shells are keyed by folder. An agent-session drawer shell
 * instead uses the exact session identity, independent of its starting cwd.
 * Only explicit Shell or Run supplies that cwd; the drawer binding is reattach-only.
 */
export const LOCAL_SHELL_ENDPOINT_PREFIX = "local-shell";
export const LOCAL_SESSION_SHELL_ENDPOINT_PREFIX = "local-session-shell:";
export const LOCAL_SHELL_TITLE = "Shell";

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

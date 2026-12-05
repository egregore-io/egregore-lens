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
 * /etc/shells) and its allowlisted env (T-975 L1). `metadata.cwd` is the project folder when
 * one is known, else main starts the shell in the home folder.
 *
 * Standalone shells are keyed by folder. An agent-session drawer shell
 * instead uses the exact session identity, independent of its starting cwd.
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
  const folder = cwd?.trim() || null;
  return {
    endpoint: {
      providerId: LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
      endpointId: options.operatorDrawer && options.sessionKey
        ? `${LOCAL_SESSION_SHELL_ENDPOINT_PREFIX}${options.sessionKey}`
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

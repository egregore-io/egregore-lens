// The frozen frontend plugin contract (§2 of plugin-contracts-v1.md) as a
// local type module. SUPERSEDED BY `@lens/plugin` when dean's types land —
// the shapes here are verbatim from the settled contract, so the swap is an
// import-path change only. No implementation lives here: nexus consumes
// these types; the host implements them.
import type { ComponentType } from "react";
import type { PluginInteropAPI } from "@lens/plugin";
import type { ChatPaneBinding, ChatPlaneContract } from "@/plugin/chat-plane";
import type { TerminalPlaneContract } from "@/plugin/terminal-plane";
import type { ContextScopeBinding } from "@/ui/workbench/protocol/contextScopeBinding";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import type { SurfaceUpdateOptions } from "@/ui/workbench/protocol";
import type { ExtensionHeaderControlsProps } from "@/ports/extensions/ExtensionPort";
import type { PersistedActionItem } from "@/runtime/types/projects";

export type {
  ChatPlaneContract,
  ChatQueueAddOnCapability,
  ChatPaneBinding,
  ChatPaneBindingResolver,
  ChatPlaneMessage,
  ChatPlaneStreamRow,
  ResolvedChatPaneBinding,
} from "@/plugin/chat-plane";

export type Params = Record<string, unknown>;
export type Unsubscribe = (() => void) & { ready?: Promise<void> };

export type Capability =
  | "storage"
  | "events:session"
  | "events:turn"
  | "events:nav"
  | "events:fleet"
  | "events:terminal"
  | "events:pact"
  | "events:session-stream"
  | "events:runtime-snapshot"
  | "network:localhost"
  | "network:internet"
  | "sidecar"
  | "bus:transport"
  | "agent:tools"
  | "agent:scaffolds"
  | "kernel:chat-plane"
  | "kernel:sessions:read"
  | "kernel:terminal"
  | `plugin:${string}:open`;

export type SurfaceRenderProps = {
  params: Params;
  chatBinding?: ChatPaneBinding;
  /** C16 read-only pane context, forwarded one-way from the pane (see core
   * SurfaceRenderProps). Display/annotation only; never written back. */
  paneContextBinding?: PaneContextBinding;
  /** C17 read-only execution/read context, forwarded one-way from the pane. */
  contextScopeBinding?: ContextScopeBinding;
  updateParams: (params: Params, options?: SurfaceUpdateOptions) => void;
  active: boolean;
};
export type SurfaceRender = ComponentType<SurfaceRenderProps>;
export type SurfaceHeaderControls = ComponentType<ExtensionHeaderControlsProps>;
export type SurfaceBindOptions = {
  HeaderRightControls?: SurfaceHeaderControls;
};
export type RailRender = ComponentType<Record<string, never>>;
export type CommandRun = () => void | Promise<void>;
export type ProjectIntegrationRenderProps = {
  mode: "summary" | "expanded";
  projectId: string;
  runtimeLinks: readonly Readonly<{
    id: string;
    project_id: string;
    kind: string;
    target_id: string;
    role: string;
    created_at: number;
    updated_at: number;
    metadata: Record<string, unknown>;
  }>[];
  selectedId: string | null;
  onSelect(id: string): void;
};
export type ProjectIntegrationBinding = {
  Render: ComponentType<ProjectIntegrationRenderProps>;
  actionItems?: {
    getSnapshot(): readonly PersistedActionItem[];
    subscribe(listener: () => void): () => void;
    refresh(): Promise<readonly PersistedActionItem[]>;
  };
  open(input: { projectId: string; selectedId: string | null }): {
    extensionId: string;
    surfaceId: string;
    params: Record<string, string>;
  };
  sessionProvenance?(sessionIds: readonly string[]): ReadonlySet<string>;
};

export type EventStream =
  "session" | "turn" | "nav" | "fleet" | "terminal" | "pact" | "session-stream" | "runtime-snapshot";

export interface PluginStorage {
  has(key: string): boolean;
  get<T = unknown>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): readonly string[];
  clear(): Promise<void>;
}

export interface PluginContext {
  plugins: PluginInteropAPI;
  manifest: Readonly<{ id: string; name: string; version: string }>;
  surfaces: {
    bind(id: string, render: SurfaceRender, options?: SurfaceBindOptions): void;
  };
  rail: { bind(id: string, render: RailRender): void };
  commands: { bind(id: string, run: CommandRun): void };
  projectIntegrations: {
    bind(id: string, contribution: ProjectIntegrationBinding): void;
  };
  nav: {
    openSurface(
      id: string,
      params?: Params,
      placement?: {
        title?: string;
        chatBinding?: ChatPaneBinding;
        placement?: "tab" | "split";
      },
      paneContextBinding?: PaneContextBinding,
    ): void;
  };
  backend: { invoke<T>(verb: string, args?: object): Promise<T> };
  storage: PluginStorage;
  events: {
    on<E>(stream: EventStream, handler: (event: E) => void): Unsubscribe;
  };
  fail: (action: string, error: unknown) => void;
  chatPlane?: ChatPlaneContract;
  terminal?: TerminalPlaneContract;
}

export interface LensPlugin {
  activate(ctx: PluginContext): void | Promise<void>;
  deactivate?(): void | Promise<void>;
}

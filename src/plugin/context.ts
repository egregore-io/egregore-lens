/**
 * PluginContext (`ctx`) — the ONLY door to the kernel. Source: contract §2.
 * Nothing else is importable by a plugin. Every member is either always
 * present (manifest/nav/fail/bind surfaces) or capability-gated (storage/
 * events/chatPlane/sessions). The bind APIs take a manifest-declared id and a
 * renderer/command body; existence comes from the manifest, behaviour is bound
 * here, and the gate cross-checks BOTH directions at activation (declared↔bound).
 *
 * Enforcement note: nav "own surfaces only" + backend auto-namespace are
 * runtime-enforced by the kernel impl (P1-8) and the gate (P1-6). A generic
 * `PluginContext<TSelf>` that makes those inexpressible at the type level is a
 * possible strengthening for P1-8; revision 1 ships the faithful non-generic shape
 * (matches the contract signature exactly).
 */
import type { ComponentType } from "react";
import type {
  ExtensionHeaderControlsProps,
  SurfaceHeaderFactory,
} from "@/ports/extensions/ExtensionPort";
import type { PluginManifest } from "./manifest";
import type { PluginStorage } from "./storage";
import type { PluginEvents } from "./events";
import type { PluginLanes } from "./runtime/pluginLanes";
import type { PluginBackendInvoke } from "./backend";
import type {
  ChatPaneBinding,
  ChatPlaneContract,
  SessionReads,
} from "./chat-plane";
import type { HandedFile } from "./handedFiles";
import type { ContextScopeBinding } from "@/ui/workbench/protocol/contextScopeBinding";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import type { ScopedReferenceProvider } from "@/ui/features/references/references";
import type { PeekOwner } from "@/ui/features/references/peekProtocol";
import type { SeatedFileEditorProps } from "@/ui/features/explorer/fileEditorRegistry";
import type { RegionId, SurfaceUpdateOptions } from "@/ui/workbench/protocol";
import type { TerminalPlaneContract } from "./terminal-plane";
import type { EditorPlaneContract } from "./editor-plane";
import type { ProjectIntegrationBinding } from "@/ports";
import type { PluginInteropAPI } from "./interopTypes";
import type { AgentHealthSource, WaitingAgentSource } from "@/ports/attention";
import type { PaletteItemSource } from "@/ports/palette";
import type { PanePickerSource } from "@/ui/workbench/protocol/panePickerSource";

/** Surface params — the restorable identity keys declared in the manifest. */
export type Params = Readonly<Record<string, unknown>>;

/** Props every surface renderer receives (revision 1 minimal; aligned with builtins in P1-7). */
export interface SurfaceRenderProps {
  /** Exact workbench pane / surface instance id for correlating header descriptors and controls. */
  surfaceInstanceId?: string;
  /** Current surface params (only manifest-declared `restorableParams` survive). */
  params: Params;
  /** Resolver-owned chat identity for surfaces opened as chat panes. */
  chatBinding?: ChatPaneBinding;
  /** C16 descriptive pane context (subject/purpose/scope/origin), forwarded
   * read-only from the pane for display/annotation. One-way input only: plugins
   * consume it, never write it back; core never routes/dedupes/gates on it. */
  paneContextBinding?: PaneContextBinding;
  /** C17 execution/read context, forwarded read-only from the pane. Plugins may
   * use it to choose what to read, but cannot write it back through props. */
  contextScopeBinding?: ContextScopeBinding;
  /** Update the surface's params (routes through canonical nav). */
  updateParams(next: Params, options?: SurfaceUpdateOptions): void;
  /** Close this surface/tab through the workbench layout contract (optional in standalone harnesses). */
  close?: () => void;
  /**
   * Whether this surface is the active surface of its region (the active main
   * surface, for a main-slot surface). Threaded from `WorkbenchPane.active`
   * through the manifest bridge so plugins can gate surface-scoped chrome (e.g.
   * header contributions) on active-ness — inactive surfaces stay mounted.
   */
  active: boolean;
  /**
   * True when the surface is seated in the main workspace region (not docked
   * in a side rail, floating window, or native popout). Lets surfaces adapt
   * their internal layout when their contextual left rail is active.
   */
  inMain?: boolean;
  /** A file the person opened in this surface (`contributes.fileEditors` with a `surface`). `take` gives it once. */
  handedFile?: HandedFile;
}

/** Props every rail-section renderer receives (revision 1 minimal). */
export interface RailRenderProps {
  /** Active surface params when rendered as a takeover rail for a surface. */
  params?: Params;
}

/** A surface renderer — plain React component receiving `SurfaceRenderProps`. */
export type SurfaceRender = ComponentType<SurfaceRenderProps>;

/** Header controls seated by the workbench header contract. */
export type SurfaceHeaderControls = ComponentType<ExtensionHeaderControlsProps>;

/** Optional chrome contributions bound alongside a manifest-declared surface. */
export type SurfaceBindOptions = {
  /**
   * Right-zone controls for the active main surface. The manifest surface must
   * declare `headerRightControls: true`; the header adapter forwards the
   * standard extension header props.
   */
  HeaderRightControls?: SurfaceHeaderControls;
  /**
   * Header descriptor factory (C36). The manifest surface must declare
   * `"header": "descriptor"`; the host invokes the factory from a committed
   * effect once per pane instance and params generation and renders the
   * bounded descriptor through the H0 title seat.
   */
  header?: SurfaceHeaderFactory;
};

/** A rail-section renderer. */
export type RailRender = ComponentType<RailRenderProps>;

/** A Files `fileEditors` seat renderer. */
export type FileEditorRender = ComponentType<SeatedFileEditorProps>;

/** A palette command body. `args` carries command invocation params. */
export type CommandRun = (args?: Params) => void | Promise<void>;

/** Canonical-nav surface. Own surfaces only; cross-plugin opens need a declared
 *  `plugin:<id>:open` capability and use the SAME call (the kernel checks it). */
export type PluginNavSurfacePlacement = Readonly<{
  title?: string;
  chatBinding?: ChatPaneBinding;
  placement?: "tab" | "split";
  /** When true, move an already-open surface for the same chatBinding/session
   *  into this surface's target region instead of focusing in place or
   *  opening a duplicate. */
  moveToRegion?: boolean;
  floating?: boolean;
  regionAffinity?: RegionId;
  /** "Open as tab in main". The open goes the usual way but tabs
   *  in beside main's one thing instead of replacing it (a deliberate tab);
   *  a thing already open elsewhere joins main as a tab. */
  asTab?: boolean;
}>;

export interface PluginNav {
  openSettings?(id: string, section?: string): boolean;
  openSurface(
    id: string,
    params?: Params,
    placement?: PluginNavSurfacePlacement,
    paneContextBinding?: PaneContextBinding,
  ): void;
}

/** Per-plane bind APIs. The id MUST be manifest-declared; binding an undeclared
 *  id is a gate error, as is leaving a declared surface/rail unbound. */
export interface PluginContext {
  readonly nexus?: ReturnType<typeof import("./lensTransport").nexusObjects>;
  /** The validated, readonly manifest for this plugin (resolve-from-source truth). */
  readonly manifest: Readonly<PluginManifest>;

  /** Bind renderers/behaviour to manifest-declared contribution ids. */
  surfaces: {
    bind(id: string, render: SurfaceRender, options?: SurfaceBindOptions): void;
  };
  rail: { bind(id: string, render: RailRender): void };
  commands: { bind(id: string, run: CommandRun): void };
  projectIntegrations: {
    bind(id: string, contribution: ProjectIntegrationBinding): void;
  };
  /**
   * The owner of a declared `contributes.referenceKinds` entry: what a token
   * resolves to in one surface's scope, and the params its declared surface
   * opens with once the owner confirms the same identity on click.
   */
  references: {
    bind(id: string, owner: ScopedReferenceProvider): void;
  };
  /**
   * Shared peek protocol binding for manifest-declared `contributes.peeks`
   * entries (especially components without a text reference grammar).
   */
  peeks?: {
    bind(id: string, owner: PeekOwner): void;
  };
  /** Bind a viewer/editor component to a manifest-declared `contributes.fileEditors` id. */
  fileEditors?: {
    bind(id: string, render: FileEditorRender): void;
  };

  /** Canonical nav only — self-realization is not expressible. */
  nav: PluginNav;

  /** Backend invoke; namespace is implicit + unforgeable (auto-prefixed). */
  backend: PluginBackendInvoke;

  /** Host-authorized discovery/invocation and manifest-declared frontend bindings. */
  plugins: PluginInteropAPI;

  /** Scoped persistent KV (present iff capability `"storage"` declared). */
  storage?: PluginStorage;

  /** Typed event streams (present iff a matching `events:<stream>` declared). */
  events?: PluginEvents;

  /** The Lens event bus: present iff the manifest declares `lanes` or `laneUses`. */
  lanes?: PluginLanes;

  /** Publish pending hook offers (capability `events:hook-requests`). */
  waitingAgentRequests?: {
    bind(source: WaitingAgentSource): void;
    /** Agents that need the person to fix their state (setup screen, unreachable). */
    bindHealth?(source: AgentHealthSource): void;
  };

  /** Contribute dynamic searchable items (people, channels, etc.) to Ctrl/Cmd+K. */
  paletteItems?: {
    bind(source: PaletteItemSource): void;
  };

  /**
   * What an entry of `contributes.panePicker` with `"live": true` says on the
   * page "New pane": its first rows, a number, and what it finds for a text.
   */
  panePicker?: {
    bind(id: string, source: PanePickerSource): void;
  };

  /** House failure channel — the ONLY sanctioned error surface. */
  fail: (action: string, error: unknown) => void;

  /** Render conversations through the chat plane (capability `kernel:chat-plane`). */
  chatPlane?: ChatPlaneContract;

  /** Typed reads over sessions/PACT projections (capability `kernel:sessions:read`). */
  sessions?: SessionReads;

  /** Open/register terminal panes over the terminal plane (capability `kernel:terminal`). */
  terminal?: TerminalPlaneContract;

  /** Open/mount in-memory documents over the editor plane (capability `kernel:editor-plane`). */
  editorPlane?: EditorPlaneContract;
}

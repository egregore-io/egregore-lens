/**
 * @lens/plugin — the single dev-facing import for Lens plugins. Source: the
 * frozen contract at `internal/design/plugin-contracts-v1.md`. Versioned with
 * the kernel major; changing this barrel is a versioned kernel-API change.
 *
 * Types, frozen constants and pure presentation primitives only (no ctx,
 * state or grant). No runtime ctx/host impl here (those land in P1-7/P1-8).
 * A plugin author writes:
 *
 *   import type { LensPlugin, PluginContext } from "@lens/plugin";
 *   const plugin: LensPlugin = { activate(ctx) { ctx.surfaces.bind("nexus", View); } };
 *   export default plugin;
 */
export type {
  Capability,
  FixedCapability,
} from "./capabilities";
export {
  PLUGIN_CAPABILITIES,
  isCapability,
  isFixedCapability,
  isPluginOpenCapability,
} from "./capabilities";

export type {
  PluginId,
  PluginSlot,
  PluginChrome,
  SurfaceHeaderInset,
  RailBehavior,
  RegionClaim,
  ActivationEvent,
  PluginRailContribution,
  PluginCommandContribution,
  PluginAgentToolContribution,
  PluginAgentToolEffect,
  PluginFileEditorContribution,
  PluginPanePickerContribution,
  PluginSettingContribution,
  PluginSurfaceContribution,
  MainPluginSurfaceContribution,
  OtherPluginSurfaceContribution,
  PluginContributes,
  SidecarRestartPolicy,
  SidecarHealthCheck,
  PluginSidecarDeclaration,
  PluginBackendDeclaration,
  RawPluginManifest,
  PluginManifest,
} from "./manifest";
export { AGENT_TOOL_EFFECTS, PLUGIN_ID_PATTERN, agentToolWireName, pluginNamespace } from "./manifest";

export type { PluginStorage } from "./storage";
export type { PluginEvents, EventStreamName, Unsubscribe } from "./events";
export type {
  PluginBackendInvoke,
  BackendInvokeArgs,
  BackendInvokeOptions,
  BackendVerb,
} from "./backend";
export type {
  ChatPaneBinding,
  ChatPaneBindingResolver,
  ChatPlaneBuildConversationInput,
  ChatPlaneContract,
  ChatPlaneCustomAddOn,
  ChatPlaneMessage,
  ChatPlaneStreamRow,
  ResolvedChatPaneBinding,
  SessionReads,
} from "./chat-plane";

export type {
  PluginContext,
  PluginNav,
  Params,
  SurfaceRenderProps,
  SurfaceBindOptions,
  SurfaceHeaderControls,
  RailRenderProps,
  SurfaceRender,
  RailRender,
  FileEditorRender,
  CommandRun,
} from "./context";

export type {
  BinaryEditSession,
  SeatedFileEditorCapability,
  SeatedFileEditorComponent,
  SeatedFileEditorProps,
  SeatedFileEditorRegistration,
  SeatedFileEditorStatus,
  SeatedFileEditorValidationError,
  SeatedFileEditorValidationResult,
} from "@/ui/features/explorer/fileEditorRegistry";

export type { LensPlugin } from "./plugin";

export type {
  PaletteItem,
  PaletteItemKind,
  PaletteItemSource,
  PaletteItemTone,
} from "@/ports/palette";

// C36 surface header descriptor seat (`SurfaceBindOptions.header`).
export type {
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
  SurfaceHeaderGlyphId,
  SurfaceHeaderHandle,
  SurfaceHeaderInstance,
  SurfaceHeaderStatusTone,
} from "@/ports/extensions/ExtensionPort";

// Shared presentation primitives (pure rendering, no ctx, state or grant).
export { Identicon, identiconMark, identiconSeed } from "./presentation/identicon";
export type { IdenticonMark } from "./presentation/identicon";
export { PluginInteropError } from "./interopError";
export type { PluginInteropErrorCode } from "./interopError";
export type {
  InteropJson, InteropValueSchema, PluginInteropAPI, PluginInteropRequest,
  PluginInteropHandler, PluginInteropDeclaration, PluginInteropExport,
  PluginInteropOperation, PluginInteropDependency, PluginInteropCatalogEntry,
  PluginInteropCatalogPage,
} from "./interopTypes";

// C42 Editor Plane public types and frozen limits (no Editor component or CodeMirror types).
export { EDITOR_LIMITS, MARK_TONES } from "@/ui/features/editor/core/types";
export type {
  AcknowledgeSavedResult,
  C39AnchorResult,
  C39FileRange,
  ContextContributedItem,
  ContextContributionRequest,
  ContributeContextItems,
  DisposeResult,
  DocumentPhase,
  EditorChangeNotice,
  EditorCommandId,
  EditorCursor,
  EditorDocumentEvent,
  EditorDocumentHandle,
  EditorDocumentId,
  EditorDocumentInput,
  EditorDocumentSelection,
  EditorDocumentState,
  EditorKeyAction,
  EditorLanguage,
  EditorMark,
  EditorMarkAction,
  EditorMenuAction,
  EditorMenuItem,
  EditorPlaneContract,
  EditorPlaneFacilities,
  EditorPlaneOpenResult,
  EditorPresentation,
  EditorRange,
  EditorSaveRequest,
  EditorTextCommand,
  EditorViewProps,
  FacilityStatus,
  FlushResult,
  FrozenAnchor,
  LensEditorComponent,
  LineBreakKind,
  MarkTone,
  ReplaceRangeRequest,
  ReplaceRangeResult,
  RunCommandResult,
  SetMarksResult,
  TrackedRange,
  TrackRangeResult,
} from "./editor-plane";

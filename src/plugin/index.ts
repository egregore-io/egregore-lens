/**
 * @lens/plugin — the single dev-facing import for Lens plugins. Source: the
 * frozen contract at the design notes. Versioned with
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
  SurfaceSeat,
  RegionClaim,
  ActivationEvent,
  PluginRailContribution,
  PluginCommandContribution,
  PluginAgentToolContribution,
  PluginAgentToolEffect,
  PluginFileEditorContribution,
  PluginFileEditorWholeScreenDeclaration,
  PluginPanePickerContribution,
  PluginSettingContribution,
  PluginSurfaceContribution,
  PluginSurfaceWholeScreenDeclaration,
  PluginWholeScreenLeftTabDeclaration,
  PluginWholeScreenRightTabDeclaration,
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

export type { HandedFile } from "./handedFiles";
export type { WorkspaceFileReadResult } from "@/lib/types";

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

export type {
  LensPlugin, ManagedPlugin, PluginActivity, PluginDisposer, PluginFactory,
  PluginHealth, PluginLibraries, PluginLifecycle, PluginLifetime, PluginStopReason,
} from "./plugin";

export type {
  PaletteItem,
  PaletteItemKind,
  PaletteItemSource,
  PaletteItemTone,
} from "@/ports/palette";

export type {
  PanePickerFacts,
  PanePickerPlace,
  PanePickerRow,
  PanePickerSource,
  PanePickerTarget,
} from "@/ui/workbench/protocol/panePickerSource";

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
export {
  Button,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  DockEditor,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  FormField,
  IconButton,
  Input,
  ModalDialog,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ProjectLandscape,
  ProjectWidgetManagerContext,
  Select,
  StatusBadge,
  Textarea,
  ThemeScope,
  isImeComposing,
  shouldSubmitComposerKey,
  useOnScreen,
  usePhoneLayout,
  useProjectWidgetSlots,
  useThemeScopeProps,
} from "./design";
export type { StatusBadgeTone } from "./design";

// Shared settings-page row primitives for plugin settings surfaces.
export {
  ColourField,
  InnerHead,
  NumberField,
  OneOf,
  OnOff,
  RowButton,
  RowGroup,
  RowTabs,
  SaveLine,
  SettingLine,
  StateWord,
  TextField,
  useSettingsLook,
} from "@/ui/design/patterns/settingRows";
export type { Choice, RowWords, SettingsLook } from "@/ui/design/patterns/settingRows";

// Shared @mention module for plugin fields.
export {
  MentionButton,
  MentionChip,
  MentionDisplay,
  MentionField,
  MentionText,
  applyLiveMentionNames,
  insertMention,
  isMentioned,
  mentionMatches,
  mentionQueryAt,
  mentionSpans,
  mentionedIn,
  useCommentMentions,
  withMentionOwner,
  withOwnerLead,
} from "@/ui/features/mentions";
export type {
  CommentMentionControl,
  MentionButtonProps,
  MentionCandidate,
  MentionFieldElement,
  MentionFieldHandle,
  MentionFieldProps,
  MentionKindProvider,
  MentionReach,
  StoredMention,
} from "@/ui/features/mentions";
// A discussion in a plugin: what was said, and the box to write in. A plugin says what it is about and draws none itself.
export { DiscussionBox, DiscussionEntries, saveComment, useDiscussionDraft } from "@/ui/features/comments/Discussion";
export type { DiscussionDraft, DiscussionFeature } from "@/ui/features/comments/Discussion";
export { PluginInteropError } from "./interopError";
export type { PluginInteropErrorCode } from "./interopError";

// Whole-screen surface rail & right-panel slots — same primitives Lens uses itself.
export {
  MAX_WHOLE_SCREEN_LEFT_TABS,
  MAX_WHOLE_SCREEN_RIGHT_TABS,
  WholeScreenLeftTab,
  WholeScreenRightTab,
  WindowList,
  WindowSide,
  canTakeWholeScreen,
  useListInRail,
  useSideInRail,
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
} from "@/ui/workbench/wholeScreen";
export type {
  WholeScreenLeftTabSpec,
  WholeScreenRightState,
  WholeScreenRightTabSpec,
} from "@/ui/workbench/wholeScreen";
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

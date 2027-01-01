#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const schemaPath = path.join(
  repoRoot,
  "src/plugin/schema/lens-plugin-manifest.schema.json",
);
const gatePath = path.join(
  repoRoot,
  "src/plugin/schema/lens-plugin-gate.json",
);
const tsOut = path.join(repoRoot, "src/plugin/schema/generated.ts");
const pyOut = path.join(
  repoRoot,
  "src-tauri/src-python/lens/plugin/generated_schema.py",
);

const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
const gate = JSON.parse(fs.readFileSync(gatePath, "utf8"));
const defs = schema.$defs;

const json = (value) => JSON.stringify(value, null, 2);
const q = (value) => JSON.stringify(value);

function enumValues(name) {
  return defs[name].enum;
}

function fieldNames(defOrSchema) {
  return Object.keys(defOrSchema.properties ?? {});
}

const context = {
  interopDefinitions: Object.fromEntries(Object.entries(defs).filter(([name]) => name.startsWith("interop") || name === "pluginId")),
  capabilities: enumValues("fixedCapability"),
  pluginIdPattern: defs.pluginId.pattern,
  pluginLogoPattern: defs.pluginLogo.pattern,
  pluginLogoMaxLength: defs.pluginLogo.maxLength,
  pluginOpenCapPattern: defs.pluginOpenCapability.pattern,
  slots: enumValues("slot"),
  chromes: enumValues("chrome"),
  headerInsets: enumValues("headerInset"),
  surfacePresentations: enumValues("surfacePresentation"),
  surfaceHeaders: enumValues("surfaceHeader"),
  railBehaviors: enumValues("railBehavior"),
  surfaceSeats: enumValues("surfaceSeat"),
  regionClaims: enumValues("regionClaim"),
  restartPolicies: defs.sidecar.properties.restart.enum,
  topFields: fieldNames(schema),
  contributesFields: fieldNames(defs.contributes),
  surfaceFields: fieldNames(defs.surface),
  railFields: fieldNames(defs.rail),
  commandFields: fieldNames(defs.command),
  projectIntegrationFields: fieldNames(defs.projectIntegration),
  projectIntegrationRuntimeLinksFields: fieldNames(defs.projectIntegrationRuntimeLinks),
  runtimeLinkKindPattern: defs.runtimeLinkKind.pattern,
  projectIntegrationFleetFields: fieldNames(defs.projectIntegrationFleet),
  projectIntegrationFleetLabelMaxLength: defs.projectIntegrationFleet.properties.label.maxLength,
  pageComponentFields: fieldNames(defs.projectPageComponent),
  pageComponentIdPattern: defs.projectPageComponent.properties.id.pattern,
  pageComponentVersion: defs.projectPageComponent.properties.version.const,
  pageComponentSource: defs.projectPageComponent.properties.source.const,
  projectIntegrationProjectTabFields: fieldNames(defs.projectIntegrationProjectTab),
  projectIntegrationProjectTabLabelMaxLength: defs.projectIntegrationProjectTab.properties.label.maxLength,
  agentToolFields: fieldNames(defs.agentTool),
  agentToolEffects: enumValues("agentToolEffect"),
  agentToolIdPattern: defs.agentTool.properties.id.pattern,
  agentToolTitleMaxLength: defs.agentTool.properties.title.maxLength,
  agentToolDescriptionMaxLength: defs.agentTool.properties.description.maxLength,
  agentToolCommandPattern: defs.agentTool.properties.command.pattern,
  agentToolCommandMaxLength: defs.agentTool.properties.command.maxLength,
  agentToolScopePattern: defs.agentTool.properties.resourceScope.pattern,
  agentToolScopeMaxLength: defs.agentTool.properties.resourceScope.maxLength,
  agentToolTimeoutMin: defs.agentTool.properties.timeoutMs.minimum,
  agentToolTimeoutMax: defs.agentTool.properties.timeoutMs.maximum,
  agentToolTimeoutDefault: defs.agentTool.properties.timeoutMs.default,
  agentToolsMaxItems: defs.contributes.properties.agentTools.maxItems,
  panePickerFields: fieldNames(defs.panePicker),
  panePickerRegions: enumValues("panePickerRegion"),
  panePickerPlacements: enumValues("panePickerPlacement"),
  panePickerHues: enumValues("panePickerHue"),
  panePickerDrawings: enumValues("panePickerDrawing"),
  referenceKindFields: fieldNames(defs.referenceKind),
  referenceKindGrammars: defs.referenceKind.properties.grammar.enum,
  referenceKindIdPattern: defs.referenceKind.properties.id.pattern,
  referenceKindPrefixPattern: defs.referenceKind.properties.prefix.pattern,
  fileEditorFields: fieldNames(defs.fileEditor),
  fileEditorExtensionPattern: defs.fileEditor.properties.extensions.items.pattern,
  fileEditorMaxEditBytesMax: defs.fileEditor.properties.maxEditBytes.maximum,
  peekFields: fieldNames(defs.peek),
  peekIdPattern: defs.peek.properties.id.pattern,
  peekVersion: defs.peek.properties.version.const,
  peekModes: defs.peek.properties.mode.enum,
  sectionFields: fieldNames(defs.setting.properties.sections.items),
  rowFields: fieldNames(defs.setting.properties.rows.items),
  settingFields: fieldNames(defs.setting),
  settingRailFields: fieldNames(defs.setting.properties.rail),
  backendPythonFields: fieldNames(defs.backend.oneOf[0]),
  backendProcessFields: fieldNames(defs.backend.oneOf[1]),
  sidecarFields: fieldNames(defs.sidecar),
  healthFields: fieldNames(defs.health),
  frontendFields: fieldNames(schema.properties.frontend),
  providedLibraries: defs.providedLibrary.enum,
  dataFields: fieldNames(defs.pluginData),
  dataStoreFields: fieldNames(defs.pluginDataStore),
  dataCollectionFields: fieldNames(defs.pluginDataCollection),
  dataExportFields: fieldNames(defs.pluginDataExport),
  dataExtensionFields: fieldNames(defs.pluginDataExtension),
  dataFileFields: fieldNames(defs.pluginDataFile),
  dataStoreSlugPattern: defs.pluginDataStoreSlug.pattern,
  dataCollectionNamePattern: defs.pluginDataCollectionName.pattern,
  dataFieldNamePattern: defs.pluginDataFieldName.pattern,
  dataExportNamePattern: defs.pluginDataExportName.pattern,
  dataFileNamePattern: defs.pluginDataFile.properties.name.pattern,
  dataDurabilities: enumValues("pluginDataDurability"),
  dataStorageClasses: enumValues("pluginDataStorageClass"),
  dataRetentions: enumValues("pluginDataRetention"),
  dataSharedAccesses: enumValues("pluginDataSharedAccess"),
  dataBases: enumValues("pluginDataBase"),
  fixes: gate.fixes,
};

function renderTs(c) {
  return `/* Generated from src/plugin/schema/lens-plugin-manifest.schema.json.
 * Do not edit by hand. Run: node scripts/generate-plugin-schema.mjs
 */
import type {
  PaneContextOpenSpec,
  PaneContextRequirement,
} from "@/ui/workbench/protocol/paneContextBinding";
import type { PluginInteropDeclaration } from "../interopTypes";
import { validateInterop, validateInteropSchema } from "./interop";

const INTEROP_DEFINITIONS = ${json(c.interopDefinitions)};

export const PLUGIN_ID_PATTERN_SOURCE = ${q(c.pluginIdPattern)};
export const PLUGIN_LOGO_PATTERN_SOURCE = ${q(c.pluginLogoPattern)};
export const PLUGIN_LOGO_PATTERN = new RegExp(PLUGIN_LOGO_PATTERN_SOURCE);
export const PLUGIN_LOGO_MAX_LENGTH = ${c.pluginLogoMaxLength};
export const PLUGIN_OPEN_CAP_PATTERN_SOURCE = ${q(c.pluginOpenCapPattern)};
export const PLUGIN_ID_PATTERN = new RegExp(PLUGIN_ID_PATTERN_SOURCE);
export const PLUGIN_OPEN_CAP_PATTERN = new RegExp(PLUGIN_OPEN_CAP_PATTERN_SOURCE);
/** Same token rule as Projects runtime link storage (kind, role, owner). */
export const RUNTIME_LINK_KIND_PATTERN_SOURCE = ${q(c.runtimeLinkKindPattern)};
export const RUNTIME_LINK_KIND_PATTERN = new RegExp(RUNTIME_LINK_KIND_PATTERN_SOURCE);

export const PLUGIN_CAPABILITIES = ${json(c.capabilities)} as const;
export const PLUGIN_SLOTS = ${json(c.slots)} as const;
export const PLUGIN_CHROMES = ${json(c.chromes)} as const;
export const SURFACE_HEADER_INSETS = ${json(c.headerInsets)} as const;
export const SURFACE_PRESENTATIONS = ${json(c.surfacePresentations)} as const;
/** Header presentation a surface may declare it supplies (H0 title seat). */
export const SURFACE_HEADERS = ${json(c.surfaceHeaders)} as const;
export const RAIL_BEHAVIORS = ${json(c.railBehaviors)} as const;
export const SURFACE_SEATS = ${json(c.surfaceSeats)} as const;
export const REGION_CLAIMS = ${json(c.regionClaims)} as const;
export const SIDECAR_RESTART_POLICIES = ${json(c.restartPolicies)} as const;

const TOP_LEVEL_FIELDS = ${json(c.topFields)} as const;
const CONTRIBUTES_FIELDS = ${json(c.contributesFields)} as const;
const SURFACE_FIELDS = ${json(c.surfaceFields)} as const;
const RAIL_FIELDS = ${json(c.railFields)} as const;
const COMMAND_FIELDS = ${json(c.commandFields)} as const;
const PROJECT_INTEGRATION_FIELDS = ${json(c.projectIntegrationFields)} as const;
const PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS = ${json(c.projectIntegrationRuntimeLinksFields)} as const;
const PROJECT_INTEGRATION_FLEET_FIELDS = ${json(c.projectIntegrationFleetFields)} as const;
const PROJECT_INTEGRATION_FLEET_LABEL_MAX_LENGTH = ${c.projectIntegrationFleetLabelMaxLength};
const PAGE_COMPONENT_FIELDS = ${json(c.pageComponentFields)} as const;
const PAGE_COMPONENT_ID_PATTERN = new RegExp(${q(c.pageComponentIdPattern)});
const PROJECT_INTEGRATION_PROJECT_TAB_FIELDS = ${json(c.projectIntegrationProjectTabFields)} as const;
const PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH = ${c.projectIntegrationProjectTabLabelMaxLength};
// Unicode category Cc, as the Projects locator rule.
const FLEET_LABEL_CONTROL = /[\\u0000-\\u001f\\u007f-\\u009f]/;
const AGENT_TOOL_FIELDS = ${json(c.agentToolFields)} as const;
export const AGENT_TOOL_EFFECTS = ${json(c.agentToolEffects)} as const;
const AGENT_TOOL_ID_PATTERN = new RegExp(${q(c.agentToolIdPattern)});
const AGENT_TOOL_TITLE_MAX_LENGTH = ${c.agentToolTitleMaxLength};
const AGENT_TOOL_DESCRIPTION_MAX_LENGTH = ${c.agentToolDescriptionMaxLength};
const AGENT_TOOL_COMMAND_PATTERN = new RegExp(${q(c.agentToolCommandPattern)});
const AGENT_TOOL_COMMAND_MAX_LENGTH = ${c.agentToolCommandMaxLength};
const AGENT_TOOL_SCOPE_PATTERN = new RegExp(${q(c.agentToolScopePattern)});
const AGENT_TOOL_SCOPE_MAX_LENGTH = ${c.agentToolScopeMaxLength};
export const AGENT_TOOL_TIMEOUT_MIN = ${c.agentToolTimeoutMin};
export const AGENT_TOOL_TIMEOUT_MAX = ${c.agentToolTimeoutMax};
export const AGENT_TOOL_TIMEOUT_DEFAULT = ${c.agentToolTimeoutDefault};
const AGENT_TOOLS_MAX_ITEMS = ${c.agentToolsMaxItems};
const PANE_PICKER_FIELDS = ${json(c.panePickerFields)} as const;
export const PANE_PICKER_HUES = ${json(c.panePickerHues)} as const;
export const PANE_PICKER_DRAWINGS = ${json(c.panePickerDrawings)} as const;
const REFERENCE_KIND_FIELDS = ${json(c.referenceKindFields)} as const;
export const REFERENCE_KIND_GRAMMARS = ${json(c.referenceKindGrammars)} as const;
const REFERENCE_KIND_ID_PATTERN = new RegExp(${q(c.referenceKindIdPattern)});
const REFERENCE_KIND_PREFIX_PATTERN = new RegExp(${q(c.referenceKindPrefixPattern)});
const FILE_EDITOR_FIELDS = ${json(c.fileEditorFields)} as const;
const FILE_EDITOR_EXTENSION_PATTERN = new RegExp(${q(c.fileEditorExtensionPattern)});
const FILE_EDITOR_MAX_EDIT_BYTES_MAX = ${c.fileEditorMaxEditBytesMax};
const PEEK_FIELDS = ${json(c.peekFields)} as const;
const PEEK_ID_PATTERN = new RegExp(${q(c.peekIdPattern)});
const PEEK_VERSION = ${c.peekVersion} as const;
export const PEEK_MODES = ${json(c.peekModes)} as const;
const SETTING_FIELDS = ${json(c.settingFields)} as const;
const SETTING_RAIL_FIELDS = ${json(c.settingRailFields)} as const;
const BACKEND_PYTHON_FIELDS = ${json(c.backendPythonFields)} as const;
const BACKEND_PROCESS_FIELDS = ${json(c.backendProcessFields)} as const;
const SIDECAR_FIELDS = ${json(c.sidecarFields)} as const;
const HEALTH_FIELDS = ${json(c.healthFields)} as const;
const FRONTEND_FIELDS = ${json(c.frontendFields)} as const;
const PROVIDED_LIBRARIES: readonly string[] = ${json(c.providedLibraries)};
const DATA_FIELDS = ${json(c.dataFields)} as const;
const DATA_STORE_FIELDS = ${json(c.dataStoreFields)} as const;
const DATA_COLLECTION_FIELDS = ${json(c.dataCollectionFields)} as const;
const DATA_EXPORT_FIELDS = ${json(c.dataExportFields)} as const;
const DATA_EXTENSION_FIELDS = ${json(c.dataExtensionFields)} as const;
const DATA_FILE_FIELDS = ${json(c.dataFileFields)} as const;
const DATA_STORE_SLUG_PATTERN = new RegExp(${q(c.dataStoreSlugPattern)});
const DATA_COLLECTION_NAME_PATTERN = new RegExp(${q(c.dataCollectionNamePattern)});
const DATA_FIELD_NAME_PATTERN = new RegExp(${q(c.dataFieldNamePattern)});
const DATA_EXPORT_NAME_PATTERN = new RegExp(${q(c.dataExportNamePattern)});
const DATA_FILE_NAME_PATTERN = new RegExp(${q(c.dataFileNamePattern)});
export const PLUGIN_DATA_DURABILITIES = ${json(c.dataDurabilities)} as const;
export const PLUGIN_DATA_STORAGE_CLASSES = ${json(c.dataStorageClasses)} as const;
export const PLUGIN_DATA_RETENTIONS = ${json(c.dataRetentions)} as const;
export const PLUGIN_DATA_SHARED_ACCESSES = ${json(c.dataSharedAccesses)} as const;
export const PLUGIN_DATA_BASES = ${json(c.dataBases)} as const;

const GATE_FIXES = ${json(c.fixes)} as const;

export type FixedCapability = (typeof PLUGIN_CAPABILITIES)[number];
export type Capability = FixedCapability | \`plugin:\${string}:open\`;
export type PluginId = string;
export type PluginSlot = (typeof PLUGIN_SLOTS)[number];
export type PluginChrome = (typeof PLUGIN_CHROMES)[number];
export type SurfaceHeaderInset = (typeof SURFACE_HEADER_INSETS)[number];
export type SurfacePresentation = (typeof SURFACE_PRESENTATIONS)[number];
export type SurfaceHeaderDeclaration = (typeof SURFACE_HEADERS)[number];
export type RailBehavior = (typeof RAIL_BEHAVIORS)[number];
export type SurfaceSeat = (typeof SURFACE_SEATS)[number];
export type RegionClaim = (typeof REGION_CLAIMS)[number];
export type ActivationEvent =
  | \`onSurface:\${string}\`
  | \`onRail:\${string}\`
  | "onBoot:sidecars"
  | "onBoot:backend";

export interface PluginRailContribution {
  id: string;
  placement: "section" | "takeover" | "footer" | "workspace";
  label: string;
  defaultCollapsed?: boolean;
}

export interface PluginCommandContribution {
  id: string;
  title: string;
}

export interface PluginProjectIntegrationRuntimeLinks {
  /** Runtime link kinds this integration may write through the host door. */
  write: readonly string[];
}

export interface PluginProjectIntegrationContribution {
  id: "action-board" | "nexus" | "changes";
  contract: "lens.project-action-board" | "lens.project-nexus" | "lens.project-changes";
  version: number;
  title: string;
  goToLabel: string;
  /** Absent: read-only. Present: the declared runtime link write capability. */
  runtimeLinks?: PluginProjectIntegrationRuntimeLinks;
  /** Runtime link kinds this integration projects into a project's Fleet. */
  fleet?: PluginProjectIntegrationFleet;
  /** Declarative names for views of this integration's existing Fleet source. */
  pageComponents?: readonly PluginProjectPageComponent[];
  projectManagerKind?: string;
  /** Absent: Overview widget only. Present: declares one project-page tab. */
  projectTab?: PluginProjectIntegrationProjectTab;
}

export interface PluginProjectPageComponent {
  id: string;
  version: ${c.pageComponentVersion};
  source: ${q(c.pageComponentSource)};
}

export interface PluginProjectIntegrationProjectTab {
  /** Tab label shown on the project page. */
  label: string;
}

export interface PluginProjectIntegrationFleet {
  /** Runtime link kinds that are Fleet members (e.g. linked agents). */
  kinds: readonly string[];
  /** Human label for those members, e.g. "Linked agent". */
  label: string;
}

export type PluginAgentToolEffect = (typeof AGENT_TOOL_EFFECTS)[number];

export interface PluginAgentToolContribution {
  id: string;
  title: string;
  description: string;
  command: string;
  effect: PluginAgentToolEffect;
  resourceScope: string;
  timeoutMs?: number;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface PluginSettingContribution {
  id: string;
  title: string;
  description?: string;
  category: string;
  surfaceId: string;
  keywords?: readonly string[];
  sectionTabs?: boolean;
  sections?: readonly { key: string; title: string; keywords?: readonly string[] }[];
  rows?: readonly { id: string; section: string; label: string; keywords?: readonly string[] }[];
  rail?: {
    label: string;
    icon?: string;
    group?: string;
    order?: number;
  };
  dataBoundary: "plugin";
}

export type PluginReferenceKindGrammar = ${c.referenceKindGrammars.map((value) => q(value)).join(" | ")};

/** A kind of reference this plugin resolves in text it does not own (presentation only). */
export interface PluginReferenceKindContribution {
  id: string;
  title: string;
  grammar: PluginReferenceKindGrammar;
  /** prefixed-hex only: the id's fixed prefix (\`m_\`). */
  prefix?: string;
  /** The surface of THIS plugin a reference opens. */
  surface: string;
}

/** A whole-screen left-rail tab declared by a plugin surface or file editor. */
export interface PluginWholeScreenLeftTabDeclaration {
  id: string;
  label: string;
  icon?: string;
}

/** A whole-screen right-drawer tab declared by a plugin surface or file editor. */
export interface PluginWholeScreenRightTabDeclaration {
  id: string;
  label: string;
  defaultOpen?: boolean;
}

/** Optional whole-screen declaration on a plugin surface. Lens owns the layout. */
export interface PluginSurfaceWholeScreenDeclaration {
  eligible?: boolean;
  leftTabs?: readonly PluginWholeScreenLeftTabDeclaration[];
  rightTabs?: readonly PluginWholeScreenRightTabDeclaration[];
}

/** Optional whole-screen declaration on a plugin file editor. */
export interface PluginFileEditorWholeScreenDeclaration {
  eligible?: boolean;
  leftTab?: PluginWholeScreenLeftTabDeclaration;
  rightTabs?: readonly PluginWholeScreenRightTabDeclaration[];
}

/** A file editor/viewer contributed for the Files \`fileEditors\` seat. */
export interface PluginFileEditorContribution {
  id: string;
  title: string;
  extensions: readonly string[];
  binaryCapable: boolean;
  /** Always there for an editor without a surface of its own. */
  maxEditBytes?: number;
  /** The file is only shown; a button opens this surface of the plugin, which is handed the file. */
  surface?: string;
  wholeScreen?: PluginFileEditorWholeScreenDeclaration;
}

export type PluginPeekMode = ${c.peekModes.map((value) => q(value)).join(" | ")};

/** A component peek contributed under the shared peek protocol. */
export interface PluginPeekContribution {
  id: string;
  version: 1;
  mode: PluginPeekMode;
  referenceKind?: string;
}

export type PluginPanePickerRegion = ${c.panePickerRegions.map((value) => q(value)).join(" | ")};
export type PluginPanePickerPlacement = ${c.panePickerPlacements.map((value) => q(value)).join(" | ")};

export type PluginPanePickerHue = (typeof PANE_PICKER_HUES)[number];
export type PluginPanePickerDrawing = (typeof PANE_PICKER_DRAWINGS)[number];

export interface PluginPanePickerContribution {
  id: string;
  title: string;
  description?: string;
  icon?: string;
  category?: string;
  /** Place among the entries before the person chose an order. Lower comes first. */
  order?: number;
  /** False: waits under "Not on this page" until the person adds it. */
  atFirst?: boolean;
  hue?: PluginPanePickerHue;
  drawing?: PluginPanePickerDrawing;
  /** The plugin binds a source of rows with \`ctx.panePicker.bind\`. */
  live?: boolean;
  capabilities?: readonly string[];
  surfaceId: string;
  defaultRegion?: PluginPanePickerRegion;
  defaultPlacement?: PluginPanePickerPlacement;
  params?: Readonly<Record<string, unknown>>;
  requiresContext?: PaneContextRequirement;
  paneContext?: PaneContextOpenSpec;
}

interface PluginSurfaceContributionBase {
  id: string;
  label: string;
  chrome: PluginChrome;
  headerRightControls?: boolean;
  /** "descriptor": the binding supplies a header descriptor factory (exactly when declared). */
  header?: SurfaceHeaderDeclaration;
  presentation?: SurfacePresentation;
  restorableParams?: readonly string[];
  listed?: boolean;
  /** A place inside another page: a tab of a ticket, a mark on that tab, or a strip on a ticket's card. */
  seat?: SurfaceSeat;
  /** Notes of a ticket that this surface shows itself, with * for any text. While it has a seat the updates leave them out. */
  showsNotes?: readonly string[];
  railBehavior?: RailBehavior;
  regionClaim?: RegionClaim;
  companionOf?: string;
  cardinality?: 1;
  wholeScreen?: PluginSurfaceWholeScreenDeclaration;
  initialState?: Readonly<Record<string, unknown>>;
}

export interface MainPluginSurfaceContribution
  extends PluginSurfaceContributionBase {
  slot: "main";
  headerInset: SurfaceHeaderInset;
}

export interface OtherPluginSurfaceContribution
  extends PluginSurfaceContributionBase {
  slot: "left" | "right" | "bottom";
  headerInset?: never;
}

export type PluginSurfaceContribution =
  | MainPluginSurfaceContribution
  | OtherPluginSurfaceContribution;

export interface PluginContributes {
  surfaces?: readonly PluginSurfaceContribution[];
  rail?: readonly PluginRailContribution[];
  commands?: readonly PluginCommandContribution[];
  projectIntegrations?: readonly PluginProjectIntegrationContribution[];
  agentTools?: readonly PluginAgentToolContribution[];
  settings?: readonly PluginSettingContribution[];
  panePicker?: readonly PluginPanePickerContribution[];
  referenceKinds?: readonly PluginReferenceKindContribution[];
  fileEditors?: readonly PluginFileEditorContribution[];
  peeks?: readonly PluginPeekContribution[];
}

export type SidecarRestartPolicy = (typeof SIDECAR_RESTART_POLICIES)[number];

export interface SidecarHealthCheck {
  kind: "http";
  url: string;
}

export interface PluginSidecarDeclaration {
  id: string;
  command: readonly string[];
  health: SidecarHealthCheck;
  restart: SidecarRestartPolicy;
  env?: Record<string, string>;
}

export type PluginBackendDeclaration =
  | { kind: "python"; module: string }
  | { kind: "process"; command: readonly string[] };

export interface RawPluginManifest {
  interop?: PluginInteropDeclaration;
  id: string;
  name: string;
  version: string;
  description?: string;
  logo?: string;
  kernel?: string;
  contributes?: {
    surfaces?: Array<
      Omit<PluginSurfaceContributionBase, "id"> & {
        id: string;
        slot: PluginSlot;
        headerInset?: SurfaceHeaderInset;
        headerRightControls?: boolean;
        presentation?: SurfacePresentation;
      }
    >;
    rail?: Array<{
      id: string;
      placement?: string;
      label?: string;
      defaultCollapsed?: boolean;
    }>;
    commands?: Array<{ id: string; title?: string }>;
    projectIntegrations?: PluginProjectIntegrationContribution[];
    agentTools?: PluginAgentToolContribution[];
    settings?: PluginSettingContribution[];
    panePicker?: PluginPanePickerContribution[];
    referenceKinds?: PluginReferenceKindContribution[];
    fileEditors?: PluginFileEditorContribution[];
    peeks?: PluginPeekContribution[];
  };
  capabilities?: string[];
  frontend?: { entry: string };
  backend?: { kind: string; module?: string; command?: string[] };
  sidecars?: Array<{
    id: string;
    command: string[];
    health?: { kind: string; url: string };
    restart?: string;
    env?: Record<string, string>;
  }>;
  activation?: string[];
  dataSpaces?: Array<{ slug: string; content?: string }>;
  requires?: string[];
  data?: PluginDataDeclaration;
  uses?: string[];
  lanes?: PluginLaneDeclaration[];
  laneUses?: PluginLaneUse[];
}

export interface PluginDataCollectionDeclaration {
  readonly name: string;
  readonly base: "LensRecord" | "LensLink" | "LensEvent" | "LensKV";
  readonly extensible?: boolean;
  readonly indexes?: ReadonlyArray<readonly string[]>;
  readonly writableBy?: readonly string[];
  readonly immutableDeleteKinds?: readonly string[];
}

export interface PluginDataExportDeclaration {
  readonly name: string;
  readonly collection: string;
  readonly mode?: "read";
  readonly allow?: readonly string[];
}

export interface PluginDataStoreDeclaration {
  readonly slug: string;
  readonly durability: "product" | "rebuildable";
  readonly collections: readonly PluginDataCollectionDeclaration[];
  readonly exports?: readonly PluginDataExportDeclaration[];
}

export interface PluginDataExtensionDeclaration {
  readonly targetPlugin: string;
  readonly targetCollection: string;
  readonly targetStore?: string;
  readonly indexPaths?: readonly string[];
}

export interface PluginDataDeclaration {
  readonly stores?: readonly PluginDataStoreDeclaration[];
  readonly extensions?: readonly PluginDataExtensionDeclaration[];
}

export interface PluginManifest {
  readonly interop?: PluginInteropDeclaration;
  readonly id: PluginId;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly logo?: string;
  readonly kernel?: string;
  readonly contributes: Readonly<PluginContributes>;
  readonly capabilities: readonly Capability[];
  readonly frontend?: { entry: string };
  readonly backend?: PluginBackendDeclaration;
  readonly sidecars?: readonly PluginSidecarDeclaration[];
  readonly activation?: readonly ActivationEvent[];
  readonly dataSpaces?: ReadonlyArray<{ readonly slug: string; readonly content?: string }>;
  readonly requires?: readonly PluginId[];
  readonly data?: PluginDataDeclaration;
  readonly uses?: readonly string[];
  readonly lanes?: readonly PluginLaneDeclaration[];
  readonly laneUses?: readonly PluginLaneUse[];
}

/** A lane the plugin owns on the Lens event bus. Validated by the
 * Python host when the manifest loads (lens.bus.declarations). */
export interface PluginLaneDeclaration {
  readonly name: string;
  readonly kind: "event" | "now";
  readonly types: Readonly<Record<string, "host" | Record<string, unknown>>>;
  readonly publish?: readonly string[];
  readonly key?: string;
  readonly sync?: "local" | "owned";
  readonly maxPayload?: number;
}

/** A lane the plugin subscribes to: a dependency on its owner. */
export interface PluginLaneUse {
  readonly lane: string;
  readonly delivery?: "live" | "required";
}

export type PluginGateViolation = {
  pluginId: string;
  locus: string;
  violation: string;
  fix: string;
};

export type PluginManifestValidationResult =
  | { manifest: PluginManifest; error: null }
  | { manifest: null; error: PluginGateViolation };

export function pluginNamespace(id: PluginId): string {
  const seg = id.split(".").pop();
  if (!seg) throw new Error(\`plugin id \${id} has no namespace segment\`);
  return seg.replace(/-/g, "_");
}

export function agentToolWireName(pluginId: PluginId, toolId: string): string {
  return \`\${pluginNamespace(pluginId)}__\${toolId}\`;
}

export function isFixedCapability(value: string): value is FixedCapability {
  return (PLUGIN_CAPABILITIES as readonly string[]).includes(value);
}

export function isPluginOpenCapability(value: string): boolean {
  return PLUGIN_OPEN_CAP_PATTERN.test(value);
}

export function isCapability(value: string): value is Capability {
  return isFixedCapability(value) || isPluginOpenCapability(value);
}

export function formatPluginGateError(error: PluginGateViolation): string {
  return \`[plugin-gate] \${error.pluginId}: \${error.locus} \${error.violation}. \${error.fix}.\`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function firstExtraKey(
  value: Record<string, unknown>,
  allowed: readonly string[],
): string | null {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

function hasOnlyStringValues(value: Record<string, unknown>): boolean {
  return Object.values(value).every((item) => typeof item === "string");
}

function fix<K extends keyof typeof GATE_FIXES>(key: K): (typeof GATE_FIXES)[K] {
  return GATE_FIXES[key];
}

function gate(
  pluginId: string,
  locus: string,
  violation: string,
  exactFix: string,
): PluginGateViolation {
  return { pluginId, locus, violation, fix: exactFix };
}

function fail(
  pluginId: string,
  locus: string,
  key: keyof typeof GATE_FIXES,
  violation?: string,
  exactFix?: string,
): PluginManifestValidationResult {
  const entry = fix(key);
  const defaultViolation =
    "violation" in entry ? entry.violation : "violated plugin contract";
  return {
    manifest: null,
    error: gate(
      pluginId,
      locus,
      violation ?? defaultViolation,
      exactFix ?? entry.fix,
    ),
  };
}

function promoted(raw: Record<string, unknown>): PluginManifestValidationResult {
  return { manifest: raw as unknown as PluginManifest, error: null };
}

export function validateRawPluginManifest(
  folder: string,
  raw: unknown,
): PluginManifestValidationResult {
  if (!isRecord(raw)) {
    return fail(folder, "lens-plugin.json", "manifestObject");
  }
  const topExtra = firstExtraKey(raw, TOP_LEVEL_FIELDS);
  if (topExtra) {
    return fail(folder, \`lens-plugin.json#\${topExtra}\`, "extraField");
  }

  const id = stringValue(raw.id);
  if (!id || !PLUGIN_ID_PATTERN.test(id)) {
    return fail(
      folder,
      "lens-plugin.json#id",
      "idInvalid",
      \`"\${String(raw.id)}" is not a valid plugin id\`,
    );
  }
  if (id !== folder) {
    return fail(
      folder,
      "lens-plugin.json#id",
      "folderMismatch",
      \`plugin folder "\${folder}" must match the manifest id "\${id}"\`,
      \`Rename the folder to "\${id}"\`,
    );
  }
  if (!stringValue(raw.name)) {
    return fail(folder, "lens-plugin.json#name", "nameMissing");
  }
  if (!stringValue(raw.version)) {
    return fail(folder, "lens-plugin.json#version", "versionMissing");
  }
  if ("logo" in raw && (
    typeof raw.logo !== "string" ||
    raw.logo.length > PLUGIN_LOGO_MAX_LENGTH ||
    !PLUGIN_LOGO_PATTERN.test(raw.logo)
  )) {
    return fail(folder, "lens-plugin.json#logo", "logoInvalid");
  }

  const capabilities = raw.capabilities ?? [];
  if (Object.prototype.hasOwnProperty.call(raw, "interop")) {
    const problem = validateInterop(raw.interop, INTEROP_DEFINITIONS);
    if (problem) return fail(folder, "lens-plugin.json#interop", "interopInvalid", problem);
  }
  if (!Array.isArray(capabilities)) {
    return fail(folder, "lens-plugin.json#capabilities", "capabilitiesArray");
  }
  for (const capability of capabilities) {
    if (typeof capability !== "string" || !isCapability(capability)) {
      return fail(
        folder,
        "lens-plugin.json#capabilities",
        "unknownCapability",
        \`unknown capability "\${String(capability)}"\`,
      );
    }
  }

  if (raw.contributes !== undefined) {
    if (!isRecord(raw.contributes)) {
      return fail(folder, "lens-plugin.json#contributes", "contributesObject");
    }
    const extra = firstExtraKey(raw.contributes, CONTRIBUTES_FIELDS);
    if (extra) {
      return fail(folder, \`lens-plugin.json#contributes.\${extra}\`, "extraField");
    }
    for (const plane of CONTRIBUTES_FIELDS) {
      const value = raw.contributes[plane];
      if (value !== undefined && !Array.isArray(value)) {
        return fail(
          folder,
          \`lens-plugin.json#contributes.\${plane}\`,
          "contributionArray",
          \`contributes.\${plane} must be an array\`,
        );
      }
    }

    const surfaces = raw.contributes.surfaces ?? [];
    const seenSurfaceIds = new Set<string>();
    for (const [index, surface] of (surfaces as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.surfaces[\${index}]\`;
      if (!isRecord(surface)) return fail(folder, locus, "surfaceObject");
      const extra = firstExtraKey(surface, SURFACE_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      const surfaceId = stringValue(surface.id);
      if (!surfaceId) return fail(folder, locus, "surfaceIdMissing");
      if (seenSurfaceIds.has(surfaceId)) {
        return fail(
          folder,
          locus,
          "surfaceDuplicateId",
          \`duplicate surface id "\${surfaceId}"\`,
        );
      }
      seenSurfaceIds.add(surfaceId);
      const slot = surface.slot;
      if (typeof slot !== "string" || !PLUGIN_SLOTS.includes(slot as PluginSlot)) {
        return fail(
          folder,
          \`\${locus}.slot\`,
          "surfaceSlotInvalid",
          \`slot "\${String(slot)}" is not valid\`,
        );
      }
      const headerInset = surface.headerInset;
      if (
        slot === "main" &&
        headerInset !== "offset" &&
        headerInset !== "under"
      ) {
        return fail(
          folder,
          locus,
          "surfaceMainHeaderInset",
          \`surface "\${surfaceId}" declares slot "main" without headerInset\`,
        );
      }
      if (slot !== "main" && headerInset !== undefined) {
        return fail(folder, locus, "surfaceNonMainHeaderInset");
      }
      if (
        surface.headerRightControls !== undefined &&
        typeof surface.headerRightControls !== "boolean"
      ) {
        return fail(
          folder,
          \`\${locus}.headerRightControls\`,
          "surfaceHeaderRightControlsInvalid",
        );
      }
      if (slot !== "main" && surface.headerRightControls !== undefined) {
        return fail(folder, locus, "surfaceNonMainHeaderRightControls");
      }
      if (
        surface.header !== undefined &&
        (typeof surface.header !== "string" ||
          !SURFACE_HEADERS.includes(surface.header as SurfaceHeaderDeclaration))
      ) {
        return fail(folder, \`\${locus}.header\`, "surfaceHeaderInvalid");
      }
      if (!stringValue(surface.label)) {
        return fail(folder, locus, "surfaceLabelMissing");
      }
      if (
        typeof surface.chrome !== "string" ||
        !PLUGIN_CHROMES.includes(surface.chrome as PluginChrome)
      ) {
        return fail(
          folder,
          \`\${locus}.chrome\`,
          "surfaceChromeInvalid",
          \`chrome "\${String(surface.chrome)}" is not valid\`,
        );
      }
      if (
        surface.presentation !== undefined &&
        (typeof surface.presentation !== "string" ||
          !SURFACE_PRESENTATIONS.includes(
            surface.presentation as SurfacePresentation,
          ))
      ) {
        return fail(
          folder,
          \`\${locus}.presentation\`,
          "surfacePresentationInvalid",
        );
      }
      if (
        surface.railBehavior !== undefined &&
        !RAIL_BEHAVIORS.includes(surface.railBehavior as RailBehavior)
      ) {
        return fail(folder, \`\${locus}.railBehavior\`, "surfaceRailBehaviorInvalid");
      }
      if (
        surface.regionClaim !== undefined &&
        (typeof surface.regionClaim !== "string" ||
          !REGION_CLAIMS.includes(surface.regionClaim as RegionClaim))
      ) {
        return fail(folder, \`\${locus}.regionClaim\`, "surfaceRegionClaimInvalid");
      }
      if (surface.listed !== undefined && typeof surface.listed !== "boolean") {
        return fail(folder, \`\${locus}.listed\`, "surfaceListedInvalid");
      }
      if (
        surface.seat !== undefined &&
        (typeof surface.seat !== "string" ||
          !SURFACE_SEATS.includes(surface.seat as SurfaceSeat) ||
          surface.listed !== false)
      ) {
        return fail(folder, \`\${locus}.seat\`, "surfaceSeatInvalid");
      }
      if (surface.showsNotes !== undefined && !stringArray(surface.showsNotes)) {
        return fail(folder, \`\${locus}.showsNotes\`, "surfaceShowsNotesInvalid");
      }
      if (
        surface.companionOf !== undefined &&
        typeof surface.companionOf !== "string"
      ) {
        return fail(folder, \`\${locus}.companionOf\`, "surfaceCompanionInvalid");
      }
      if (
        surface.restorableParams !== undefined &&
        !stringArray(surface.restorableParams)
      ) {
        return fail(
          folder,
          \`\${locus}.restorableParams\`,
          "surfaceRestorableParamsInvalid",
        );
      }
      if (surface.cardinality !== undefined && surface.cardinality !== 1) {
        return fail(
          folder,
          \`\${locus}.cardinality\`,
          "surfaceCardinalityInvalid",
        );
      }
      if (
        surface.initialState !== undefined &&
        !isRecord(surface.initialState)
      ) {
        return fail(
          folder,
          \`\${locus}.initialState\`,
          "surfaceInitialStateInvalid",
        );
      }
      if (surface.wholeScreen !== undefined) {
        const ws = surface.wholeScreen;
        const validLeftTab = (t: unknown) =>
          isRecord(t) &&
          !firstExtraKey(t, ["id", "label", "icon"]) &&
          !!stringValue(t.id) &&
          !!stringValue(t.label) &&
          (t.icon === undefined || !!stringValue(t.icon));
        const validRightTab = (t: unknown) =>
          isRecord(t) &&
          !firstExtraKey(t, ["id", "label", "defaultOpen"]) &&
          !!stringValue(t.id) &&
          !!stringValue(t.label) &&
          (t.defaultOpen === undefined || typeof t.defaultOpen === "boolean");
        const uniqueTabIds = (items: unknown[]) => {
          const seen = new Set<string>();
          for (const item of items) {
            const id = isRecord(item) ? stringValue(item.id) : null;
            if (!id || seen.has(id)) return false;
            seen.add(id);
          }
          return true;
        };
        if (
          !isRecord(ws) ||
          !!firstExtraKey(ws, ["eligible", "leftTabs", "rightTabs"]) ||
          (ws.eligible !== undefined && typeof ws.eligible !== "boolean") ||
          (ws.leftTabs !== undefined && (!Array.isArray(ws.leftTabs) || ws.leftTabs.length > 4 || !ws.leftTabs.every(validLeftTab) || !uniqueTabIds(ws.leftTabs))) ||
          (ws.rightTabs !== undefined && (!Array.isArray(ws.rightTabs) || ws.rightTabs.length > 4 || !ws.rightTabs.every(validRightTab) || !uniqueTabIds(ws.rightTabs)))
        ) {
          return fail(folder, \`\${locus}.wholeScreen\`, "surfaceWholeScreenInvalid");
        }
      }
    }

    for (const [index, panePicker] of ((raw.contributes.panePicker ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.panePicker[\${index}]\`;
      if (!isRecord(panePicker)) return fail(folder, locus, "panePickerObject");
      const extra = firstExtraKey(panePicker, PANE_PICKER_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (!stringValue(panePicker.id)) return fail(folder, locus, "panePickerIdMissing");
      if (!stringValue(panePicker.title)) {
        return fail(folder, \`\${locus}.title\`, "panePickerTitleMissing");
      }
      const paneSurfaceId = stringValue(panePicker.surfaceId);
      if (!paneSurfaceId) {
        return fail(folder, \`\${locus}.surfaceId\`, "panePickerSurfaceMissing");
      }
      if (!seenSurfaceIds.has(paneSurfaceId)) {
        return fail(
          folder,
          \`\${locus}.surfaceId\`,
          "panePickerSurfaceUnknown",
          \`unknown surface "\${paneSurfaceId}"\`,
        );
      }
      if (
        panePicker.defaultRegion !== undefined &&
        panePicker.defaultRegion !== "main" &&
        panePicker.defaultRegion !== "right" &&
        panePicker.defaultRegion !== "floating"
      ) {
        return fail(folder, \`\${locus}.defaultRegion\`, "panePickerRegionInvalid");
      }
      if (
        panePicker.defaultPlacement !== undefined &&
        panePicker.defaultPlacement !== "tab" &&
        panePicker.defaultPlacement !== "split"
      ) {
        return fail(
          folder,
          \`\${locus}.defaultPlacement\`,
          "panePickerPlacementInvalid",
        );
      }
      if (
        (panePicker.order !== undefined && !Number.isInteger(panePicker.order)) ||
        [panePicker.atFirst, panePicker.live].some((value) => value !== undefined && typeof value !== "boolean") ||
        (panePicker.hue !== undefined && !(PANE_PICKER_HUES as readonly unknown[]).includes(panePicker.hue)) ||
        (panePicker.drawing !== undefined && !(PANE_PICKER_DRAWINGS as readonly unknown[]).includes(panePicker.drawing))
      ) {
        return fail(folder, locus, "panePickerLookInvalid");
      }
      if (panePicker.params !== undefined && !isRecord(panePicker.params)) {
        return fail(folder, \`\${locus}.params\`, "panePickerParamsInvalid");
      }
      if (
        panePicker.capabilities !== undefined &&
        !stringArray(panePicker.capabilities)
      ) {
        return fail(
          folder,
          \`\${locus}.capabilities\`,
          "panePickerCapabilitiesInvalid",
        );
      }
    }

    const seenReferenceKindIds = new Set<string>();
    const seenReferenceGrammars = new Set<string>();
    for (const [index, kind] of ((raw.contributes.referenceKinds ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.referenceKinds[\${index}]\`;
      if (!isRecord(kind)) return fail(folder, locus, "referenceKindObject");
      const extra = firstExtraKey(kind, REFERENCE_KIND_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (typeof kind.id !== "string" || !REFERENCE_KIND_ID_PATTERN.test(kind.id)) {
        return fail(folder, \`\${locus}.id\`, "referenceKindIdInvalid");
      }
      if (!stringValue(kind.title)) return fail(folder, \`\${locus}.title\`, "referenceKindTitleMissing");
      if (typeof kind.grammar !== "string" || !(REFERENCE_KIND_GRAMMARS as readonly string[]).includes(kind.grammar)) {
        return fail(folder, \`\${locus}.grammar\`, "referenceKindGrammarInvalid");
      }
      const prefixed = kind.grammar === "prefixed-hex";
      if (
        prefixed
          ? typeof kind.prefix !== "string" || !REFERENCE_KIND_PREFIX_PATTERN.test(kind.prefix)
          : kind.prefix !== undefined
      ) {
        return fail(folder, \`\${locus}.prefix\`, "referenceKindPrefixInvalid");
      }
      const grammarKey = prefixed ? \`prefixed-hex:\${kind.prefix}\` : kind.grammar;
      if (seenReferenceKindIds.has(kind.id) || seenReferenceGrammars.has(grammarKey)) {
        return fail(folder, locus, "referenceKindDuplicate");
      }
      seenReferenceKindIds.add(kind.id);
      seenReferenceGrammars.add(grammarKey);
      const kindSurface = stringValue(kind.surface);
      if (!kindSurface || !seenSurfaceIds.has(kindSurface)) {
        return fail(
          folder,
          \`\${locus}.surface\`,
          "referenceKindSurfaceUnknown",
          \`unknown surface "\${String(kind.surface ?? "")}"\`,
        );
      }
    }

    const seenFileEditorIds = new Set<string>();
    for (const [index, editor] of ((raw.contributes.fileEditors ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.fileEditors[\${index}]\`;
      if (!isRecord(editor)) return fail(folder, locus, "fileEditorObject");
      const extra = firstExtraKey(editor, FILE_EDITOR_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      const editorId = stringValue(editor.id);
      if (!editorId) return fail(folder, \`\${locus}.id\`, "fileEditorIdMissing");
      if (seenFileEditorIds.has(editorId)) {
        return fail(folder, locus, "fileEditorIdDuplicate", \`duplicate file editor id "\${editorId}"\`);
      }
      seenFileEditorIds.add(editorId);
      if (!stringValue(editor.title)) {
        return fail(folder, \`\${locus}.title\`, "fileEditorTitleMissing");
      }
      const extensions = editor.extensions;
      if (!Array.isArray(extensions) || extensions.length === 0) {
        return fail(folder, \`\${locus}.extensions\`, "fileEditorExtensionsInvalid");
      }
      const seenExts = new Set<string>();
      for (const [extIndex, ext] of (extensions as unknown[]).entries()) {
        const extLocus = \`\${locus}.extensions[\${extIndex}]\`;
        if (typeof ext !== "string" || !FILE_EDITOR_EXTENSION_PATTERN.test(ext)) {
          return fail(folder, extLocus, "fileEditorExtensionInvalid");
        }
        if (seenExts.has(ext)) {
          return fail(folder, extLocus, "fileEditorExtensionDuplicate", \`duplicate file editor extension "\${ext}"\`);
        }
        seenExts.add(ext);
      }
      if (typeof editor.binaryCapable !== "boolean") {
        return fail(folder, \`\${locus}.binaryCapable\`, "fileEditorBinaryCapableInvalid");
      }
      if ((editor.surface === undefined || editor.maxEditBytes !== undefined) && (
        typeof editor.maxEditBytes !== "number" ||
        !Number.isInteger(editor.maxEditBytes) ||
        editor.maxEditBytes < 1 ||
        editor.maxEditBytes > FILE_EDITOR_MAX_EDIT_BYTES_MAX
      )) {
        return fail(folder, \`\${locus}.maxEditBytes\`, "fileEditorMaxEditBytesInvalid");
      }
      if (editor.surface !== undefined && !seenSurfaceIds.has(stringValue(editor.surface) ?? "")) {
        return fail(folder, \`\${locus}.surface\`, "fileEditorSurfaceUnknown", \`unknown surface "\${String(editor.surface)}"\`);
      }
      if (editor.wholeScreen !== undefined) {
        const ws = editor.wholeScreen;
        const validLeftTab = (t: unknown) =>
          isRecord(t) &&
          !firstExtraKey(t, ["id", "label", "icon"]) &&
          !!stringValue(t.id) &&
          !!stringValue(t.label) &&
          (t.icon === undefined || !!stringValue(t.icon));
        const validRightTab = (t: unknown) =>
          isRecord(t) &&
          !firstExtraKey(t, ["id", "label", "defaultOpen"]) &&
          !!stringValue(t.id) &&
          !!stringValue(t.label) &&
          (t.defaultOpen === undefined || typeof t.defaultOpen === "boolean");
        const uniqueRightIds = (items: unknown[]) => {
          const seen = new Set<string>();
          for (const item of items) {
            const id = isRecord(item) ? stringValue(item.id) : null;
            if (!id || seen.has(id)) return false;
            seen.add(id);
          }
          return true;
        };
        if (
          !isRecord(ws) ||
          !!firstExtraKey(ws, ["eligible", "leftTab", "rightTabs"]) ||
          (ws.eligible !== undefined && typeof ws.eligible !== "boolean") ||
          (ws.leftTab !== undefined && !validLeftTab(ws.leftTab)) ||
          (ws.rightTabs !== undefined && (!Array.isArray(ws.rightTabs) || ws.rightTabs.length > 4 || !ws.rightTabs.every(validRightTab) || !uniqueRightIds(ws.rightTabs)))
        ) {
          return fail(folder, \`\${locus}.wholeScreen\`, "fileEditorWholeScreenInvalid");
        }
      }
    }

    const seenPeekIds = new Set<string>();
    const hasFrontendEntry = isRecord(raw.frontend) && !!stringValue(raw.frontend.entry);
    for (const [index, peek] of ((raw.contributes.peeks ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.peeks[\${index}]\`;
      if (!isRecord(peek)) return fail(folder, locus, "peekObject");
      const extra = firstExtraKey(peek, PEEK_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (typeof peek.id !== "string" || !PEEK_ID_PATTERN.test(peek.id)) {
        return fail(folder, \`\${locus}.id\`, "peekIdInvalid");
      }
      if (seenPeekIds.has(peek.id)) {
        return fail(folder, locus, "peekDuplicate", \`duplicate peek id "\${peek.id}"\`);
      }
      seenPeekIds.add(peek.id);
      if (peek.version !== PEEK_VERSION) {
        return fail(folder, \`\${locus}.version\`, "peekVersionInvalid");
      }
      if (typeof peek.mode !== "string" || !(PEEK_MODES as readonly string[]).includes(peek.mode)) {
        return fail(folder, \`\${locus}.mode\`, "peekModeInvalid");
      }
      if (peek.mode === "custom" && !hasFrontendEntry) {
        return fail(folder, \`\${locus}.mode\`, "peekCustomModeRequiresFrontend");
      }
      if (peek.referenceKind !== undefined) {
        const refKind = stringValue(peek.referenceKind);
        if (!refKind || !seenReferenceKindIds.has(refKind)) {
          return fail(
            folder,
            \`\${locus}.referenceKind\`,
            "peekReferenceKindUnknown",
            \`unknown referenceKind "\${String(peek.referenceKind ?? "")}"\`,
          );
        }
      }
    }

    for (const [index, rail] of ((raw.contributes.rail ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.rail[\${index}]\`;
      if (!isRecord(rail)) return fail(folder, locus, "railObject");
      const extra = firstExtraKey(rail, RAIL_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (!stringValue(rail.id)) return fail(folder, locus, "railIdMissing");
      if (!stringValue(rail.label)) return fail(folder, locus, "railLabelMissing");
      if (
        rail.placement !== "section" &&
        rail.placement !== "takeover" &&
        rail.placement !== "footer" &&
        rail.placement !== "workspace"
      ) {
        return fail(folder, \`\${locus}.placement\`, "railPlacementInvalid");
      }
      if (
        rail.defaultCollapsed !== undefined &&
        typeof rail.defaultCollapsed !== "boolean"
      ) {
        return fail(
          folder,
          \`\${locus}.defaultCollapsed\`,
          "railDefaultCollapsedInvalid",
        );
      }
    }

    for (const [index, command] of ((raw.contributes.commands ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.commands[\${index}]\`;
      if (!isRecord(command)) return fail(folder, locus, "commandObject");
      const extra = firstExtraKey(command, COMMAND_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (!stringValue(command.id)) return fail(folder, locus, "commandIdMissing");
      if (!stringValue(command.title)) {
        return fail(folder, \`\${locus}.title\`, "commandTitleMissing");
      }
    }

    const seenProjectIntegrationIds = new Set<string>();
    const seenPageComponentIds = new Set<string>();
    for (const [index, integration] of ((raw.contributes.projectIntegrations ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.projectIntegrations[\${index}]\`;
      if (!isRecord(integration)) return fail(folder, locus, "projectIntegrationObject");
      const extra = firstExtraKey(integration, PROJECT_INTEGRATION_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (integration.id !== "action-board" && integration.id !== "nexus" && integration.id !== "changes") {
        return fail(folder, \`\${locus}.id\`, "projectIntegrationIdInvalid");
      }
      if (seenProjectIntegrationIds.has(integration.id)) {
        return fail(folder, locus, "surfaceDuplicateId", \`duplicate project integration id "\${integration.id}"\`);
      }
      seenProjectIntegrationIds.add(integration.id);
      const expectedContract = integration.id === "action-board"
        ? "lens.project-action-board"
        : integration.id === "nexus"
          ? "lens.project-nexus"
          : "lens.project-changes";
      if (integration.contract !== expectedContract) {
        return fail(folder, \`\${locus}.contract\`, "projectIntegrationContractInvalid");
      }
      if (
        typeof integration.version !== "number" ||
        !Number.isInteger(integration.version) ||
        integration.version < 1
      ) {
        return fail(folder, \`\${locus}.version\`, "projectIntegrationVersionInvalid");
      }
      if (!stringValue(integration.title)) {
        return fail(folder, \`\${locus}.title\`, "projectIntegrationTitleMissing");
      }
      if (!stringValue(integration.goToLabel)) {
        return fail(folder, \`\${locus}.goToLabel\`, "projectIntegrationGoToLabelMissing");
      }
      if (integration.runtimeLinks !== undefined) {
        const linksLocus = \`\${locus}.runtimeLinks\`;
        if (!isRecord(integration.runtimeLinks)) {
          return fail(folder, linksLocus, "projectIntegrationRuntimeLinksObject");
        }
        const linksExtra = firstExtraKey(
          integration.runtimeLinks,
          PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS,
        );
        if (linksExtra) return fail(folder, \`\${linksLocus}.\${linksExtra}\`, "extraField");
        const write = integration.runtimeLinks.write;
        if (!Array.isArray(write) || write.length === 0) {
          return fail(folder, \`\${linksLocus}.write\`, "projectIntegrationRuntimeLinksWriteInvalid");
        }
        const seenKinds = new Set<string>();
        for (const [kindIndex, kind] of (write as unknown[]).entries()) {
          const kindLocus = \`\${linksLocus}.write[\${kindIndex}]\`;
          if (typeof kind !== "string" || !RUNTIME_LINK_KIND_PATTERN.test(kind)) {
            return fail(folder, kindLocus, "projectIntegrationRuntimeLinkKindInvalid");
          }
          if (seenKinds.has(kind)) {
            return fail(
              folder,
              kindLocus,
              "projectIntegrationRuntimeLinkKindDuplicate",
              \`duplicate runtime link kind "\${kind}"\`,
            );
          }
          seenKinds.add(kind);
        }
      }
      const pmKind = integration.projectManagerKind;
      if (pmKind !== undefined && (typeof pmKind !== "string" || !RUNTIME_LINK_KIND_PATTERN.test(pmKind))) {
        return fail(folder, \`\${locus}.projectManagerKind\`, "projectIntegrationRuntimeLinkKindInvalid");
      }
      if (integration.fleet !== undefined) {
        const fleetLocus = \`\${locus}.fleet\`;
        if (!isRecord(integration.fleet)) {
          return fail(folder, fleetLocus, "projectIntegrationFleetObject");
        }
        const fleetExtra = firstExtraKey(integration.fleet, PROJECT_INTEGRATION_FLEET_FIELDS);
        if (fleetExtra) return fail(folder, \`\${fleetLocus}.\${fleetExtra}\`, "extraField");
        const fleetKinds = integration.fleet.kinds;
        if (!Array.isArray(fleetKinds) || fleetKinds.length === 0) {
          return fail(folder, \`\${fleetLocus}.kinds\`, "projectIntegrationFleetKindsInvalid");
        }
        const seenFleetKinds = new Set<string>();
        for (const [kindIndex, kind] of (fleetKinds as unknown[]).entries()) {
          const kindLocus = \`\${fleetLocus}.kinds[\${kindIndex}]\`;
          if (typeof kind !== "string" || !RUNTIME_LINK_KIND_PATTERN.test(kind)) {
            return fail(folder, kindLocus, "projectIntegrationRuntimeLinkKindInvalid");
          }
          if (seenFleetKinds.has(kind)) {
            return fail(
              folder,
              kindLocus,
              "projectIntegrationRuntimeLinkKindDuplicate",
              \`duplicate runtime link kind "\${kind}"\`,
            );
          }
          seenFleetKinds.add(kind);
        }
        const fleetLabel = integration.fleet.label;
        if (
          typeof fleetLabel !== "string" ||
          fleetLabel.trim().length === 0 ||
          Array.from(fleetLabel).length > PROJECT_INTEGRATION_FLEET_LABEL_MAX_LENGTH ||
          FLEET_LABEL_CONTROL.test(fleetLabel)
        ) {
          return fail(folder, \`\${fleetLocus}.label\`, "projectIntegrationFleetLabelInvalid");
        }
      }
      if (integration.pageComponents !== undefined) {
        const components = integration.pageComponents;
        const pageLocus = locus + ".pageComponents";
        if (!integration.fleet || !Array.isArray(components) || !components.length) {
          return fail(folder, pageLocus, "projectPageComponentsInvalid");
        }
        for (const [offset, component] of (components as unknown[]).entries()) {
          const entryLocus = pageLocus + "[" + offset + "]";
          if (!isRecord(component) || typeof component.id !== "string" ||
              !PAGE_COMPONENT_ID_PATTERN.test(component.id) ||
              component.version !== ${c.pageComponentVersion} || component.source !== ${q(c.pageComponentSource)}) {
            return fail(folder, entryLocus, "projectPageComponentInvalid");
          }
          const extra = firstExtraKey(component, PAGE_COMPONENT_FIELDS);
          if (extra !== null) return fail(folder, entryLocus + "." + extra, "extraField");
          if (seenPageComponentIds.has(component.id)) {
            return fail(folder, entryLocus + ".id", "projectPageComponentDuplicate");
          }
          seenPageComponentIds.add(component.id);
        }
      }
      if (integration.projectTab !== undefined) {
        const tabLocus = \`\${locus}.projectTab\`;
        if (!isRecord(integration.projectTab)) {
          return fail(folder, tabLocus, "projectIntegrationProjectTabObject");
        }
        const tabExtra = firstExtraKey(integration.projectTab, PROJECT_INTEGRATION_PROJECT_TAB_FIELDS);
        if (tabExtra) return fail(folder, \`\${tabLocus}.\${tabExtra}\`, "extraField");
        const tabLabel = integration.projectTab.label;
        if (
          typeof tabLabel !== "string" ||
          tabLabel.trim().length === 0 ||
          Array.from(tabLabel).length > PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH ||
          FLEET_LABEL_CONTROL.test(tabLabel)
        ) {
          return fail(folder, \`\${tabLocus}.label\`, "projectIntegrationProjectTabLabelInvalid");
        }
      }
    }

    const rawAgentTools = (raw.contributes.agentTools ?? []) as unknown[];
    if (rawAgentTools.length > AGENT_TOOLS_MAX_ITEMS) {
      return fail(folder, "lens-plugin.json#contributes.agentTools", "agentToolsTooMany");
    }
    if (rawAgentTools.length > 0) {
      if (!capabilities.includes("mcp:tools")) {
        return fail(folder, "lens-plugin.json#contributes.agentTools", "agentToolCapability");
      }
      if (!isRecord(raw.backend)) {
        return fail(folder, "lens-plugin.json#contributes.agentTools", "agentToolBackendRequired");
      }
    }
    const toolNamespace = pluginNamespace(id);
    const seenAgentToolIds = new Set<string>();
    const validateAgentToolSchema = (schemaValue: unknown): string | null => {
      if (!isRecord(schemaValue) || schemaValue.type !== "object" || schemaValue.additionalProperties !== false) {
        return 'schema must be an object with "additionalProperties": false';
      }
      try {
        validateInteropSchema(schemaValue);
      } catch (err) {
        return err instanceof Error ? err.message : "invalid schema";
      }
      return null;
    };
    for (const [index, tool] of rawAgentTools.entries()) {
      const locus = \`lens-plugin.json#contributes.agentTools[\${index}]\`;
      if (!isRecord(tool)) {
        return fail(folder, locus, "agentToolObject");
      }
      const extra = firstExtraKey(tool, AGENT_TOOL_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (typeof tool.id !== "string" || !AGENT_TOOL_ID_PATTERN.test(tool.id)) {
        return fail(folder, \`\${locus}.id\`, "agentToolIdInvalid");
      }
      if (seenAgentToolIds.has(tool.id)) {
        return fail(folder, \`\${locus}.id\`, "agentToolDuplicateId", \`duplicate agent tool id "\${tool.id}"\`);
      }
      seenAgentToolIds.add(tool.id);
      if (
        typeof tool.title !== "string" ||
        tool.title.trim().length === 0 ||
        Array.from(tool.title).length > AGENT_TOOL_TITLE_MAX_LENGTH ||
        FLEET_LABEL_CONTROL.test(tool.title)
      ) {
        return fail(folder, \`\${locus}.title\`, "agentToolTitleInvalid");
      }
      if (
        typeof tool.description !== "string" ||
        tool.description.trim().length === 0 ||
        Array.from(tool.description).length > AGENT_TOOL_DESCRIPTION_MAX_LENGTH
      ) {
        return fail(folder, \`\${locus}.description\`, "agentToolDescriptionInvalid");
      }
      if (
        typeof tool.command !== "string" ||
        tool.command.length > AGENT_TOOL_COMMAND_MAX_LENGTH ||
        !AGENT_TOOL_COMMAND_PATTERN.test(tool.command)
      ) {
        return fail(folder, \`\${locus}.command\`, "agentToolCommandInvalid");
      }
      const cmdDomain = tool.command.split(".")[0];
      if (cmdDomain !== toolNamespace) {
        return fail(
          folder,
          \`\${locus}.command\`,
          "agentToolCommandNamespace",
          \`command "\${tool.command}" targets foreign namespace "\${cmdDomain}" (expected "\${toolNamespace}.*")\`,
        );
      }
      if (typeof tool.effect !== "string" || !(AGENT_TOOL_EFFECTS as readonly string[]).includes(tool.effect)) {
        return fail(folder, \`\${locus}.effect\`, "agentToolEffectInvalid");
      }
      if (
        typeof tool.resourceScope !== "string" ||
        tool.resourceScope.length > AGENT_TOOL_SCOPE_MAX_LENGTH ||
        !AGENT_TOOL_SCOPE_PATTERN.test(tool.resourceScope)
      ) {
        return fail(folder, \`\${locus}.resourceScope\`, "agentToolScopeInvalid");
      }
      if (!tool.resourceScope.startsWith(\`mcp:\${toolNamespace}/\`)) {
        return fail(
          folder,
          \`\${locus}.resourceScope\`,
          "agentToolScopeNamespace",
          \`resourceScope "\${tool.resourceScope}" does not belong to namespace "mcp:\${toolNamespace}/"\`,
        );
      }
      if (tool.timeoutMs !== undefined) {
        if (
          typeof tool.timeoutMs !== "number" ||
          !Number.isInteger(tool.timeoutMs) ||
          tool.timeoutMs < AGENT_TOOL_TIMEOUT_MIN ||
          tool.timeoutMs > AGENT_TOOL_TIMEOUT_MAX
        ) {
          return fail(folder, \`\${locus}.timeoutMs\`, "agentToolTimeoutInvalid");
        }
      }
      const inputErr = validateAgentToolSchema(tool.inputSchema);
      if (inputErr) {
        return fail(folder, \`\${locus}.inputSchema\`, "agentToolInputSchemaInvalid", inputErr);
      }
      if (tool.outputSchema !== undefined) {
        const outputErr = validateAgentToolSchema(tool.outputSchema);
        if (outputErr) {
          return fail(folder, \`\${locus}.outputSchema\`, "agentToolOutputSchemaInvalid", outputErr);
        }
      }
    }

    for (const [index, setting] of ((raw.contributes.settings ?? []) as unknown[]).entries()) {
      const locus = \`lens-plugin.json#contributes.settings[\${index}]\`;
      if (!isRecord(setting)) return fail(folder, locus, "settingObject");
      const extra = firstExtraKey(setting, SETTING_FIELDS);
      if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
      if (!stringValue(setting.id)) return fail(folder, locus, "settingIdMissing");
      if (!stringValue(setting.title)) {
        return fail(folder, \`\${locus}.title\`, "settingTitleMissing");
      }
      if (!stringValue(setting.category)) {
        return fail(folder, \`\${locus}.category\`, "settingCategoryMissing");
      }
      if (!stringValue(setting.surfaceId)) {
        return fail(folder, \`\${locus}.surfaceId\`, "settingSurfaceMissing");
      }
      if (
        setting.keywords !== undefined &&
        !stringArray(setting.keywords)
      ) {
        return fail(folder, \`\${locus}.keywords\`, "settingKeywordsInvalid");
      }
      const sections = new Set<string>();
      const rows = new Set<string>();
      for (const kind of ["sections", "rows"] as const) {
        const items = setting[kind];
        if (items === undefined) continue;
        if (!Array.isArray(items)) return fail(folder, locus, "settingSectionsInvalid");
        const isRow = kind === "rows";
        const fields = isRow ? ${json(c.rowFields)} : ${json(c.sectionFields)};
        const seen = isRow ? rows : sections;
        for (const item of items) {
          if (!isRecord(item) || firstExtraKey(item, fields)) return fail(folder, locus, "settingSectionsInvalid");
          const key = stringValue(isRow ? item.id : item.key);
          if (!key || /[/?#\\s]/.test(key) || seen.has(key) ||
              !stringValue(isRow ? item.label : item.title)?.trim() ||
              (isRow && !sections.has(stringValue(item.section) ?? "")) ||
              (item.keywords !== undefined && !stringArray(item.keywords))) {
            return fail(folder, locus, "settingSectionsInvalid");
          }
          seen.add(key);
        }
      }
      if ((setting.sectionTabs !== undefined && typeof setting.sectionTabs !== "boolean") ||
          (setting.sectionTabs && !sections.size)) return fail(folder, locus, "settingSectionsInvalid");
      if (setting.rail !== undefined) {
        if (!isRecord(setting.rail)) {
          return fail(folder, \`\${locus}.rail\`, "settingRailInvalid");
        }
        const railExtra = firstExtraKey(setting.rail, SETTING_RAIL_FIELDS);
        if (railExtra) {
          return fail(folder, \`\${locus}.rail.\${railExtra}\`, "extraField");
        }
        if (!stringValue(setting.rail.label)) {
          return fail(folder, \`\${locus}.rail\`, "settingRailLabelMissing");
        }
        if (
          setting.rail.icon !== undefined &&
          typeof setting.rail.icon !== "string"
        ) {
          return fail(folder, \`\${locus}.rail.icon\`, "settingRailInvalid");
        }
        if (
          setting.rail.group !== undefined &&
          typeof setting.rail.group !== "string"
        ) {
          return fail(folder, \`\${locus}.rail.group\`, "settingRailInvalid");
        }
        if (
          setting.rail.order !== undefined &&
          typeof setting.rail.order !== "number"
        ) {
          return fail(folder, \`\${locus}.rail.order\`, "settingRailOrderInvalid");
        }
      }
      if (setting.dataBoundary !== "plugin") {
        return fail(folder, \`\${locus}.dataBoundary\`, "settingDataBoundaryInvalid");
      }
    }
  }

  if (raw.frontend !== undefined) {
    if (!isRecord(raw.frontend)) {
      return fail(folder, "lens-plugin.json#frontend", "frontendObject");
    }
    const extra = firstExtraKey(raw.frontend, FRONTEND_FIELDS);
    if (extra) return fail(folder, \`lens-plugin.json#frontend.\${extra}\`, "extraField");
    if (!stringValue(raw.frontend.entry)) {
      return fail(folder, "lens-plugin.json#frontend.entry", "frontendEntry");
    }
  }

  if (raw.backend !== undefined) {
    if (!isRecord(raw.backend)) {
      return fail(folder, "lens-plugin.json#backend", "backendObject");
    }
    if (raw.backend.kind !== "python" && raw.backend.kind !== "process") {
      return fail(folder, "lens-plugin.json#backend.kind", "backendKindInvalid");
    }
    const allowed =
      raw.backend.kind === "python" ? BACKEND_PYTHON_FIELDS : BACKEND_PROCESS_FIELDS;
    const extra = firstExtraKey(raw.backend, allowed);
    if (extra) return fail(folder, \`lens-plugin.json#backend.\${extra}\`, "extraField");
    if (raw.backend.kind === "python" && !stringValue(raw.backend.module)) {
      return fail(folder, "lens-plugin.json#backend", "backendPythonModule");
    }
    if (
      raw.backend.kind === "process" &&
      (!stringArray(raw.backend.command) || raw.backend.command.length === 0)
    ) {
      return fail(folder, "lens-plugin.json#backend", "backendProcessCommand");
    }
  }

  const sidecars = raw.sidecars ?? [];
  if (!Array.isArray(sidecars)) {
    return fail(folder, "lens-plugin.json#sidecars", "sidecarsArray");
  }
  if (sidecars.length > 0 && !(capabilities as unknown[]).includes("sidecar")) {
    return fail(folder, "lens-plugin.json#sidecars", "sidecarCapability");
  }
  for (const [index, sidecar] of (sidecars as unknown[]).entries()) {
    const locus = \`lens-plugin.json#sidecars[\${index}]\`;
    if (!isRecord(sidecar)) return fail(folder, locus, "sidecarObject");
    const extra = firstExtraKey(sidecar, SIDECAR_FIELDS);
    if (extra) return fail(folder, \`\${locus}.\${extra}\`, "extraField");
    if (!stringValue(sidecar.id)) return fail(folder, locus, "sidecarIdMissing");
    if (!stringArray(sidecar.command) || sidecar.command.length === 0) {
      return fail(folder, \`\${locus}.command\`, "sidecarCommandInvalid");
    }
    if (sidecar.health === undefined) {
      return fail(folder, \`\${locus}.health\`, "sidecarHealthMissing");
    }
    if (!isRecord(sidecar.health)) {
      return fail(folder, \`\${locus}.health\`, "sidecarHealthObject");
    }
    const healthExtra = firstExtraKey(sidecar.health, HEALTH_FIELDS);
    if (healthExtra) return fail(folder, \`\${locus}.health.\${healthExtra}\`, "extraField");
    if (sidecar.health.kind !== "http") {
      return fail(folder, \`\${locus}.health.kind\`, "sidecarHealthKind");
    }
    if (!stringValue(sidecar.health.url)) {
      return fail(folder, \`\${locus}.health.url\`, "sidecarHealthUrl");
    }
    if (
      typeof sidecar.restart !== "string" ||
      !SIDECAR_RESTART_POLICIES.includes(sidecar.restart as SidecarRestartPolicy)
    ) {
      return fail(folder, \`\${locus}.restart\`, "sidecarRestart");
    }
    if (
      sidecar.env !== undefined &&
      (!isRecord(sidecar.env) || !hasOnlyStringValues(sidecar.env))
    ) {
      return fail(folder, \`\${locus}.env\`, "sidecarEnv");
    }
  }
  if (raw.activation !== undefined && !stringArray(raw.activation)) {
    return fail(folder, "lens-plugin.json#activation", "activationArray");
  }

  if (raw.uses !== undefined &&
      (!stringArray(raw.uses) || raw.uses.some(name => !PROVIDED_LIBRARIES.includes(name)))) {
    return fail(folder, "lens-plugin.json#uses", "usesInvalid");
  }

  const requiresList: string[] = [];
  if (raw.requires !== undefined) {
    if (!Array.isArray(raw.requires)) {
      return fail(folder, "lens-plugin.json#requires", "requiresArray");
    }
    for (const [rIdx, reqId] of (raw.requires as unknown[]).entries()) {
      if (typeof reqId !== "string" || !PLUGIN_ID_PATTERN.test(reqId)) {
        return fail(folder, \`lens-plugin.json#requires[\${rIdx}]\`, "requiresInvalid");
      }
      requiresList.push(reqId);
    }
  }

  if (raw.data !== undefined) {
    if (!isRecord(raw.data)) {
      return fail(folder, "lens-plugin.json#data", "dataObject");
    }
    if (!(capabilities as unknown[]).includes("storage:data")) {
      return fail(folder, "lens-plugin.json#data", "dataCapability");
    }
    const extraData = firstExtraKey(raw.data, DATA_FIELDS);
    if (extraData) return fail(folder, \`lens-plugin.json#data.\${extraData}\`, "extraField");

    const stores = raw.data.stores ?? [];
    if (!Array.isArray(stores)) {
      return fail(folder, "lens-plugin.json#data.stores", "dataStoresArray");
    }
    const seenSlugs = new Set<string>();
    for (const [sIdx, store] of (stores as unknown[]).entries()) {
      const sLocus = \`lens-plugin.json#data.stores[\${sIdx}]\`;
      if (!isRecord(store)) return fail(folder, sLocus, "dataStoreObject");
      const extraStore = firstExtraKey(store, DATA_STORE_FIELDS);
      if (extraStore) return fail(folder, \`\${sLocus}.\${extraStore}\`, "extraField");
      if (typeof store.slug !== "string" || !DATA_STORE_SLUG_PATTERN.test(store.slug)) {
        return fail(folder, \`\${sLocus}.slug\`, "dataStoreSlugInvalid");
      }
      if (seenSlugs.has(store.slug)) {
        return fail(folder, \`\${sLocus}.slug\`, "dataStoreSlugDuplicate");
      }
      seenSlugs.add(store.slug);
      if (
        typeof store.durability !== "string" ||
        !(PLUGIN_DATA_DURABILITIES as readonly string[]).includes(store.durability)
      ) {
        return fail(folder, \`\${sLocus}.durability\`, "dataStoreDurabilityInvalid");
      }
      if (
        store.storageClass !== undefined &&
        (typeof store.storageClass !== "string" ||
          !(PLUGIN_DATA_STORAGE_CLASSES as readonly string[]).includes(store.storageClass))
      ) {
        return fail(folder, \`\${sLocus}.storageClass\`, "dataStoreStorageClassInvalid");
      }
      if (
        store.retention !== undefined &&
        (typeof store.retention !== "string" ||
          !(PLUGIN_DATA_RETENTIONS as readonly string[]).includes(store.retention))
      ) {
        return fail(folder, \`\${sLocus}.retention\`, "dataStoreRetentionInvalid");
      }
      if (
        store.schemaVersion !== undefined &&
        (typeof store.schemaVersion !== "number" ||
          !Number.isInteger(store.schemaVersion) ||
          store.schemaVersion < 1)
      ) {
        return fail(folder, \`\${sLocus}.schemaVersion\`, "dataStoreSchemaVersionInvalid");
      }
      if (
        store.sharedAccess !== undefined &&
        (typeof store.sharedAccess !== "string" ||
          !(PLUGIN_DATA_SHARED_ACCESSES as readonly string[]).includes(store.sharedAccess))
      ) {
        return fail(folder, \`\${sLocus}.sharedAccess\`, "dataStoreSharedAccessInvalid");
      }
      const tables = store.tables ?? [];
      if (
        !Array.isArray(tables) ||
        !(tables as unknown[]).every(
          (t) => typeof t === "string" && DATA_COLLECTION_NAME_PATTERN.test(t),
        )
      ) {
        return fail(folder, \`\${sLocus}.tables\`, "dataStoreTablesInvalid");
      }
      const storeCollections = store.collections ?? [];
      if (!Array.isArray(storeCollections) || (storeCollections.length === 0 && tables.length === 0)) {
        return fail(folder, \`\${sLocus}.collections\`, "dataStoreCollectionsInvalid");
      }
      const seenCols = new Set<string>();
      for (const [cIdx, col] of (storeCollections as unknown[]).entries()) {
        const cLocus = \`\${sLocus}.collections[\${cIdx}]\`;
        if (!isRecord(col)) return fail(folder, cLocus, "dataCollectionObject");
        const extraCol = firstExtraKey(col, DATA_COLLECTION_FIELDS);
        if (extraCol) return fail(folder, \`\${cLocus}.\${extraCol}\`, "extraField");
        if (typeof col.name !== "string" || !DATA_COLLECTION_NAME_PATTERN.test(col.name)) {
          return fail(folder, \`\${cLocus}.name\`, "dataCollectionNameInvalid");
        }
        if (seenCols.has(col.name)) {
          return fail(folder, \`\${cLocus}.name\`, "dataCollectionNameDuplicate");
        }
        seenCols.add(col.name);
        if (
          typeof col.base !== "string" ||
          !(PLUGIN_DATA_BASES as readonly string[]).includes(col.base)
        ) {
          return fail(folder, \`\${cLocus}.base\`, "dataCollectionBaseInvalid");
        }
        if (col.extensible !== undefined && typeof col.extensible !== "boolean") {
          return fail(folder, \`\${cLocus}.extensible\`, "dataCollectionExtensibleInvalid");
        }
        if (col.extensible === true && col.base === "LensKV") {
          return fail(folder, \`\${cLocus}.extensible\`, "dataCollectionKvExtensible");
        }
        if (
          col.retention !== undefined &&
          (typeof col.retention !== "string" ||
            !(PLUGIN_DATA_RETENTIONS as readonly string[]).includes(col.retention))
        ) {
          return fail(folder, \`\${cLocus}.retention\`, "dataStoreRetentionInvalid");
        }
        if (
          col.vectorDim !== undefined &&
          (typeof col.vectorDim !== "number" ||
            !Number.isInteger(col.vectorDim) ||
            col.vectorDim < 1 ||
            col.vectorDim > 4096)
        ) {
          return fail(folder, \`\${cLocus}.vectorDim\`, "dataCollectionVectorDimInvalid");
        }
        if (col.indexes !== undefined) {
          if (!Array.isArray(col.indexes)) {
            return fail(folder, \`\${cLocus}.indexes\`, "dataCollectionIndexesInvalid");
          }
          for (const idxSpec of col.indexes as unknown[]) {
            if (
              !Array.isArray(idxSpec) ||
              idxSpec.length === 0 ||
              !idxSpec.every((f) => typeof f === "string" && DATA_FIELD_NAME_PATTERN.test(f))
            ) {
              return fail(folder, \`\${cLocus}.indexes\`, "dataCollectionIndexesInvalid");
            }
          }
        }
        if (col.writableBy !== undefined) {
          if (
            !Array.isArray(col.writableBy) ||
            !(col.writableBy as unknown[]).every(
              (v) => typeof v === "string" && (v === "*" || PLUGIN_ID_PATTERN.test(v)),
            )
          ) {
            return fail(folder, \`\${cLocus}.writableBy\`, "dataCollectionWritableByInvalid");
          }
        }
        if (col.immutableDeleteKinds !== undefined) {
          if (
            !Array.isArray(col.immutableDeleteKinds) ||
            !(col.immutableDeleteKinds as unknown[]).every(
              (v) => typeof v === "string" && v.trim().length > 0,
            )
          ) {
            return fail(
              folder,
              \`\${cLocus}.immutableDeleteKinds\`,
              "dataCollectionImmutableDeleteKindsInvalid",
            );
          }
        }
      }
      const exportsList = store.exports ?? [];
      if (!Array.isArray(exportsList)) {
        return fail(folder, \`\${sLocus}.exports\`, "dataExportsArray");
      }
      const seenExports = new Set<string>();
      for (const [eIdx, exp] of (exportsList as unknown[]).entries()) {
        const eLocus = \`\${sLocus}.exports[\${eIdx}]\`;
        if (!isRecord(exp)) return fail(folder, eLocus, "dataExportObject");
        const extraExp = firstExtraKey(exp, DATA_EXPORT_FIELDS);
        if (extraExp) return fail(folder, \`\${eLocus}.\${extraExp}\`, "extraField");
        if (typeof exp.name !== "string" || !DATA_EXPORT_NAME_PATTERN.test(exp.name)) {
          return fail(folder, \`\${eLocus}.name\`, "dataExportNameInvalid");
        }
        if (seenExports.has(exp.name)) {
          return fail(folder, \`\${eLocus}.name\`, "dataExportNameDuplicate");
        }
        seenExports.add(exp.name);
        if (typeof exp.collection !== "string" || !seenCols.has(exp.collection)) {
          return fail(folder, \`\${eLocus}.collection\`, "dataExportCollectionUnknown");
        }
        if (exp.mode !== undefined && exp.mode !== "read") {
          return fail(folder, \`\${eLocus}.mode\`, "dataExportModeInvalid");
        }
        if (exp.allow !== undefined) {
          if (
            !Array.isArray(exp.allow) ||
            exp.allow.length === 0 ||
            !(exp.allow as unknown[]).every(
              (v) => typeof v === "string" && (v === "*" || PLUGIN_ID_PATTERN.test(v)),
            )
          ) {
            return fail(folder, \`\${eLocus}.allow\`, "dataExportAllowInvalid");
          }
        }
      }
    }

    const files = raw.data.files ?? [];
    if (!Array.isArray(files)) {
      return fail(folder, "lens-plugin.json#data.files", "dataFilesArray");
    }
    const seenFiles = new Set<string>();
    for (const [fIdx, fileDecl] of (files as unknown[]).entries()) {
      const fLocus = \`lens-plugin.json#data.files[\${fIdx}]\`;
      if (!isRecord(fileDecl)) return fail(folder, fLocus, "dataFileObject");
      const extraFile = firstExtraKey(fileDecl, DATA_FILE_FIELDS);
      if (extraFile) return fail(folder, \`\${fLocus}.\${extraFile}\`, "extraField");
      if (typeof fileDecl.name !== "string" || !DATA_FILE_NAME_PATTERN.test(fileDecl.name)) {
        return fail(folder, \`\${fLocus}.name\`, "dataFileNameInvalid");
      }
      if (seenFiles.has(fileDecl.name)) {
        return fail(folder, \`\${fLocus}.name\`, "dataFileNameDuplicate");
      }
      seenFiles.add(fileDecl.name);
      if (
        typeof fileDecl.storageClass !== "string" ||
        !(PLUGIN_DATA_STORAGE_CLASSES as readonly string[]).includes(fileDecl.storageClass)
      ) {
        return fail(folder, \`\${fLocus}.storageClass\`, "dataStoreStorageClassInvalid");
      }
      if (
        fileDecl.retention !== undefined &&
        (typeof fileDecl.retention !== "string" ||
          !(PLUGIN_DATA_RETENTIONS as readonly string[]).includes(fileDecl.retention))
      ) {
        return fail(folder, \`\${fLocus}.retention\`, "dataStoreRetentionInvalid");
      }
    }

    const extensions = raw.data.extensions ?? [];
    if (!Array.isArray(extensions)) {
      return fail(folder, "lens-plugin.json#data.extensions", "dataExtensionsArray");
    }
    for (const [xIdx, ext] of (extensions as unknown[]).entries()) {
      const xLocus = \`lens-plugin.json#data.extensions[\${xIdx}]\`;
      if (!isRecord(ext)) return fail(folder, xLocus, "dataExtensionObject");
      const extraExt = firstExtraKey(ext, DATA_EXTENSION_FIELDS);
      if (extraExt) return fail(folder, \`\${xLocus}.\${extraExt}\`, "extraField");
      if (typeof ext.targetPlugin !== "string" || !PLUGIN_ID_PATTERN.test(ext.targetPlugin)) {
        return fail(folder, \`\${xLocus}.targetPlugin\`, "dataExtensionTargetPluginInvalid");
      }
      if (ext.targetPlugin !== id && !requiresList.includes(ext.targetPlugin)) {
        return fail(folder, \`\${xLocus}.targetPlugin\`, "dataExtensionRequiresMissing");
      }
      if (
        typeof ext.targetCollection !== "string" ||
        !DATA_COLLECTION_NAME_PATTERN.test(ext.targetCollection)
      ) {
        return fail(folder, \`\${xLocus}.targetCollection\`, "dataExtensionTargetCollectionInvalid");
      }
      if (
        ext.targetStore !== undefined &&
        (typeof ext.targetStore !== "string" || !DATA_STORE_SLUG_PATTERN.test(ext.targetStore))
      ) {
        return fail(folder, \`\${xLocus}.targetStore\`, "dataExtensionTargetStoreInvalid");
      }
      if (ext.indexPaths !== undefined) {
        if (
          !Array.isArray(ext.indexPaths) ||
          !(ext.indexPaths as unknown[]).every(
            (p) => typeof p === "string" && DATA_FIELD_NAME_PATTERN.test(p),
          )
        ) {
          return fail(folder, \`\${xLocus}.indexPaths\`, "dataExtensionIndexPathsInvalid");
        }
      }
    }
  }

  pluginNamespace(id);
  return promoted(raw);
}
`;
}

function pyList(values) {
  return `[${values.map((value) => q(value)).join(", ")}]`;
}

function pyTuple(values) {
  return `(${values.map((value) => q(value)).join(", ")}${values.length === 1 ? "," : ""})`;
}

function pyLiteral(values) {
  return `[${values.map((value) => q(value)).join(", ")}]`;
}

function renderPy(c) {
  return `# Generated from src/plugin/schema/lens-plugin-manifest.schema.json.
# Do not edit by hand. Run: node scripts/generate-plugin-schema.mjs

from __future__ import annotations

import re
import json
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from lens.plugin.interop_schema import validate_interop, validate_schema

INTEROP_DEFINITIONS = json.loads(${q(JSON.stringify(c.interopDefinitions))})

PLUGIN_ID_PATTERN_SOURCE = ${q(c.pluginIdPattern)}
PLUGIN_LOGO_PATTERN_SOURCE = ${q(c.pluginLogoPattern)}
PLUGIN_LOGO_PATTERN = re.compile(PLUGIN_LOGO_PATTERN_SOURCE)
PLUGIN_LOGO_MAX_LENGTH = ${c.pluginLogoMaxLength}
PLUGIN_OPEN_CAP_PATTERN_SOURCE = ${q(c.pluginOpenCapPattern)}
PLUGIN_ID_PATTERN = re.compile(PLUGIN_ID_PATTERN_SOURCE)
PLUGIN_OPEN_CAP_PATTERN = re.compile(PLUGIN_OPEN_CAP_PATTERN_SOURCE)
# Same token rule as Projects runtime link storage (kind, role, owner).
RUNTIME_LINK_KIND_PATTERN_SOURCE = ${q(c.runtimeLinkKindPattern)}
RUNTIME_LINK_KIND_PATTERN = re.compile(RUNTIME_LINK_KIND_PATTERN_SOURCE)

KNOWN_CAPABILITIES: frozenset[str] = frozenset(${pyTuple(c.capabilities)})
PLUGIN_SLOTS = ${pyTuple(c.slots)}
PLUGIN_CHROMES = ${pyTuple(c.chromes)}
SURFACE_HEADER_INSETS = ${pyTuple(c.headerInsets)}
SURFACE_PRESENTATIONS = ${pyTuple(c.surfacePresentations)}
SURFACE_HEADERS = ${pyTuple(c.surfaceHeaders)}
RAIL_BEHAVIORS = ${pyTuple(c.railBehaviors)}
SURFACE_SEATS = ${pyTuple(c.surfaceSeats)}
REGION_CLAIMS = ${pyTuple(c.regionClaims)}
SIDECAR_RESTART_POLICIES = ${pyTuple(c.restartPolicies)}

TOP_LEVEL_FIELDS = frozenset(${pyTuple(c.topFields)})
CONTRIBUTES_FIELDS = frozenset(${pyTuple(c.contributesFields)})
SURFACE_FIELDS = frozenset(${pyTuple(c.surfaceFields)})
RAIL_FIELDS = frozenset(${pyTuple(c.railFields)})
COMMAND_FIELDS = frozenset(${pyTuple(c.commandFields)})
PROJECT_INTEGRATION_FIELDS = frozenset(${pyTuple(c.projectIntegrationFields)})
PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS = frozenset(${pyTuple(c.projectIntegrationRuntimeLinksFields)})
PROJECT_INTEGRATION_FLEET_FIELDS = frozenset(${pyTuple(c.projectIntegrationFleetFields)})
PROJECT_INTEGRATION_FLEET_LABEL_MAX_LENGTH = ${c.projectIntegrationFleetLabelMaxLength}
PAGE_COMPONENT_FIELDS = frozenset(${pyTuple(c.pageComponentFields)})
PAGE_COMPONENT_ID_PATTERN = re.compile(${q(c.pageComponentIdPattern)})
PROJECT_INTEGRATION_PROJECT_TAB_FIELDS = frozenset(${pyTuple(c.projectIntegrationProjectTabFields)})
PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH = ${c.projectIntegrationProjectTabLabelMaxLength}
# Unicode category Cc, as the Projects locator rule.
FLEET_LABEL_CONTROL = re.compile(r"[\\u0000-\\u001f\\u007f-\\u009f]")
AGENT_TOOL_FIELDS = frozenset(${pyTuple(c.agentToolFields)})
AGENT_TOOL_EFFECTS = ${pyTuple(c.agentToolEffects)}
AGENT_TOOL_ID_PATTERN = re.compile(${q(c.agentToolIdPattern)})
AGENT_TOOL_TITLE_MAX_LENGTH = ${c.agentToolTitleMaxLength}
AGENT_TOOL_DESCRIPTION_MAX_LENGTH = ${c.agentToolDescriptionMaxLength}
AGENT_TOOL_COMMAND_PATTERN = re.compile(${q(c.agentToolCommandPattern)})
AGENT_TOOL_COMMAND_MAX_LENGTH = ${c.agentToolCommandMaxLength}
AGENT_TOOL_SCOPE_PATTERN = re.compile(${q(c.agentToolScopePattern)})
AGENT_TOOL_SCOPE_MAX_LENGTH = ${c.agentToolScopeMaxLength}
AGENT_TOOL_TIMEOUT_MIN = ${c.agentToolTimeoutMin}
AGENT_TOOL_TIMEOUT_MAX = ${c.agentToolTimeoutMax}
AGENT_TOOL_TIMEOUT_DEFAULT = ${c.agentToolTimeoutDefault}
AGENT_TOOLS_MAX_ITEMS = ${c.agentToolsMaxItems}
PANE_PICKER_FIELDS = frozenset(${pyTuple(c.panePickerFields)})
PANE_PICKER_HUES = frozenset(${pyTuple(c.panePickerHues)})
PANE_PICKER_DRAWINGS = frozenset(${pyTuple(c.panePickerDrawings)})
REFERENCE_KIND_FIELDS = frozenset(${pyTuple(c.referenceKindFields)})
REFERENCE_KIND_GRAMMARS = frozenset(${pyTuple(c.referenceKindGrammars)})
REFERENCE_KIND_ID_PATTERN = re.compile(${q(c.referenceKindIdPattern)})
REFERENCE_KIND_PREFIX_PATTERN = re.compile(${q(c.referenceKindPrefixPattern)})
FILE_EDITOR_FIELDS = frozenset(${pyTuple(c.fileEditorFields)})
FILE_EDITOR_EXTENSION_PATTERN = re.compile(${q(c.fileEditorExtensionPattern)})
FILE_EDITOR_MAX_EDIT_BYTES_MAX = ${c.fileEditorMaxEditBytesMax}
PEEK_FIELDS = frozenset(${pyTuple(c.peekFields)})
PEEK_ID_PATTERN = re.compile(${q(c.peekIdPattern)})
PEEK_VERSION = ${c.peekVersion}
PEEK_MODES = frozenset(${pyTuple(c.peekModes)})
SETTING_FIELDS = frozenset(${pyTuple(c.settingFields)})
SETTING_RAIL_FIELDS = frozenset(${pyTuple(c.settingRailFields)})
BACKEND_PYTHON_FIELDS = frozenset(${pyTuple(c.backendPythonFields)})
BACKEND_PROCESS_FIELDS = frozenset(${pyTuple(c.backendProcessFields)})
SIDECAR_FIELDS = frozenset(${pyTuple(c.sidecarFields)})
HEALTH_FIELDS = frozenset(${pyTuple(c.healthFields)})
FRONTEND_FIELDS = frozenset(${pyTuple(c.frontendFields)})
PROVIDED_LIBRARIES = frozenset(${pyTuple(c.providedLibraries)})
DATA_FIELDS = frozenset(${pyTuple(c.dataFields)})
DATA_STORE_FIELDS = frozenset(${pyTuple(c.dataStoreFields)})
DATA_COLLECTION_FIELDS = frozenset(${pyTuple(c.dataCollectionFields)})
DATA_EXPORT_FIELDS = frozenset(${pyTuple(c.dataExportFields)})
DATA_EXTENSION_FIELDS = frozenset(${pyTuple(c.dataExtensionFields)})
DATA_FILE_FIELDS = frozenset(${pyTuple(c.dataFileFields)})
DATA_STORE_SLUG_PATTERN = re.compile(${q(c.dataStoreSlugPattern)})
DATA_COLLECTION_NAME_PATTERN = re.compile(${q(c.dataCollectionNamePattern)})
DATA_FIELD_NAME_PATTERN = re.compile(${q(c.dataFieldNamePattern)})
DATA_EXPORT_NAME_PATTERN = re.compile(${q(c.dataExportNamePattern)})
DATA_FILE_NAME_PATTERN = re.compile(${q(c.dataFileNamePattern)})
DATA_DURABILITIES = frozenset(${pyTuple(c.dataDurabilities)})
DATA_STORAGE_CLASSES = frozenset(${pyTuple(c.dataStorageClasses)})
DATA_RETENTIONS = frozenset(${pyTuple(c.dataRetentions)})
DATA_SHARED_ACCESSES = frozenset(${pyTuple(c.dataSharedAccesses)})
DATA_BASES = frozenset(${pyTuple(c.dataBases)})

GATE_FIXES = ${json(c.fixes)}


@dataclass(frozen=True)
class GateViolation:
    plugin_id: str
    locus: str
    problem: str
    fix: str


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class SurfaceContribution(_Model):
    id: str
    label: str
    slot: Literal${pyLiteral(c.slots)} = "main"
    chrome: Literal${pyLiteral(c.chromes)} = "main"
    header_inset: Literal${pyLiteral(c.headerInsets)} | None = Field(
        default=None, alias="headerInset"
    )
    header_right_controls: bool | None = Field(
        default=None, alias="headerRightControls"
    )
    header: Literal${pyLiteral(c.surfaceHeaders)} | None = None
    presentation: Literal${pyLiteral(c.surfacePresentations)} | None = None
    rail_behavior: Literal${pyLiteral(c.railBehaviors)} | None = Field(
        default=None, alias="railBehavior"
    )
    region_claim: Literal${pyLiteral(c.regionClaims)} | None = Field(
        default=None, alias="regionClaim"
    )
    companion_of: str | None = Field(default=None, alias="companionOf")
    listed: bool = True
    seat: Literal${pyLiteral(c.surfaceSeats)} | None = None
    shows_notes: list[str] | None = Field(default=None, alias="showsNotes")
    restorable_params: list[str] | None = Field(
        default=None, alias="restorableParams"
    )
    cardinality: Literal[1] | None = None
    whole_screen: dict | None = Field(default=None, alias="wholeScreen")
    initial_state: dict | None = Field(default=None, alias="initialState")


class RailContribution(_Model):
    id: str
    placement: Literal["section", "takeover", "footer", "workspace"] = "section"
    label: str
    default_collapsed: bool | None = Field(default=None, alias="defaultCollapsed")


class CommandContribution(_Model):
    id: str
    title: str


class ProjectIntegrationRuntimeLinks(_Model):
    write: list[str] = Field(min_length=1)


class ProjectIntegrationFleet(_Model):
    kinds: list[str] = Field(min_length=1)
    label: str = Field(min_length=1)


class ProjectPageComponent(_Model):
    id: str = Field(pattern=${q(c.pageComponentIdPattern)})
    version: Literal[${c.pageComponentVersion}]
    source: Literal[${q(c.pageComponentSource)}]


class ProjectIntegrationProjectTab(_Model):
    label: str = Field(min_length=1)


class ProjectIntegrationContribution(_Model):
    id: Literal["action-board", "nexus", "changes"]
    contract: Literal["lens.project-action-board", "lens.project-nexus", "lens.project-changes"]
    version: int = Field(ge=1)
    title: str
    go_to_label: str = Field(alias="goToLabel")
    runtime_links: ProjectIntegrationRuntimeLinks | None = Field(
        default=None, alias="runtimeLinks"
    )
    fleet: ProjectIntegrationFleet | None = None
    page_components: list[ProjectPageComponent] | None = Field(default=None, alias="pageComponents")
    project_manager_kind: str | None = Field(default=None, alias="projectManagerKind")
    project_tab: ProjectIntegrationProjectTab | None = Field(default=None, alias="projectTab")


class AgentToolContribution(_Model):
    id: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=${c.agentToolTitleMaxLength})
    description: str = Field(min_length=1, max_length=${c.agentToolDescriptionMaxLength})
    command: str = Field(min_length=3, max_length=${c.agentToolCommandMaxLength})
    effect: Literal${pyLiteral(c.agentToolEffects)}
    resource_scope: str = Field(min_length=5, max_length=${c.agentToolScopeMaxLength}, alias="resourceScope")
    timeout_ms: int = Field(
        default=${c.agentToolTimeoutDefault},
        ge=${c.agentToolTimeoutMin},
        le=${c.agentToolTimeoutMax},
        alias="timeoutMs",
    )
    input_schema: dict = Field(alias="inputSchema")
    output_schema: dict | None = Field(default=None, alias="outputSchema")


class PanePickerContribution(_Model):
    id: str
    title: str
    description: str | None = None
    icon: str | None = None
    category: str | None = None
    order: int | None = None
    at_first: bool = Field(default=True, alias="atFirst")
    hue: Literal${pyLiteral(c.panePickerHues)} | None = None
    drawing: Literal${pyLiteral(c.panePickerDrawings)} | None = None
    live: bool = False
    capabilities: list[str] = Field(default_factory=list)
    surface_id: str = Field(alias="surfaceId")
    default_region: Literal${pyLiteral(c.panePickerRegions)} | None = Field(
        default=None, alias="defaultRegion"
    )
    default_placement: Literal${pyLiteral(c.panePickerPlacements)} | None = Field(
        default=None, alias="defaultPlacement"
    )
    params: dict | None = None
    requires_context: dict | None = Field(default=None, alias="requiresContext")
    pane_context: dict | None = Field(default=None, alias="paneContext")


class ReferenceKindContribution(_Model):
    id: str
    title: str
    grammar: Literal${pyLiteral(c.referenceKindGrammars)}
    prefix: str | None = None
    surface: str


class FileEditorContribution(_Model):
    id: str = Field(min_length=1)
    title: str = Field(min_length=1)
    extensions: list[str] = Field(min_length=1)
    binary_capable: bool = Field(alias="binaryCapable")
    max_edit_bytes: int | None = Field(default=None, ge=1, le=${c.fileEditorMaxEditBytesMax}, alias="maxEditBytes")
    surface: str | None = None


class PeekContribution(_Model):
    id: str = Field(min_length=1)
    version: Literal[${c.peekVersion}]
    mode: Literal${pyLiteral(c.peekModes)}
    reference_kind: str | None = Field(default=None, alias="referenceKind")


class SettingsRailContribution(_Model):
    label: str
    icon: str | None = None
    group: str | None = None
    order: float | None = None


class SettingSection(_Model):
    key: str
    title: str
    keywords: list[str] = Field(default_factory=list)


class SettingRow(_Model):
    id: str
    section: str
    label: str
    keywords: list[str] = Field(default_factory=list)


class SettingContribution(_Model):
    section_tabs: bool = Field(default=False, alias="sectionTabs")
    sections: list[SettingSection] = Field(default_factory=list)
    rows: list[SettingRow] = Field(default_factory=list)
    id: str
    title: str
    description: str | None = None
    category: str
    surface_id: str = Field(alias="surfaceId")
    keywords: list[str] = Field(default_factory=list)
    rail: SettingsRailContribution | None = None
    data_boundary: Literal["plugin"] = Field(alias="dataBoundary")


class Contributions(_Model):
    surfaces: list[SurfaceContribution] = Field(default_factory=list)
    rail: list[RailContribution] = Field(default_factory=list)
    commands: list[CommandContribution] = Field(default_factory=list)
    project_integrations: list[ProjectIntegrationContribution] = Field(
        default_factory=list, alias="projectIntegrations"
    )
    agent_tools: list[AgentToolContribution] = Field(
        default_factory=list, alias="agentTools"
    )
    settings: list[SettingContribution] = Field(default_factory=list)
    pane_picker: list[PanePickerContribution] = Field(
        default_factory=list, alias="panePicker"
    )
    reference_kinds: list[ReferenceKindContribution] = Field(
        default_factory=list, alias="referenceKinds"
    )
    file_editors: list[FileEditorContribution] = Field(
        default_factory=list, alias="fileEditors"
    )
    peeks: list[PeekContribution] = Field(default_factory=list)


class BackendDecl(_Model):
    kind: Literal["python", "process"]
    module: str | None = None
    command: list[str] | None = None


class SidecarHealth(_Model):
    kind: Literal["http"]
    url: str


class SidecarDecl(_Model):
    id: str
    command: list[str]
    health: SidecarHealth
    restart: Literal${pyLiteral(c.restartPolicies)}
    env: dict[str, str] = Field(default_factory=dict)


class DataSpaceDecl(_Model):
    slug: str
    content: str = "opaque"


class PluginManifest(_Model):
    interop: dict | None = None

    @field_validator("interop", mode="before")
    @classmethod
    def _validate_interop(cls, value):
        problem = validate_interop(value, INTEROP_DEFINITIONS)
        if problem is not None:
            raise ValueError(problem)
        return value

    id: str
    name: str
    version: str
    description: str | None = None
    logo: str | None = None
    kernel: str | None = None
    contributes: Contributions = Field(default_factory=Contributions)
    capabilities: list[str] = Field(default_factory=list)
    frontend: dict | None = None
    backend: BackendDecl | None = None
    sidecars: list[SidecarDecl] = Field(default_factory=list)
    activation: list[str] = Field(default_factory=list)
    data_spaces: list["DataSpaceDecl"] = Field(default_factory=list, alias="dataSpaces")
    requires: list[str] = Field(default_factory=list)
    data: dict | None = None
    uses: list[str] = Field(default_factory=list)
    # lanes: validated with the gate error contract by lens.bus.declarations.
    lanes: list[dict] = Field(default_factory=list)
    lane_uses: list[dict] = Field(default_factory=list, alias="laneUses")

    @property
    def namespace(self) -> str:
        return plugin_namespace(self.id)


def plugin_namespace(plugin_id: str) -> str:
    return plugin_id.rsplit(".", 1)[-1].replace("-", "_")


def agent_tool_wire_name(plugin_id: str, tool_id: str) -> str:
    return f"{plugin_namespace(plugin_id)}__{tool_id}"


def is_fixed_capability(value: str) -> bool:
    return value in KNOWN_CAPABILITIES


def is_plugin_open_capability(value: str) -> bool:
    return bool(PLUGIN_OPEN_CAP_PATTERN.match(value))


def is_capability(value: str) -> bool:
    return is_fixed_capability(value) or is_plugin_open_capability(value)


def _record(value: object) -> dict | None:
    return value if isinstance(value, dict) else None


def _string(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _string_list(value: object) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _extra_key(value: dict, allowed: frozenset[str]) -> str | None:
    for key in value.keys():
        if key not in allowed:
            return str(key)
    return None


def _only_string_values(value: dict) -> bool:
    return all(isinstance(item, str) for item in value.values())


def _gate(
    plugin_id: str,
    locus: str,
    key: str,
    problem: str | None = None,
    exact_fix: str | None = None,
) -> GateViolation:
    entry = GATE_FIXES[key]
    return GateViolation(
        plugin_id=plugin_id,
        locus=locus,
        problem=problem if problem is not None else entry.get("violation", "violated plugin contract"),
        fix=exact_fix if exact_fix is not None else entry["fix"],
    )


def schema_violation_for_raw(folder: str, raw: object) -> GateViolation | None:
    if not isinstance(raw, dict):
        return _gate(folder, "lens-plugin.json", "manifestObject")

    extra = _extra_key(raw, TOP_LEVEL_FIELDS)
    if extra:
        return _gate(folder, f"lens-plugin.json#{extra}", "extraField")

    plugin_id = _string(raw.get("id"))
    if not plugin_id or not PLUGIN_ID_PATTERN.match(plugin_id):
        return _gate(
            folder,
            "lens-plugin.json#id",
            "idInvalid",
            f'"{raw.get("id")}" is not a valid plugin id',
        )
    if plugin_id != folder:
        return _gate(
            folder,
            "lens-plugin.json#id",
            "folderMismatch",
            f'plugin folder "{folder}" must match the manifest id "{plugin_id}"',
            f'Rename the folder to "{plugin_id}"',
        )
    if not _string(raw.get("name")):
        return _gate(folder, "lens-plugin.json#name", "nameMissing")
    if not _string(raw.get("version")):
        return _gate(folder, "lens-plugin.json#version", "versionMissing")
    if "logo" in raw:
        logo = raw["logo"]
        if (
            not isinstance(logo, str)
            or len(logo) > PLUGIN_LOGO_MAX_LENGTH
            or not PLUGIN_LOGO_PATTERN.fullmatch(logo)
        ):
            return _gate(folder, "lens-plugin.json#logo", "logoInvalid")

    capabilities = raw.get("capabilities", [])
    if "interop" in raw:
        problem = validate_interop(raw["interop"], INTEROP_DEFINITIONS)
        if problem is not None:
            return _gate(folder, "lens-plugin.json#interop", "interopInvalid", problem)
    if not isinstance(capabilities, list):
        return _gate(folder, "lens-plugin.json#capabilities", "capabilitiesArray")
    for capability in capabilities:
        if not isinstance(capability, str) or not is_capability(capability):
            return _gate(
                folder,
                "lens-plugin.json#capabilities",
                "unknownCapability",
                f'unknown capability "{capability}"',
            )

    contributes = raw.get("contributes")
    if contributes is not None:
        contributes_record = _record(contributes)
        if contributes_record is None:
            return _gate(folder, "lens-plugin.json#contributes", "contributesObject")
        extra = _extra_key(contributes_record, CONTRIBUTES_FIELDS)
        if extra:
            return _gate(folder, f"lens-plugin.json#contributes.{extra}", "extraField")
        for plane in CONTRIBUTES_FIELDS:
            value = contributes_record.get(plane)
            if value is not None and not isinstance(value, list):
                return _gate(
                    folder,
                    f"lens-plugin.json#contributes.{plane}",
                    "contributionArray",
                    f"contributes.{plane} must be an array",
                )

        seen_surface_ids: set[str] = set()
        for index, surface in enumerate(contributes_record.get("surfaces", [])):
            locus = f"lens-plugin.json#contributes.surfaces[{index}]"
            surface_record = _record(surface)
            if surface_record is None:
                return _gate(folder, locus, "surfaceObject")
            extra = _extra_key(surface_record, SURFACE_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            surface_id = _string(surface_record.get("id"))
            if not surface_id:
                return _gate(folder, locus, "surfaceIdMissing")
            if surface_id in seen_surface_ids:
                return _gate(
                    folder,
                    locus,
                    "surfaceDuplicateId",
                    f'duplicate surface id "{surface_id}"',
                )
            seen_surface_ids.add(surface_id)
            slot = surface_record.get("slot")
            if not isinstance(slot, str) or slot not in PLUGIN_SLOTS:
                return _gate(
                    folder,
                    f"{locus}.slot",
                    "surfaceSlotInvalid",
                    f'slot "{slot}" is not valid',
                )
            header_inset = surface_record.get("headerInset")
            if slot == "main" and header_inset not in SURFACE_HEADER_INSETS:
                return _gate(
                    folder,
                    locus,
                    "surfaceMainHeaderInset",
                    f'surface "{surface_id}" declares slot "main" without headerInset',
                )
            if slot != "main" and "headerInset" in surface_record:
                return _gate(folder, locus, "surfaceNonMainHeaderInset")
            header_right_controls = surface_record.get("headerRightControls")
            if header_right_controls is not None and not isinstance(
                header_right_controls, bool
            ):
                return _gate(
                    folder,
                    f"{locus}.headerRightControls",
                    "surfaceHeaderRightControlsInvalid",
                )
            if slot != "main" and "headerRightControls" in surface_record:
                return _gate(folder, locus, "surfaceNonMainHeaderRightControls")
            if "header" in surface_record and (
                not isinstance(surface_record["header"], str)
                or surface_record["header"] not in SURFACE_HEADERS
            ):
                return _gate(folder, f"{locus}.header", "surfaceHeaderInvalid")
            if not _string(surface_record.get("label")):
                return _gate(folder, locus, "surfaceLabelMissing")
            chrome = surface_record.get("chrome")
            if not isinstance(chrome, str) or chrome not in PLUGIN_CHROMES:
                return _gate(
                    folder,
                    f"{locus}.chrome",
                    "surfaceChromeInvalid",
                    f'chrome "{chrome}" is not valid',
                )
            presentation = surface_record.get("presentation")
            if presentation is not None and presentation not in SURFACE_PRESENTATIONS:
                return _gate(
                    folder,
                    f"{locus}.presentation",
                    "surfacePresentationInvalid",
                )
            if "railBehavior" in surface_record and surface_record["railBehavior"] not in RAIL_BEHAVIORS:
                return _gate(folder, f"{locus}.railBehavior", "surfaceRailBehaviorInvalid")
            region_claim = surface_record.get("regionClaim")
            if region_claim is not None and region_claim not in REGION_CLAIMS:
                return _gate(folder, f"{locus}.regionClaim", "surfaceRegionClaimInvalid")
            listed = surface_record.get("listed")
            if listed is not None and not isinstance(listed, bool):
                return _gate(folder, f"{locus}.listed", "surfaceListedInvalid")
            if "seat" in surface_record and (
                surface_record["seat"] not in SURFACE_SEATS or listed is not False
            ):
                return _gate(folder, f"{locus}.seat", "surfaceSeatInvalid")
            shows_notes = surface_record.get("showsNotes")
            if shows_notes is not None and not _string_list(shows_notes):
                return _gate(folder, f"{locus}.showsNotes", "surfaceShowsNotesInvalid")
            companion_of = surface_record.get("companionOf")
            if companion_of is not None and not isinstance(companion_of, str):
                return _gate(folder, f"{locus}.companionOf", "surfaceCompanionInvalid")
            restorable_params = surface_record.get("restorableParams")
            if restorable_params is not None and not _string_list(restorable_params):
                return _gate(
                    folder,
                    f"{locus}.restorableParams",
                    "surfaceRestorableParamsInvalid",
                )
            cardinality = surface_record.get("cardinality")
            if cardinality is not None and cardinality != 1:
                return _gate(
                    folder,
                    f"{locus}.cardinality",
                    "surfaceCardinalityInvalid",
                )
            initial_state = surface_record.get("initialState")
            if initial_state is not None and not isinstance(initial_state, dict):
                return _gate(
                    folder,
                    f"{locus}.initialState",
                    "surfaceInitialStateInvalid",
                )
            whole_screen = surface_record.get("wholeScreen")
            if whole_screen is not None:
                ws_rec = _record(whole_screen)
                def _ws_left(item: object) -> bool:
                    rec = _record(item)
                    return bool(rec and not _extra_key(rec, ("id", "label", "icon")) and _string(rec.get("id")) and _string(rec.get("label")) and ("icon" not in rec or _string(rec.get("icon"))))
                def _ws_right(item: object) -> bool:
                    rec = _record(item)
                    return bool(rec and not _extra_key(rec, ("id", "label", "defaultOpen")) and _string(rec.get("id")) and _string(rec.get("label")) and ("defaultOpen" not in rec or isinstance(rec.get("defaultOpen"), bool)))
                def _ws_unique_ids(items: list[object]) -> bool:
                    ids = [(_record(x) or {}).get("id") for x in items]
                    return len(ids) == len(set(ids))
                if (
                    ws_rec is None
                    or _extra_key(ws_rec, ("eligible", "leftTabs", "rightTabs"))
                    or ("eligible" in ws_rec and not isinstance(ws_rec.get("eligible"), bool))
                    or ("leftTabs" in ws_rec and (not isinstance(ws_rec.get("leftTabs"), list) or len(ws_rec["leftTabs"]) > 4 or not all(_ws_left(x) for x in ws_rec["leftTabs"]) or not _ws_unique_ids(ws_rec["leftTabs"])))
                    or ("rightTabs" in ws_rec and (not isinstance(ws_rec.get("rightTabs"), list) or len(ws_rec["rightTabs"]) > 4 or not all(_ws_right(x) for x in ws_rec["rightTabs"]) or not _ws_unique_ids(ws_rec["rightTabs"])))
                ):
                    return _gate(folder, f"{locus}.wholeScreen", "surfaceWholeScreenInvalid")

        for index, pane_picker in enumerate(contributes_record.get("panePicker", [])):
            locus = f"lens-plugin.json#contributes.panePicker[{index}]"
            pane_picker_record = _record(pane_picker)
            if pane_picker_record is None:
                return _gate(folder, locus, "panePickerObject")
            extra = _extra_key(pane_picker_record, PANE_PICKER_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            if not _string(pane_picker_record.get("id")):
                return _gate(folder, locus, "panePickerIdMissing")
            if not _string(pane_picker_record.get("title")):
                return _gate(folder, f"{locus}.title", "panePickerTitleMissing")
            pane_surface_id = _string(pane_picker_record.get("surfaceId"))
            if not pane_surface_id:
                return _gate(folder, f"{locus}.surfaceId", "panePickerSurfaceMissing")
            if pane_surface_id not in seen_surface_ids:
                return _gate(
                    folder,
                    f"{locus}.surfaceId",
                    "panePickerSurfaceUnknown",
                    f'unknown surface "{pane_surface_id}"',
                )
            default_region = pane_picker_record.get("defaultRegion")
            if default_region is not None and default_region not in ("main", "right", "floating"):
                return _gate(folder, f"{locus}.defaultRegion", "panePickerRegionInvalid")
            default_placement = pane_picker_record.get("defaultPlacement")
            if default_placement is not None and default_placement not in ("tab", "split"):
                return _gate(folder, f"{locus}.defaultPlacement", "panePickerPlacementInvalid")
            order = pane_picker_record.get("order")
            if (
                (order is not None and (isinstance(order, bool) or not isinstance(order, int)))
                or any(
                    key in pane_picker_record and not isinstance(pane_picker_record[key], bool)
                    for key in ("atFirst", "live")
                )
                or ("hue" in pane_picker_record and pane_picker_record["hue"] not in PANE_PICKER_HUES)
                or ("drawing" in pane_picker_record and pane_picker_record["drawing"] not in PANE_PICKER_DRAWINGS)
            ):
                return _gate(folder, locus, "panePickerLookInvalid")
            params = pane_picker_record.get("params")
            if params is not None and not isinstance(params, dict):
                return _gate(folder, f"{locus}.params", "panePickerParamsInvalid")
            capabilities_needed = pane_picker_record.get("capabilities")
            if capabilities_needed is not None and not _string_list(capabilities_needed):
                return _gate(
                    folder,
                    f"{locus}.capabilities",
                    "panePickerCapabilitiesInvalid",
                )

        seen_reference_kind_ids: set[str] = set()
        seen_reference_grammars: set[str] = set()
        for index, kind in enumerate(contributes_record.get("referenceKinds", [])):
            locus = f"lens-plugin.json#contributes.referenceKinds[{index}]"
            kind_record = _record(kind)
            if kind_record is None:
                return _gate(folder, locus, "referenceKindObject")
            extra = _extra_key(kind_record, REFERENCE_KIND_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            kind_id = kind_record.get("id")
            if not isinstance(kind_id, str) or not REFERENCE_KIND_ID_PATTERN.fullmatch(kind_id):
                return _gate(folder, f"{locus}.id", "referenceKindIdInvalid")
            if not _string(kind_record.get("title")):
                return _gate(folder, f"{locus}.title", "referenceKindTitleMissing")
            grammar = kind_record.get("grammar")
            if not isinstance(grammar, str) or grammar not in REFERENCE_KIND_GRAMMARS:
                return _gate(folder, f"{locus}.grammar", "referenceKindGrammarInvalid")
            prefixed = grammar == "prefixed-hex"
            prefix = kind_record.get("prefix")
            if (
                (not isinstance(prefix, str) or not REFERENCE_KIND_PREFIX_PATTERN.fullmatch(prefix))
                if prefixed
                else "prefix" in kind_record
            ):
                return _gate(folder, f"{locus}.prefix", "referenceKindPrefixInvalid")
            grammar_key = f"prefixed-hex:{prefix}" if prefixed else grammar
            if kind_id in seen_reference_kind_ids or grammar_key in seen_reference_grammars:
                return _gate(folder, locus, "referenceKindDuplicate")
            seen_reference_kind_ids.add(kind_id)
            seen_reference_grammars.add(grammar_key)
            kind_surface = _string(kind_record.get("surface"))
            if not kind_surface or kind_surface not in seen_surface_ids:
                surface_text = kind_record.get("surface")
                return _gate(
                    folder,
                    f"{locus}.surface",
                    "referenceKindSurfaceUnknown",
                    f'unknown surface "{surface_text if isinstance(surface_text, str) else ""}"',
                )

        seen_file_editor_ids: set[str] = set()
        for index, editor in enumerate(contributes_record.get("fileEditors", [])):
            locus = f"lens-plugin.json#contributes.fileEditors[{index}]"
            editor_record = _record(editor)
            if editor_record is None:
                return _gate(folder, locus, "fileEditorObject")
            extra = _extra_key(editor_record, FILE_EDITOR_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            editor_id = _string(editor_record.get("id"))
            if not editor_id:
                return _gate(folder, f"{locus}.id", "fileEditorIdMissing")
            if editor_id in seen_file_editor_ids:
                return _gate(
                    folder,
                    locus,
                    "fileEditorIdDuplicate",
                    f'duplicate file editor id "{editor_id}"',
                )
            seen_file_editor_ids.add(editor_id)
            if not _string(editor_record.get("title")):
                return _gate(folder, f"{locus}.title", "fileEditorTitleMissing")
            extensions = editor_record.get("extensions")
            if not isinstance(extensions, list) or not extensions:
                return _gate(folder, f"{locus}.extensions", "fileEditorExtensionsInvalid")
            seen_exts: set[str] = set()
            for ext_index, ext in enumerate(extensions):
                ext_locus = f"{locus}.extensions[{ext_index}]"
                if not isinstance(ext, str) or not FILE_EDITOR_EXTENSION_PATTERN.fullmatch(ext):
                    return _gate(folder, ext_locus, "fileEditorExtensionInvalid")
                if ext in seen_exts:
                    return _gate(
                        folder,
                        ext_locus,
                        "fileEditorExtensionDuplicate",
                        f'duplicate file editor extension "{ext}"',
                    )
                seen_exts.add(ext)
            if not isinstance(editor_record.get("binaryCapable"), bool):
                return _gate(folder, f"{locus}.binaryCapable", "fileEditorBinaryCapableInvalid")
            max_edit_bytes = editor_record.get("maxEditBytes")
            if ("surface" not in editor_record or "maxEditBytes" in editor_record) and (
                not isinstance(max_edit_bytes, int)
                or isinstance(max_edit_bytes, bool)
                or max_edit_bytes < 1
                or max_edit_bytes > FILE_EDITOR_MAX_EDIT_BYTES_MAX
            ):
                return _gate(folder, f"{locus}.maxEditBytes", "fileEditorMaxEditBytesInvalid")
            if "surface" in editor_record and _string(editor_record.get("surface")) not in seen_surface_ids:
                return _gate(
                    folder,
                    f"{locus}.surface",
                    "fileEditorSurfaceUnknown",
                    f'unknown surface "{editor_record.get("surface")}"',
                )
            editor_ws = editor_record.get("wholeScreen")
            if editor_ws is not None:
                ws_rec = _record(editor_ws)
                def _fe_left(item: object) -> bool:
                    rec = _record(item)
                    return bool(rec and not _extra_key(rec, ("id", "label", "icon")) and _string(rec.get("id")) and _string(rec.get("label")) and ("icon" not in rec or _string(rec.get("icon"))))
                def _fe_right(item: object) -> bool:
                    rec = _record(item)
                    return bool(rec and not _extra_key(rec, ("id", "label", "defaultOpen")) and _string(rec.get("id")) and _string(rec.get("label")) and ("defaultOpen" not in rec or isinstance(rec.get("defaultOpen"), bool)))
                def _fe_unique_ids(items: list[object]) -> bool:
                    ids = [(_record(x) or {}).get("id") for x in items]
                    return len(ids) == len(set(ids))
                if (
                    ws_rec is None
                    or _extra_key(ws_rec, ("eligible", "leftTab", "rightTabs"))
                    or ("eligible" in ws_rec and not isinstance(ws_rec.get("eligible"), bool))
                    or ("leftTab" in ws_rec and not _fe_left(ws_rec.get("leftTab")))
                    or ("rightTabs" in ws_rec and (not isinstance(ws_rec.get("rightTabs"), list) or len(ws_rec["rightTabs"]) > 4 or not all(_fe_right(x) for x in ws_rec["rightTabs"]) or not _fe_unique_ids(ws_rec["rightTabs"])))
                ):
                    return _gate(folder, f"{locus}.wholeScreen", "fileEditorWholeScreenInvalid")

        seen_peek_ids: set[str] = set()
        frontend_rec = _record(raw.get("frontend"))
        has_frontend_entry = bool(frontend_rec and _string(frontend_rec.get("entry")))
        for index, peek in enumerate(contributes_record.get("peeks", [])):
            locus = f"lens-plugin.json#contributes.peeks[{index}]"
            peek_record = _record(peek)
            if peek_record is None:
                return _gate(folder, locus, "peekObject")
            extra = _extra_key(peek_record, PEEK_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            peek_id = peek_record.get("id")
            if not isinstance(peek_id, str) or not PEEK_ID_PATTERN.fullmatch(peek_id):
                return _gate(folder, f"{locus}.id", "peekIdInvalid")
            if peek_id in seen_peek_ids:
                return _gate(
                    folder,
                    locus,
                    "peekDuplicate",
                    f'duplicate peek id "{peek_id}"',
                )
            seen_peek_ids.add(peek_id)
            peek_version = peek_record.get("version")
            if isinstance(peek_version, bool) or peek_version != PEEK_VERSION:
                return _gate(folder, f"{locus}.version", "peekVersionInvalid")
            peek_mode = peek_record.get("mode")
            if not isinstance(peek_mode, str) or peek_mode not in PEEK_MODES:
                return _gate(folder, f"{locus}.mode", "peekModeInvalid")
            if peek_mode == "custom" and not has_frontend_entry:
                return _gate(folder, f"{locus}.mode", "peekCustomModeRequiresFrontend")
            if "referenceKind" in peek_record:
                ref_kind = _string(peek_record.get("referenceKind"))
                if not ref_kind or ref_kind not in seen_reference_kind_ids:
                    raw_rk = peek_record.get("referenceKind")
                    return _gate(
                        folder,
                        f"{locus}.referenceKind",
                        "peekReferenceKindUnknown",
                        f'unknown referenceKind "{raw_rk if isinstance(raw_rk, str) else ""}"',
                    )

        for index, rail in enumerate(contributes_record.get("rail", [])):
            locus = f"lens-plugin.json#contributes.rail[{index}]"
            rail_record = _record(rail)
            if rail_record is None:
                return _gate(folder, locus, "railObject")
            extra = _extra_key(rail_record, RAIL_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            if not _string(rail_record.get("id")):
                return _gate(folder, locus, "railIdMissing")
            if not _string(rail_record.get("label")):
                return _gate(folder, locus, "railLabelMissing")
            if rail_record.get("placement") not in ("section", "takeover", "footer", "workspace"):
                return _gate(folder, f"{locus}.placement", "railPlacementInvalid")
            default_collapsed = rail_record.get("defaultCollapsed")
            if default_collapsed is not None and not isinstance(default_collapsed, bool):
                return _gate(
                    folder,
                    f"{locus}.defaultCollapsed",
                    "railDefaultCollapsedInvalid",
                )

        for index, command in enumerate(contributes_record.get("commands", [])):
            locus = f"lens-plugin.json#contributes.commands[{index}]"
            command_record = _record(command)
            if command_record is None:
                return _gate(folder, locus, "commandObject")
            extra = _extra_key(command_record, COMMAND_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            if not _string(command_record.get("id")):
                return _gate(folder, locus, "commandIdMissing")
            if not _string(command_record.get("title")):
                return _gate(folder, f"{locus}.title", "commandTitleMissing")

        seen_project_integration_ids: set[str] = set()
        seen_page_component_ids: set[str] = set()
        for index, integration in enumerate(contributes_record.get("projectIntegrations", [])):
            locus = f"lens-plugin.json#contributes.projectIntegrations[{index}]"
            integration_record = _record(integration)
            if integration_record is None:
                return _gate(folder, locus, "projectIntegrationObject")
            extra = _extra_key(integration_record, PROJECT_INTEGRATION_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            integration_id = integration_record.get("id")
            if integration_id not in ("action-board", "nexus", "changes"):
                return _gate(folder, f"{locus}.id", "projectIntegrationIdInvalid")
            if integration_id in seen_project_integration_ids:
                return _gate(
                    folder,
                    locus,
                    "surfaceDuplicateId",
                    f'duplicate project integration id "{integration_id}"',
                )
            seen_project_integration_ids.add(integration_id)
            expected_contract = {
                "action-board": "lens.project-action-board",
                "nexus": "lens.project-nexus",
                "changes": "lens.project-changes",
            }[integration_id]
            if integration_record.get("contract") != expected_contract:
                return _gate(folder, f"{locus}.contract", "projectIntegrationContractInvalid")
            version = integration_record.get("version")
            if not isinstance(version, int) or isinstance(version, bool) or version < 1:
                return _gate(folder, f"{locus}.version", "projectIntegrationVersionInvalid")
            if not _string(integration_record.get("title")):
                return _gate(folder, f"{locus}.title", "projectIntegrationTitleMissing")
            if not _string(integration_record.get("goToLabel")):
                return _gate(folder, f"{locus}.goToLabel", "projectIntegrationGoToLabelMissing")
            if "runtimeLinks" in integration_record:
                links_locus = f"{locus}.runtimeLinks"
                links_record = _record(integration_record["runtimeLinks"])
                if links_record is None:
                    return _gate(folder, links_locus, "projectIntegrationRuntimeLinksObject")
                links_extra = _extra_key(links_record, PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS)
                if links_extra:
                    return _gate(folder, f"{links_locus}.{links_extra}", "extraField")
                write = links_record.get("write")
                if not isinstance(write, list) or not write:
                    return _gate(
                        folder,
                        f"{links_locus}.write",
                        "projectIntegrationRuntimeLinksWriteInvalid",
                    )
                seen_kinds: set[str] = set()
                for kind_index, kind in enumerate(write):
                    kind_locus = f"{links_locus}.write[{kind_index}]"
                    if not isinstance(kind, str) or not RUNTIME_LINK_KIND_PATTERN.fullmatch(kind):
                        return _gate(folder, kind_locus, "projectIntegrationRuntimeLinkKindInvalid")
                    if kind in seen_kinds:
                        return _gate(
                            folder,
                            kind_locus,
                            "projectIntegrationRuntimeLinkKindDuplicate",
                            f'duplicate runtime link kind "{kind}"',
                        )
                    seen_kinds.add(kind)
            if "projectManagerKind" in integration_record:
                pm_kind = integration_record["projectManagerKind"]
                if not isinstance(pm_kind, str) or not RUNTIME_LINK_KIND_PATTERN.fullmatch(pm_kind):
                    return _gate(folder, f"{locus}.projectManagerKind", "projectIntegrationRuntimeLinkKindInvalid")
            if "fleet" in integration_record:
                fleet_locus = f"{locus}.fleet"
                fleet_record = _record(integration_record["fleet"])
                if fleet_record is None:
                    return _gate(folder, fleet_locus, "projectIntegrationFleetObject")
                fleet_extra = _extra_key(fleet_record, PROJECT_INTEGRATION_FLEET_FIELDS)
                if fleet_extra:
                    return _gate(folder, f"{fleet_locus}.{fleet_extra}", "extraField")
                fleet_kinds = fleet_record.get("kinds")
                if not isinstance(fleet_kinds, list) or not fleet_kinds:
                    return _gate(folder, f"{fleet_locus}.kinds", "projectIntegrationFleetKindsInvalid")
                seen_fleet_kinds: set[str] = set()
                for kind_index, kind in enumerate(fleet_kinds):
                    kind_locus = f"{fleet_locus}.kinds[{kind_index}]"
                    if not isinstance(kind, str) or not RUNTIME_LINK_KIND_PATTERN.fullmatch(kind):
                        return _gate(folder, kind_locus, "projectIntegrationRuntimeLinkKindInvalid")
                    if kind in seen_fleet_kinds:
                        return _gate(
                            folder,
                            kind_locus,
                            "projectIntegrationRuntimeLinkKindDuplicate",
                            f'duplicate runtime link kind "{kind}"',
                        )
                    seen_fleet_kinds.add(kind)
                fleet_label = fleet_record.get("label")
                if (
                    not isinstance(fleet_label, str)
                    or not fleet_label.strip()
                    or len(fleet_label) > PROJECT_INTEGRATION_FLEET_LABEL_MAX_LENGTH
                    or FLEET_LABEL_CONTROL.search(fleet_label)
                ):
                    return _gate(folder, f"{fleet_locus}.label", "projectIntegrationFleetLabelInvalid")
            if "pageComponents" in integration_record:
                components = integration_record["pageComponents"]
                page_locus = f"{locus}.pageComponents"
                if "fleet" not in integration_record or not isinstance(components, list) or not components:
                    return _gate(folder, page_locus, "projectPageComponentsInvalid")
                for offset, component in enumerate(components):
                    entry_locus = f"{page_locus}[{offset}]"
                    entry = _record(component)
                    if (
                        entry is None
                        or not isinstance(entry.get("id"), str)
                        or not PAGE_COMPONENT_ID_PATTERN.fullmatch(entry["id"])
                        or type(entry.get("version")) is not int
                        or entry["version"] != ${c.pageComponentVersion}
                        or entry.get("source") != ${q(c.pageComponentSource)}
                    ):
                        return _gate(folder, entry_locus, "projectPageComponentInvalid")
                    extra = _extra_key(entry, PAGE_COMPONENT_FIELDS)
                    if extra is not None:
                        return _gate(folder, f"{entry_locus}.{extra}", "extraField")
                    if entry["id"] in seen_page_component_ids:
                        return _gate(folder, f"{entry_locus}.id", "projectPageComponentDuplicate")
                    seen_page_component_ids.add(entry["id"])
            if "projectTab" in integration_record:
                tab_locus = f"{locus}.projectTab"
                tab_record = _record(integration_record["projectTab"])
                if tab_record is None:
                    return _gate(folder, tab_locus, "projectIntegrationProjectTabObject")
                tab_extra = _extra_key(tab_record, PROJECT_INTEGRATION_PROJECT_TAB_FIELDS)
                if tab_extra:
                    return _gate(folder, f"{tab_locus}.{tab_extra}", "extraField")
                tab_label = tab_record.get("label")
                if (
                    not isinstance(tab_label, str)
                    or not tab_label.strip()
                    or len(tab_label) > PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH
                    or FLEET_LABEL_CONTROL.search(tab_label)
                ):
                    return _gate(folder, f"{tab_locus}.label", "projectIntegrationProjectTabLabelInvalid")

        raw_agent_tools = contributes_record.get("agentTools", [])
        if len(raw_agent_tools) > AGENT_TOOLS_MAX_ITEMS:
            return _gate(folder, "lens-plugin.json#contributes.agentTools", "agentToolsTooMany")
        if raw_agent_tools:
            if "mcp:tools" not in capabilities:
                return _gate(folder, "lens-plugin.json#contributes.agentTools", "agentToolCapability")
            if _record(raw.get("backend")) is None:
                return _gate(folder, "lens-plugin.json#contributes.agentTools", "agentToolBackendRequired")
        tool_namespace = plugin_namespace(plugin_id)
        seen_agent_tool_ids: set[str] = set()

        def _validate_agent_tool_schema(schema_value: object) -> str | None:
            schema_record = _record(schema_value)
            if (
                schema_record is None
                or schema_record.get("type") != "object"
                or schema_record.get("additionalProperties") is not False
            ):
                return 'schema must be an object with "additionalProperties": false'
            try:
                validate_schema(schema_record)
            except (ValueError, TypeError, OverflowError, RecursionError) as exc:
                return str(exc)
            return None

        for index, tool in enumerate(raw_agent_tools):
            locus = f"lens-plugin.json#contributes.agentTools[{index}]"
            tool_record = _record(tool)
            if tool_record is None:
                return _gate(folder, locus, "agentToolObject")
            extra = _extra_key(tool_record, AGENT_TOOL_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            tool_id = tool_record.get("id")
            if not isinstance(tool_id, str) or not AGENT_TOOL_ID_PATTERN.fullmatch(tool_id):
                return _gate(folder, f"{locus}.id", "agentToolIdInvalid")
            if tool_id in seen_agent_tool_ids:
                return _gate(folder, f"{locus}.id", "agentToolDuplicateId", f'duplicate agent tool id "{tool_id}"')
            seen_agent_tool_ids.add(tool_id)
            tool_title = tool_record.get("title")
            if (
                not isinstance(tool_title, str)
                or not tool_title.strip()
                or len(tool_title) > AGENT_TOOL_TITLE_MAX_LENGTH
                or FLEET_LABEL_CONTROL.search(tool_title)
            ):
                return _gate(folder, f"{locus}.title", "agentToolTitleInvalid")
            tool_desc = tool_record.get("description")
            if (
                not isinstance(tool_desc, str)
                or not tool_desc.strip()
                or len(tool_desc) > AGENT_TOOL_DESCRIPTION_MAX_LENGTH
            ):
                return _gate(folder, f"{locus}.description", "agentToolDescriptionInvalid")
            tool_cmd = tool_record.get("command")
            if (
                not isinstance(tool_cmd, str)
                or len(tool_cmd) > AGENT_TOOL_COMMAND_MAX_LENGTH
                or not AGENT_TOOL_COMMAND_PATTERN.fullmatch(tool_cmd)
            ):
                return _gate(folder, f"{locus}.command", "agentToolCommandInvalid")
            cmd_domain = tool_cmd.split(".", 1)[0]
            if cmd_domain != tool_namespace:
                return _gate(
                    folder,
                    f"{locus}.command",
                    "agentToolCommandNamespace",
                    f'command "{tool_cmd}" targets foreign namespace "{cmd_domain}" (expected "{tool_namespace}.*")',
                )
            tool_effect = tool_record.get("effect")
            if not isinstance(tool_effect, str) or tool_effect not in AGENT_TOOL_EFFECTS:
                return _gate(folder, f"{locus}.effect", "agentToolEffectInvalid")
            tool_scope = tool_record.get("resourceScope")
            if (
                not isinstance(tool_scope, str)
                or len(tool_scope) > AGENT_TOOL_SCOPE_MAX_LENGTH
                or not AGENT_TOOL_SCOPE_PATTERN.fullmatch(tool_scope)
            ):
                return _gate(folder, f"{locus}.resourceScope", "agentToolScopeInvalid")
            if not tool_scope.startswith(f"mcp:{tool_namespace}/"):
                return _gate(
                    folder,
                    f"{locus}.resourceScope",
                    "agentToolScopeNamespace",
                    f'resourceScope "{tool_scope}" does not belong to namespace "mcp:{tool_namespace}/"',
                )
            if "timeoutMs" in tool_record:
                timeout_ms = tool_record.get("timeoutMs")
                if (
                    type(timeout_ms) is not int
                    or timeout_ms < AGENT_TOOL_TIMEOUT_MIN
                    or timeout_ms > AGENT_TOOL_TIMEOUT_MAX
                ):
                    return _gate(folder, f"{locus}.timeoutMs", "agentToolTimeoutInvalid")
            input_err = _validate_agent_tool_schema(tool_record.get("inputSchema"))
            if input_err is not None:
                return _gate(folder, f"{locus}.inputSchema", "agentToolInputSchemaInvalid", input_err)
            if "outputSchema" in tool_record:
                output_err = _validate_agent_tool_schema(tool_record.get("outputSchema"))
                if output_err is not None:
                    return _gate(folder, f"{locus}.outputSchema", "agentToolOutputSchemaInvalid", output_err)

        for index, setting in enumerate(contributes_record.get("settings", [])):
            locus = f"lens-plugin.json#contributes.settings[{index}]"
            setting_record = _record(setting)
            if setting_record is None:
                return _gate(folder, locus, "settingObject")
            extra = _extra_key(setting_record, SETTING_FIELDS)
            if extra:
                return _gate(folder, f"{locus}.{extra}", "extraField")
            if not _string(setting_record.get("id")):
                return _gate(folder, locus, "settingIdMissing")
            if not _string(setting_record.get("title")):
                return _gate(folder, f"{locus}.title", "settingTitleMissing")
            if not _string(setting_record.get("category")):
                return _gate(folder, f"{locus}.category", "settingCategoryMissing")
            if not _string(setting_record.get("surfaceId")):
                return _gate(folder, f"{locus}.surfaceId", "settingSurfaceMissing")
            keywords = setting_record.get("keywords")
            if keywords is not None and not _string_list(keywords):
                return _gate(folder, f"{locus}.keywords", "settingKeywordsInvalid")
            section_keys: set[str] = set()
            row_ids: set[str] = set()
            for kind in ("sections", "rows"):
                entries = setting_record.get(kind, [])
                if not isinstance(entries, list):
                    return _gate(folder, locus, "settingSectionsInvalid")
                is_row = kind == "rows"
                fields = frozenset(${pyTuple(c.rowFields)}) if is_row else frozenset(${pyTuple(c.sectionFields)})
                seen_keys = row_ids if is_row else section_keys
                for entry in entries:
                    part = _record(entry)
                    if part is None or _extra_key(part, fields):
                        return _gate(folder, locus, "settingSectionsInvalid")
                    key = _string(part.get("id" if is_row else "key"))
                    title = _string(part.get("label" if is_row else "title"))
                    if (not key or re.search(r"[/?#\\s]", key) or key in seen_keys
                            or not title or not title.strip()
                            or (is_row and _string(part.get("section")) not in section_keys)
                            or ("keywords" in part and not _string_list(part["keywords"]))):
                        return _gate(folder, locus, "settingSectionsInvalid")
                    seen_keys.add(key)
            tabs = setting_record.get("sectionTabs", False)
            if not isinstance(tabs, bool) or (tabs and not section_keys):
                return _gate(folder, locus, "settingSectionsInvalid")
            rail = setting_record.get("rail")
            if rail is not None:
                rail_record = _record(rail)
                if rail_record is None:
                    return _gate(folder, f"{locus}.rail", "settingRailInvalid")
                extra = _extra_key(rail_record, SETTING_RAIL_FIELDS)
                if extra:
                    return _gate(folder, f"{locus}.rail.{extra}", "extraField")
                if not _string(rail_record.get("label")):
                    return _gate(folder, f"{locus}.rail", "settingRailLabelMissing")
                icon = rail_record.get("icon")
                if icon is not None and not isinstance(icon, str):
                    return _gate(folder, f"{locus}.rail.icon", "settingRailInvalid")
                group = rail_record.get("group")
                if group is not None and not isinstance(group, str):
                    return _gate(folder, f"{locus}.rail.group", "settingRailInvalid")
                order = rail_record.get("order")
                if order is not None and not isinstance(order, (int, float)):
                    return _gate(folder, f"{locus}.rail.order", "settingRailOrderInvalid")
            if setting_record.get("dataBoundary") != "plugin":
                return _gate(
                    folder,
                    f"{locus}.dataBoundary",
                    "settingDataBoundaryInvalid",
                )

    frontend = raw.get("frontend")
    if frontend is not None:
        frontend_record = _record(frontend)
        if frontend_record is None:
            return _gate(folder, "lens-plugin.json#frontend", "frontendObject")
        extra = _extra_key(frontend_record, FRONTEND_FIELDS)
        if extra:
            return _gate(folder, f"lens-plugin.json#frontend.{extra}", "extraField")
        if not _string(frontend_record.get("entry")):
            return _gate(folder, "lens-plugin.json#frontend.entry", "frontendEntry")

    backend = raw.get("backend")
    if backend is not None:
        backend_record = _record(backend)
        if backend_record is None:
            return _gate(folder, "lens-plugin.json#backend", "backendObject")
        kind = backend_record.get("kind")
        if kind not in ("python", "process"):
            return _gate(folder, "lens-plugin.json#backend.kind", "backendKindInvalid")
        allowed = BACKEND_PYTHON_FIELDS if kind == "python" else BACKEND_PROCESS_FIELDS
        extra = _extra_key(backend_record, allowed)
        if extra:
            return _gate(folder, f"lens-plugin.json#backend.{extra}", "extraField")
        if kind == "python" and not _string(backend_record.get("module")):
            return _gate(folder, "lens-plugin.json#backend", "backendPythonModule")
        if kind == "process" and not (
            _string_list(backend_record.get("command"))
            and len(backend_record["command"]) > 0
        ):
            return _gate(folder, "lens-plugin.json#backend", "backendProcessCommand")

    sidecars = raw.get("sidecars", [])
    if not isinstance(sidecars, list):
        return _gate(folder, "lens-plugin.json#sidecars", "sidecarsArray")
    if sidecars and "sidecar" not in capabilities:
        return _gate(folder, "lens-plugin.json#sidecars", "sidecarCapability")
    for index, sidecar in enumerate(sidecars):
        locus = f"lens-plugin.json#sidecars[{index}]"
        sidecar_record = _record(sidecar)
        if sidecar_record is None:
            return _gate(folder, locus, "sidecarObject")
        extra = _extra_key(sidecar_record, SIDECAR_FIELDS)
        if extra:
            return _gate(folder, f"{locus}.{extra}", "extraField")
        if not _string(sidecar_record.get("id")):
            return _gate(folder, locus, "sidecarIdMissing")
        if not (
            _string_list(sidecar_record.get("command"))
            and len(sidecar_record["command"]) > 0
        ):
            return _gate(folder, f"{locus}.command", "sidecarCommandInvalid")
        if "health" not in sidecar_record:
            return _gate(folder, f"{locus}.health", "sidecarHealthMissing")
        health_record = _record(sidecar_record.get("health"))
        if health_record is None:
            return _gate(folder, f"{locus}.health", "sidecarHealthObject")
        extra = _extra_key(health_record, HEALTH_FIELDS)
        if extra:
            return _gate(folder, f"{locus}.health.{extra}", "extraField")
        if health_record.get("kind") != "http":
            return _gate(folder, f"{locus}.health.kind", "sidecarHealthKind")
        if not _string(health_record.get("url")):
            return _gate(folder, f"{locus}.health.url", "sidecarHealthUrl")
        if sidecar_record.get("restart") not in SIDECAR_RESTART_POLICIES:
            return _gate(folder, f"{locus}.restart", "sidecarRestart")
        env = sidecar_record.get("env")
        if env is not None and (not isinstance(env, dict) or not _only_string_values(env)):
            return _gate(folder, f"{locus}.env", "sidecarEnv")
    activation = raw.get("activation")
    if activation is not None and not _string_list(activation):
        return _gate(folder, "lens-plugin.json#activation", "activationArray")

    if "uses" in raw:
        uses = raw["uses"]
        if not _string_list(uses) or any(name not in PROVIDED_LIBRARIES for name in uses):
            return _gate(folder, "lens-plugin.json#uses", "usesInvalid")

    requires_list: list[str] = []
    if "requires" in raw:
        raw_requires = raw.get("requires")
        if not isinstance(raw_requires, list):
            return _gate(folder, "lens-plugin.json#requires", "requiresArray")
        for r_idx, req_id in enumerate(raw_requires):
            if not isinstance(req_id, str) or not PLUGIN_ID_PATTERN.match(req_id):
                return _gate(folder, f"lens-plugin.json#requires[{r_idx}]", "requiresInvalid")
            requires_list.append(req_id)

    if "data" in raw and raw.get("data") is not None:
        data_record = _record(raw.get("data"))
        if data_record is None:
            return _gate(folder, "lens-plugin.json#data", "dataObject")
        if "storage:data" not in capabilities:
            return _gate(folder, "lens-plugin.json#data", "dataCapability")
        extra_data = _extra_key(data_record, DATA_FIELDS)
        if extra_data:
            return _gate(folder, f"lens-plugin.json#data.{extra_data}", "extraField")

        stores = data_record.get("stores", [])
        if not isinstance(stores, list):
            return _gate(folder, "lens-plugin.json#data.stores", "dataStoresArray")
        seen_slugs: set[str] = set()
        for s_idx, store in enumerate(stores):
            s_locus = f"lens-plugin.json#data.stores[{s_idx}]"
            store_rec = _record(store)
            if store_rec is None:
                return _gate(folder, s_locus, "dataStoreObject")
            extra_store = _extra_key(store_rec, DATA_STORE_FIELDS)
            if extra_store:
                return _gate(folder, f"{s_locus}.{extra_store}", "extraField")
            slug = store_rec.get("slug")
            if not isinstance(slug, str) or not DATA_STORE_SLUG_PATTERN.match(slug):
                return _gate(folder, f"{s_locus}.slug", "dataStoreSlugInvalid")
            if slug in seen_slugs:
                return _gate(folder, f"{s_locus}.slug", "dataStoreSlugDuplicate")
            seen_slugs.add(slug)
            if store_rec.get("durability") not in DATA_DURABILITIES:
                return _gate(folder, f"{s_locus}.durability", "dataStoreDurabilityInvalid")
            if "storageClass" in store_rec and store_rec.get("storageClass") not in DATA_STORAGE_CLASSES:
                return _gate(folder, f"{s_locus}.storageClass", "dataStoreStorageClassInvalid")
            if "retention" in store_rec and store_rec.get("retention") not in DATA_RETENTIONS:
                return _gate(folder, f"{s_locus}.retention", "dataStoreRetentionInvalid")
            if "schemaVersion" in store_rec:
                sv = store_rec.get("schemaVersion")
                if isinstance(sv, bool) or not isinstance(sv, int) or sv < 1:
                    return _gate(folder, f"{s_locus}.schemaVersion", "dataStoreSchemaVersionInvalid")
            if "sharedAccess" in store_rec and store_rec.get("sharedAccess") not in DATA_SHARED_ACCESSES:
                return _gate(folder, f"{s_locus}.sharedAccess", "dataStoreSharedAccessInvalid")
            tables = store_rec.get("tables", [])
            if not isinstance(tables, list) or not all(
                isinstance(t, str) and DATA_COLLECTION_NAME_PATTERN.match(t) for t in tables
            ):
                return _gate(folder, f"{s_locus}.tables", "dataStoreTablesInvalid")
            cols = store_rec.get("collections", [])
            if not isinstance(cols, list) or (len(cols) == 0 and len(tables) == 0):
                return _gate(folder, f"{s_locus}.collections", "dataStoreCollectionsInvalid")
            seen_cols: set[str] = set()
            for c_idx, col in enumerate(cols):
                c_locus = f"{s_locus}.collections[{c_idx}]"
                col_rec = _record(col)
                if col_rec is None:
                    return _gate(folder, c_locus, "dataCollectionObject")
                extra_col = _extra_key(col_rec, DATA_COLLECTION_FIELDS)
                if extra_col:
                    return _gate(folder, f"{c_locus}.{extra_col}", "extraField")
                col_name = col_rec.get("name")
                if not isinstance(col_name, str) or not DATA_COLLECTION_NAME_PATTERN.match(col_name):
                    return _gate(folder, f"{c_locus}.name", "dataCollectionNameInvalid")
                if col_name in seen_cols:
                    return _gate(folder, f"{c_locus}.name", "dataCollectionNameDuplicate")
                seen_cols.add(col_name)
                col_base = col_rec.get("base")
                if col_base not in DATA_BASES:
                    return _gate(folder, f"{c_locus}.base", "dataCollectionBaseInvalid")
                if "extensible" in col_rec and not isinstance(col_rec["extensible"], bool):
                    return _gate(folder, f"{c_locus}.extensible", "dataCollectionExtensibleInvalid")
                if col_rec.get("extensible") is True and col_base == "LensKV":
                    return _gate(folder, f"{c_locus}.extensible", "dataCollectionKvExtensible")
                if "retention" in col_rec and col_rec.get("retention") not in DATA_RETENTIONS:
                    return _gate(folder, f"{c_locus}.retention", "dataStoreRetentionInvalid")
                if "vectorDim" in col_rec:
                    vd = col_rec.get("vectorDim")
                    if isinstance(vd, bool) or not isinstance(vd, int) or vd < 1 or vd > 4096:
                        return _gate(folder, f"{c_locus}.vectorDim", "dataCollectionVectorDimInvalid")
                if "indexes" in col_rec:
                    idxs = col_rec["indexes"]
                    if not isinstance(idxs, list):
                        return _gate(folder, f"{c_locus}.indexes", "dataCollectionIndexesInvalid")
                    for idx_spec in idxs:
                        if (
                            not isinstance(idx_spec, list)
                            or len(idx_spec) == 0
                            or not all(isinstance(f, str) and DATA_FIELD_NAME_PATTERN.match(f) for f in idx_spec)
                        ):
                            return _gate(folder, f"{c_locus}.indexes", "dataCollectionIndexesInvalid")
                if "writableBy" in col_rec:
                    wb = col_rec["writableBy"]
                    if not isinstance(wb, list) or not all(
                        isinstance(v, str) and (v == "*" or PLUGIN_ID_PATTERN.match(v)) for v in wb
                    ):
                        return _gate(folder, f"{c_locus}.writableBy", "dataCollectionWritableByInvalid")
                if "immutableDeleteKinds" in col_rec:
                    ik = col_rec["immutableDeleteKinds"]
                    if not isinstance(ik, list) or not all(isinstance(v, str) and v.strip() for v in ik):
                        return _gate(
                            folder,
                            f"{c_locus}.immutableDeleteKinds",
                            "dataCollectionImmutableDeleteKindsInvalid",
                        )
            exports = store_rec.get("exports", [])
            if not isinstance(exports, list):
                return _gate(folder, f"{s_locus}.exports", "dataExportsArray")
            seen_exports: set[str] = set()
            for e_idx, exp in enumerate(exports):
                e_locus = f"{s_locus}.exports[{e_idx}]"
                exp_rec = _record(exp)
                if exp_rec is None:
                    return _gate(folder, e_locus, "dataExportObject")
                extra_exp = _extra_key(exp_rec, DATA_EXPORT_FIELDS)
                if extra_exp:
                    return _gate(folder, f"{e_locus}.{extra_exp}", "extraField")
                exp_name = exp_rec.get("name")
                if not isinstance(exp_name, str) or not DATA_EXPORT_NAME_PATTERN.match(exp_name):
                    return _gate(folder, f"{e_locus}.name", "dataExportNameInvalid")
                if exp_name in seen_exports:
                    return _gate(folder, f"{e_locus}.name", "dataExportNameDuplicate")
                seen_exports.add(exp_name)
                exp_col = exp_rec.get("collection")
                if not isinstance(exp_col, str) or exp_col not in seen_cols:
                    return _gate(folder, f"{e_locus}.collection", "dataExportCollectionUnknown")
                if "mode" in exp_rec and exp_rec["mode"] != "read":
                    return _gate(folder, f"{e_locus}.mode", "dataExportModeInvalid")
                if "allow" in exp_rec:
                    allow = exp_rec["allow"]
                    if (
                        not isinstance(allow, list)
                        or len(allow) == 0
                        or not all(isinstance(v, str) and (v == "*" or PLUGIN_ID_PATTERN.match(v)) for v in allow)
                    ):
                        return _gate(folder, f"{e_locus}.allow", "dataExportAllowInvalid")

        files = data_record.get("files", [])
        if not isinstance(files, list):
            return _gate(folder, "lens-plugin.json#data.files", "dataFilesArray")
        seen_files: set[str] = set()
        for f_idx, file_item in enumerate(files):
            f_locus = f"lens-plugin.json#data.files[{f_idx}]"
            file_rec = _record(file_item)
            if file_rec is None:
                return _gate(folder, f_locus, "dataFileObject")
            extra_file = _extra_key(file_rec, DATA_FILE_FIELDS)
            if extra_file:
                return _gate(folder, f"{f_locus}.{extra_file}", "extraField")
            file_name = file_rec.get("name")
            if not isinstance(file_name, str) or not DATA_FILE_NAME_PATTERN.match(file_name):
                return _gate(folder, f"{f_locus}.name", "dataFileNameInvalid")
            if file_name in seen_files:
                return _gate(folder, f"{f_locus}.name", "dataFileNameDuplicate")
            seen_files.add(file_name)
            if file_rec.get("storageClass") not in DATA_STORAGE_CLASSES:
                return _gate(folder, f"{f_locus}.storageClass", "dataStoreStorageClassInvalid")
            if "retention" in file_rec and file_rec.get("retention") not in DATA_RETENTIONS:
                return _gate(folder, f"{f_locus}.retention", "dataStoreRetentionInvalid")

        extensions = data_record.get("extensions", [])
        if not isinstance(extensions, list):
            return _gate(folder, "lens-plugin.json#data.extensions", "dataExtensionsArray")
        for x_idx, ext in enumerate(extensions):
            x_locus = f"lens-plugin.json#data.extensions[{x_idx}]"
            ext_rec = _record(ext)
            if ext_rec is None:
                return _gate(folder, x_locus, "dataExtensionObject")
            extra_ext = _extra_key(ext_rec, DATA_EXTENSION_FIELDS)
            if extra_ext:
                return _gate(folder, f"{x_locus}.{extra_ext}", "extraField")
            target_plugin = ext_rec.get("targetPlugin")
            if not isinstance(target_plugin, str) or not PLUGIN_ID_PATTERN.match(target_plugin):
                return _gate(folder, f"{x_locus}.targetPlugin", "dataExtensionTargetPluginInvalid")
            if target_plugin != plugin_id and target_plugin not in requires_list:
                return _gate(folder, f"{x_locus}.targetPlugin", "dataExtensionRequiresMissing")
            target_col = ext_rec.get("targetCollection")
            if not isinstance(target_col, str) or not DATA_COLLECTION_NAME_PATTERN.match(target_col):
                return _gate(folder, f"{x_locus}.targetCollection", "dataExtensionTargetCollectionInvalid")
            if "targetStore" in ext_rec and ext_rec["targetStore"] is not None:
                ts = ext_rec["targetStore"]
                if not isinstance(ts, str) or not DATA_STORE_SLUG_PATTERN.match(ts):
                    return _gate(folder, f"{x_locus}.targetStore", "dataExtensionTargetStoreInvalid")
            if "indexPaths" in ext_rec:
                ip = ext_rec["indexPaths"]
                if not isinstance(ip, list) or not all(
                    isinstance(p, str) and DATA_FIELD_NAME_PATTERN.match(p) for p in ip
                ):
                    return _gate(folder, f"{x_locus}.indexPaths", "dataExtensionIndexPathsInvalid")

    return None
`;
}

function writeOrCheck(filePath, content, check) {
  if (check) {
    const current = fs.existsSync(filePath)
      ? fs.readFileSync(filePath, "utf8")
      : "";
    if (current !== content) {
      console.error(`${path.relative(repoRoot, filePath)} is out of date`);
      process.exitCode = 1;
    }
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

const check = process.argv.includes("--check");
writeOrCheck(tsOut, renderTs(context), check);
writeOrCheck(pyOut, renderPy(context), check);

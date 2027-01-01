/* Generated from src/plugin/schema/lens-plugin-manifest.schema.json.
 * Do not edit by hand. Run: node scripts/generate-plugin-schema.mjs
 */
import type {
  PaneContextOpenSpec,
  PaneContextRequirement,
} from "@/ui/workbench/protocol/paneContextBinding";
import type { PluginInteropDeclaration } from "../interopTypes";
import { validateInterop, validateInteropSchema } from "./interop";

const INTEROP_DEFINITIONS = {
  "interop": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "exports": {
        "type": "array",
        "maxItems": 32,
        "items": {
          "$ref": "#/$defs/interopExport"
        }
      },
      "dependencies": {
        "type": "array",
        "maxItems": 32,
        "items": {
          "$ref": "#/$defs/interopDependency"
        }
      }
    }
  },
  "interopIdentifier": {
    "type": "string",
    "minLength": 1,
    "maxLength": 128,
    "pattern": "^[a-z][a-z0-9._-]*$"
  },
  "interopTitle": {
    "type": "string",
    "minLength": 1,
    "maxLength": 200
  },
  "interopDescription": {
    "type": "string",
    "minLength": 1,
    "maxLength": 2048
  },
  "interopExport": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "contractId",
      "majorVersion",
      "title",
      "operations"
    ],
    "properties": {
      "contractId": {
        "$ref": "#/$defs/interopIdentifier"
      },
      "majorVersion": {
        "type": "integer",
        "minimum": 1,
        "maximum": 2147483647
      },
      "title": {
        "$ref": "#/$defs/interopTitle"
      },
      "operations": {
        "type": "array",
        "minItems": 1,
        "maxItems": 64,
        "items": {
          "$ref": "#/$defs/interopOperation"
        }
      }
    }
  },
  "interopOperation": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "id",
      "title",
      "description",
      "effect",
      "permission",
      "inputSchema",
      "outputSchema",
      "handler"
    ],
    "properties": {
      "id": {
        "$ref": "#/$defs/interopIdentifier"
      },
      "title": {
        "$ref": "#/$defs/interopTitle"
      },
      "description": {
        "$ref": "#/$defs/interopDescription"
      },
      "effect": {
        "type": "string",
        "enum": [
          "read",
          "change",
          "open",
          "execute"
        ]
      },
      "permission": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "title",
          "description"
        ],
        "properties": {
          "title": {
            "$ref": "#/$defs/interopTitle"
          },
          "description": {
            "$ref": "#/$defs/interopDescription"
          }
        }
      },
      "inputSchema": {
        "$ref": "#/$defs/interopValueSchema"
      },
      "outputSchema": {
        "$ref": "#/$defs/interopValueSchema"
      },
      "handler": {
        "type": "string",
        "enum": [
          "frontend",
          "backend"
        ]
      }
    }
  },
  "interopDependency": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "contractId",
      "majorVersion",
      "feature",
      "reason",
      "required",
      "operations"
    ],
    "oneOf": [
      {
        "required": [
          "pluginId"
        ],
        "not": {
          "required": [
            "provider"
          ]
        }
      },
      {
        "required": [
          "provider"
        ],
        "not": {
          "required": [
            "pluginId"
          ]
        }
      }
    ],
    "properties": {
      "pluginId": {
        "$ref": "#/$defs/pluginId"
      },
      "provider": {
        "type": "string",
        "enum": [
          "select"
        ]
      },
      "contractId": {
        "$ref": "#/$defs/interopIdentifier"
      },
      "majorVersion": {
        "type": "integer",
        "minimum": 1,
        "maximum": 2147483647
      },
      "feature": {
        "$ref": "#/$defs/interopTitle"
      },
      "reason": {
        "$ref": "#/$defs/interopDescription"
      },
      "required": {
        "type": "boolean"
      },
      "operations": {
        "type": "array",
        "minItems": 1,
        "maxItems": 64,
        "uniqueItems": true,
        "items": {
          "$ref": "#/$defs/interopIdentifier"
        }
      }
    }
  },
  "interopValueSchema": {
    "description": "Bounded schema subset: see README.md; the gate additionally enforces type-specific keys, finite numbers, depth, nodes, bytes, and duplicate identifiers.",
    "type": "object",
    "additionalProperties": false,
    "required": [
      "type"
    ],
    "properties": {
      "type": {
        "enum": [
          "object",
          "array",
          "string",
          "integer",
          "number",
          "boolean",
          "null"
        ]
      },
      "properties": {
        "type": "object",
        "maxProperties": 64,
        "additionalProperties": {
          "$ref": "#/$defs/interopValueSchema"
        }
      },
      "required": {
        "type": "array",
        "maxItems": 64,
        "uniqueItems": true,
        "items": {
          "type": "string"
        }
      },
      "additionalProperties": {
        "type": "boolean"
      },
      "items": {
        "$ref": "#/$defs/interopValueSchema"
      },
      "minItems": {
        "type": "integer",
        "minimum": 0,
        "maximum": 1000000
      },
      "maxItems": {
        "type": "integer",
        "minimum": 0,
        "maximum": 1000000
      },
      "minLength": {
        "type": "integer",
        "minimum": 0,
        "maximum": 1000000
      },
      "maxLength": {
        "type": "integer",
        "minimum": 0,
        "maximum": 1000000
      },
      "minimum": {
        "type": "number"
      },
      "maximum": {
        "type": "number"
      },
      "enum": {
        "type": "array",
        "minItems": 1,
        "maxItems": 64,
        "uniqueItems": true,
        "items": {
          "type": [
            "string",
            "number",
            "boolean",
            "null"
          ]
        }
      }
    }
  },
  "pluginId": {
    "type": "string",
    "pattern": "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$"
  }
};

export const PLUGIN_ID_PATTERN_SOURCE = "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$";
export const PLUGIN_LOGO_PATTERN_SOURCE = "^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\\.svg(?![\\s\\S])";
export const PLUGIN_LOGO_PATTERN = new RegExp(PLUGIN_LOGO_PATTERN_SOURCE);
export const PLUGIN_LOGO_MAX_LENGTH = 256;
export const PLUGIN_OPEN_CAP_PATTERN_SOURCE = "^plugin:[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+:open$";
export const PLUGIN_ID_PATTERN = new RegExp(PLUGIN_ID_PATTERN_SOURCE);
export const PLUGIN_OPEN_CAP_PATTERN = new RegExp(PLUGIN_OPEN_CAP_PATTERN_SOURCE);
/** Same token rule as Projects runtime link storage (kind, role, owner). */
export const RUNTIME_LINK_KIND_PATTERN_SOURCE = "^[a-z0-9][a-z0-9._-]{0,63}$";
export const RUNTIME_LINK_KIND_PATTERN = new RegExp(RUNTIME_LINK_KIND_PATTERN_SOURCE);

export const PLUGIN_CAPABILITIES = [
  "storage",
  "storage:data",
  "plugins:discover",
  "plugins:invoke",
  "events:session",
  "events:nav",
  "events:turn",
  "events:fleet",
  "events:terminal",
  "events:pact",
  "events:session-stream",
  "events:hook-requests",
  "events:runtime-snapshot",
  "bus:transport",
  "agent:tools",
  "agent:scaffolds",
  "mcp:tools",
  "network:localhost",
  "network:internet",
  "sidecar",
  "kernel:chat-plane",
  "kernel:editor-plane",
  "kernel:sessions:read",
  "kernel:terminal"
] as const;
export const PLUGIN_SLOTS = [
  "main",
  "left",
  "right",
  "bottom"
] as const;
export const PLUGIN_CHROMES = [
  "main",
  "inspector",
  "rail"
] as const;
export const SURFACE_HEADER_INSETS = [
  "offset",
  "under"
] as const;
export const SURFACE_PRESENTATIONS = [
  "chat",
  "view",
  "inspector"
] as const;
/** Header presentation a surface may declare it supplies (H0 title seat). */
export const SURFACE_HEADERS = [
  "descriptor"
] as const;
export const RAIL_BEHAVIORS = [
  "available",
  "follow",
  "dedicated"
] as const;
export const SURFACE_SEATS = [
  "ticket-tab",
  "ticket-mark",
  "ticket-card",
  "commit-window"
] as const;
export const REGION_CLAIMS = [
  "shared",
  "exclusive"
] as const;
export const SIDECAR_RESTART_POLICIES = [
  "backoff",
  "never"
] as const;

const TOP_LEVEL_FIELDS = [
  "id",
  "name",
  "version",
  "description",
  "logo",
  "kernel",
  "interop",
  "contributes",
  "capabilities",
  "frontend",
  "backend",
  "sidecars",
  "activation",
  "dataSpaces",
  "requires",
  "data",
  "uses",
  "lanes",
  "laneUses"
] as const;
const CONTRIBUTES_FIELDS = [
  "surfaces",
  "rail",
  "commands",
  "projectIntegrations",
  "agentTools",
  "settings",
  "panePicker",
  "referenceKinds",
  "fileEditors",
  "peeks"
] as const;
const SURFACE_FIELDS = [
  "id",
  "label",
  "slot",
  "chrome",
  "headerInset",
  "headerRightControls",
  "header",
  "presentation",
  "restorableParams",
  "listed",
  "seat",
  "showsNotes",
  "railBehavior",
  "regionClaim",
  "companionOf",
  "cardinality",
  "wholeScreen",
  "initialState"
] as const;
const RAIL_FIELDS = [
  "id",
  "placement",
  "label",
  "defaultCollapsed"
] as const;
const COMMAND_FIELDS = [
  "id",
  "title"
] as const;
const PROJECT_INTEGRATION_FIELDS = [
  "id",
  "contract",
  "version",
  "title",
  "goToLabel",
  "runtimeLinks",
  "projectManagerKind",
  "fleet",
  "pageComponents",
  "projectTab"
] as const;
const PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS = [
  "write"
] as const;
const PROJECT_INTEGRATION_FLEET_FIELDS = [
  "kinds",
  "label"
] as const;
const PROJECT_INTEGRATION_FLEET_LABEL_MAX_LENGTH = 64;
const PAGE_COMPONENT_FIELDS = [
  "id",
  "version",
  "source"
] as const;
const PAGE_COMPONENT_ID_PATTERN = new RegExp("^[a-z][a-z0-9-]{0,63}$");
const PROJECT_INTEGRATION_PROJECT_TAB_FIELDS = [
  "label"
] as const;
const PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH = 32;
// Unicode category Cc, as the Projects locator rule.
const FLEET_LABEL_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const AGENT_TOOL_FIELDS = [
  "id",
  "title",
  "description",
  "command",
  "effect",
  "resourceScope",
  "timeoutMs",
  "inputSchema",
  "outputSchema"
] as const;
export const AGENT_TOOL_EFFECTS = [
  "read",
  "write",
  "destructive"
] as const;
const AGENT_TOOL_ID_PATTERN = new RegExp("^[a-z][a-z0-9_]{0,63}$");
const AGENT_TOOL_TITLE_MAX_LENGTH = 120;
const AGENT_TOOL_DESCRIPTION_MAX_LENGTH = 2048;
const AGENT_TOOL_COMMAND_PATTERN = new RegExp("^[a-z][a-z0-9_]*\\.[a-z][a-z0-9_]*$");
const AGENT_TOOL_COMMAND_MAX_LENGTH = 128;
const AGENT_TOOL_SCOPE_PATTERN = new RegExp("^mcp:[a-z][a-z0-9_]*/(?:[a-z0-9_-]+|\\{[a-z][a-zA-Z0-9_]*\\})(?:/(?:[a-z0-9_-]+|\\{[a-z][a-zA-Z0-9_]*\\}))*$");
const AGENT_TOOL_SCOPE_MAX_LENGTH = 256;
export const AGENT_TOOL_TIMEOUT_MIN = 100;
export const AGENT_TOOL_TIMEOUT_MAX = 60000;
export const AGENT_TOOL_TIMEOUT_DEFAULT = 15000;
const AGENT_TOOLS_MAX_ITEMS = 64;
const PANE_PICKER_FIELDS = [
  "id",
  "title",
  "description",
  "icon",
  "category",
  "order",
  "atFirst",
  "hue",
  "drawing",
  "live",
  "capabilities",
  "surfaceId",
  "defaultRegion",
  "defaultPlacement",
  "params",
  "requiresContext",
  "paneContext"
] as const;
export const PANE_PICKER_HUES = [
  "blue",
  "violet",
  "amber",
  "indigo",
  "green",
  "orange",
  "rose"
] as const;
export const PANE_PICKER_DRAWINGS = [
  "waves",
  "hexagons",
  "sheets",
  "globe",
  "steps",
  "ribbons",
  "layers",
  "rings",
  "rays",
  "dial",
  "strands",
  "frames"
] as const;
const REFERENCE_KIND_FIELDS = [
  "id",
  "title",
  "grammar",
  "prefix",
  "surface"
] as const;
export const REFERENCE_KIND_GRAMMARS = [
  "at-name",
  "hash-name",
  "prefixed-hex"
] as const;
const REFERENCE_KIND_ID_PATTERN = new RegExp("^[a-z][a-z0-9-]{0,31}$");
const REFERENCE_KIND_PREFIX_PATTERN = new RegExp("^[a-z]{1,8}_$");
const FILE_EDITOR_FIELDS = [
  "id",
  "title",
  "extensions",
  "binaryCapable",
  "maxEditBytes",
  "surface",
  "wholeScreen"
] as const;
const FILE_EDITOR_EXTENSION_PATTERN = new RegExp("^\\.[a-z0-9][a-z0-9._-]{0,31}$");
const FILE_EDITOR_MAX_EDIT_BYTES_MAX = 1073741824;
const PEEK_FIELDS = [
  "id",
  "version",
  "mode",
  "referenceKind"
] as const;
const PEEK_ID_PATTERN = new RegExp("^[a-z][a-z0-9-]{0,31}$");
const PEEK_VERSION = 1 as const;
export const PEEK_MODES = [
  "description",
  "custom"
] as const;
const SETTING_FIELDS = [
  "id",
  "title",
  "description",
  "category",
  "surfaceId",
  "keywords",
  "sections",
  "rows",
  "sectionTabs",
  "rail",
  "dataBoundary"
] as const;
const SETTING_RAIL_FIELDS = [
  "label",
  "icon",
  "group",
  "order"
] as const;
const BACKEND_PYTHON_FIELDS = [
  "kind",
  "module"
] as const;
const BACKEND_PROCESS_FIELDS = [
  "kind",
  "command"
] as const;
const SIDECAR_FIELDS = [
  "id",
  "command",
  "health",
  "restart",
  "env"
] as const;
const HEALTH_FIELDS = [
  "kind",
  "url"
] as const;
const FRONTEND_FIELDS = [
  "entry"
] as const;
const PROVIDED_LIBRARIES: readonly string[] = [
  "pact",
  "threads"
];
const DATA_FIELDS = [
  "stores",
  "extensions",
  "files"
] as const;
const DATA_STORE_FIELDS = [
  "slug",
  "durability",
  "storageClass",
  "retention",
  "schemaVersion",
  "sharedAccess",
  "collections",
  "tables",
  "exports"
] as const;
const DATA_COLLECTION_FIELDS = [
  "name",
  "base",
  "extensible",
  "retention",
  "vectorDim",
  "indexes",
  "writableBy",
  "immutableDeleteKinds"
] as const;
const DATA_EXPORT_FIELDS = [
  "name",
  "collection",
  "mode",
  "allow"
] as const;
const DATA_EXTENSION_FIELDS = [
  "targetPlugin",
  "targetCollection",
  "targetStore",
  "indexPaths"
] as const;
const DATA_FILE_FIELDS = [
  "name",
  "storageClass",
  "retention",
  "description"
] as const;
const DATA_STORE_SLUG_PATTERN = new RegExp("^[a-z][a-z0-9-]{0,63}$");
const DATA_COLLECTION_NAME_PATTERN = new RegExp("^[a-z][a-z0-9_]{0,63}$");
const DATA_FIELD_NAME_PATTERN = new RegExp("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$");
const DATA_EXPORT_NAME_PATTERN = new RegExp("^[a-z][a-z0-9_.-]{0,63}$");
const DATA_FILE_NAME_PATTERN = new RegExp("^[a-z][a-z0-9._-]{0,63}$");
export const PLUGIN_DATA_DURABILITIES = [
  "product",
  "rebuildable"
] as const;
export const PLUGIN_DATA_STORAGE_CLASSES = [
  "durable",
  "transport",
  "stream",
  "cache"
] as const;
export const PLUGIN_DATA_RETENTIONS = [
  "keep",
  "14d",
  "24h",
  "on_delivery"
] as const;
export const PLUGIN_DATA_SHARED_ACCESSES = [
  "none",
  "read",
  "read_write"
] as const;
export const PLUGIN_DATA_BASES = [
  "LensRecord",
  "LensLink",
  "LensEvent",
  "LensKV"
] as const;

const GATE_FIXES = {
  "interopInvalid": {
    "violation": "invalid interop declaration",
    "fix": "Use the bounded interop contract in src/plugin/schema/README.md"
  },
  "manifestObject": {
    "violation": "is not a JSON object",
    "fix": "Fix the manifest file"
  },
  "extraField": {
    "violation": "extra fields are not allowed",
    "fix": "Remove the unsupported field"
  },
  "idInvalid": {
    "fix": "Use reverse-DNS lowercase, e.g. \"lens.nexus\""
  },
  "folderMismatch": {
    "fix": "Rename the folder to match the manifest id"
  },
  "nameMissing": {
    "violation": "missing name",
    "fix": "Add a display name"
  },
  "versionMissing": {
    "violation": "missing version",
    "fix": "Add a semver version"
  },
  "logoInvalid": {
    "violation": "logo must be a safe plugin-relative SVG path of at most 256 characters",
    "fix": "Use a path such as assets/logo.svg with slash-separated segments starting with a letter, digit, underscore, or hyphen and containing only those characters or dots; omit logo for the placeholder"
  },
  "capabilitiesArray": {
    "violation": "capabilities must be an array",
    "fix": "Use a JSON array of capability strings"
  },
  "unknownCapability": {
    "fix": "Use a capability from the contract's closed set (contract §5)"
  },
  "contributesObject": {
    "violation": "contributes must be an object",
    "fix": "Use { surfaces: [...], rail: [...], commands: [...] }"
  },
  "contributionArray": {
    "fix": "Use a JSON array of contribution objects"
  },
  "surfaceObject": {
    "violation": "surface contribution must be an object",
    "fix": "Use a surface contribution object"
  },
  "surfaceIdMissing": {
    "violation": "surface without an id",
    "fix": "Add an id"
  },
  "surfaceLabelMissing": {
    "violation": "surface without a label",
    "fix": "Add a display label"
  },
  "surfaceSlotInvalid": {
    "fix": "Use one of: main, left, right, bottom"
  },
  "surfaceChromeInvalid": {
    "fix": "Use one of: main, inspector, rail"
  },
  "surfacePresentationInvalid": {
    "violation": "presentation must be \"chat\" or \"view\"",
    "fix": "Use \"presentation\": \"chat\" or \"presentation\": \"view\""
  },
  "surfaceDuplicateId": {
    "fix": "Contribution ids must be unique within a plugin"
  },
  "surfaceMainHeaderInset": {
    "fix": "Add \"headerInset\": \"offset\" | \"under\""
  },
  "surfaceNonMainHeaderInset": {
    "violation": "headerInset is only valid for main surfaces",
    "fix": "Remove \"headerInset\""
  },
  "surfaceHeaderRightControlsInvalid": {
    "violation": "headerRightControls must be a boolean",
    "fix": "Use true or false"
  },
  "surfaceNonMainHeaderRightControls": {
    "violation": "HeaderRightControls are only valid for main surfaces",
    "fix": "Remove \"headerRightControls\" or move the surface to slot \"main\""
  },
  "surfaceHeaderInvalid": {
    "violation": "header must be \"descriptor\"",
    "fix": "Use \"header\": \"descriptor\" when the surface binds a header descriptor factory, or remove \"header\""
  },
  "surfaceRailBehaviorInvalid": {
    "violation": "invalid railBehavior",
    "fix": "Use available, follow or dedicated"
  },
  "surfaceRegionClaimInvalid": {
    "fix": "Use \"regionClaim\": \"shared\" or \"exclusive\""
  },
  "surfaceListedInvalid": {
    "violation": "listed must be a boolean",
    "fix": "Use true or false"
  },
  "surfaceSeatInvalid": {
    "violation": "seat is not one of the known places",
    "fix": "Use \"ticket-tab\", \"ticket-mark\", \"ticket-card\" or \"commit-window\", with \"listed\": false"
  },
  "surfaceShowsNotesInvalid": {
    "violation": "showsNotes must be an array of strings",
    "fix": "Use a JSON array of note forms, with * for any text"
  },
  "surfaceCompanionInvalid": {
    "violation": "companionOf must be a string",
    "fix": "Use the sibling surface id"
  },
  "surfaceRestorableParamsInvalid": {
    "violation": "restorableParams must be an array of strings",
    "fix": "Use a JSON array of param key strings"
  },
  "surfaceCardinalityInvalid": {
    "violation": "cardinality must be 1",
    "fix": "Use \"cardinality\": 1 or omit the field"
  },
  "surfaceInitialStateInvalid": {
    "violation": "initialState must be a JSON object",
    "fix": "Use a JSON object for initialState"
  },
  "panePickerObject": {
    "violation": "pane picker contribution must be an object",
    "fix": "Use a pane picker contribution object"
  },
  "panePickerIdMissing": {
    "violation": "pane picker contribution without an id",
    "fix": "Add an id"
  },
  "panePickerTitleMissing": {
    "violation": "pane picker contribution without a title",
    "fix": "Add a title"
  },
  "panePickerSurfaceMissing": {
    "violation": "pane picker contribution without a surfaceId",
    "fix": "Add the manifest-declared surface id to open"
  },
  "panePickerSurfaceUnknown": {
    "fix": "Reference a surface declared under contributes.surfaces"
  },
  "referenceKindObject": {
    "violation": "reference kind must be an object",
    "fix": "Declare { id, title, grammar, surface }"
  },
  "referenceKindIdInvalid": {
    "violation": "reference kind id must be a lowercase letter, then letters, digits or dashes (at most 32)",
    "fix": "Use an id such as \"agent\""
  },
  "referenceKindDuplicate": {
    "violation": "two reference kinds share an id or a grammar",
    "fix": "Give each reference kind its own id and its own grammar"
  },
  "referenceKindTitleMissing": {
    "violation": "missing title",
    "fix": "Add a reference kind title"
  },
  "referenceKindGrammarInvalid": {
    "violation": "grammar must be one of at-name, hash-name, prefixed-hex",
    "fix": "Use a host grammar; a plugin declares no pattern of its own"
  },
  "referenceKindPrefixInvalid": {
    "violation": "a prefixed-hex kind needs a prefix of 1 to 8 lowercase letters and an underscore; other grammars take none",
    "fix": "Give prefixed-hex a prefix such as \"m_\", and no other grammar a prefix"
  },
  "referenceKindSurfaceUnknown": {
    "fix": "Reference a surface declared under contributes.surfaces"
  },
  "peekObject": {
    "violation": "peek contribution must be an object",
    "fix": "Declare { id, version: 1, mode: \"description\" | \"custom\" }"
  },
  "peekIdInvalid": {
    "violation": "peek id must be a lowercase letter, then letters, digits or dashes (at most 32)",
    "fix": "Use an id such as \"ticket\" or \"track\""
  },
  "peekDuplicate": {
    "violation": "duplicate peek id",
    "fix": "Give each peek contribution a unique id within the plugin"
  },
  "peekVersionInvalid": {
    "violation": "peek version must be 1",
    "fix": "Use \"version\": 1"
  },
  "peekModeInvalid": {
    "violation": "peek mode must be \"description\" or \"custom\"",
    "fix": "Use \"description\" for host-rendered sections or \"custom\" for a UI Body component"
  },
  "peekReferenceKindUnknown": {
    "fix": "Reference a kind declared under contributes.referenceKinds by this same plugin"
  },
  "peekCustomModeRequiresFrontend": {
    "violation": "custom peek mode requires a frontend UI entry",
    "fix": "Declare frontend.entry or use \"mode\": \"description\" for plain-data-only plugins"
  },
  "fileEditorObject": {
    "violation": "file editor contribution must be an object",
    "fix": "Declare { id, title, extensions, binaryCapable } with maxEditBytes or surface"
  },
  "fileEditorIdMissing": {
    "violation": "file editor without an id",
    "fix": "Add an id"
  },
  "fileEditorIdDuplicate": {
    "violation": "duplicate file editor id",
    "fix": "Give each file editor contribution a unique id within the plugin"
  },
  "fileEditorTitleMissing": {
    "violation": "file editor without a title",
    "fix": "Add a title"
  },
  "fileEditorSurfaceUnknown": {
    "violation": "file editor names a surface the plugin does not declare",
    "fix": "Name one of contributes.surfaces, or leave surface out for an editor that takes the place of the viewer"
  },
  "fileEditorExtensionsInvalid": {
    "violation": "file editor extensions must be a non-empty array of dotted lowercase file extensions",
    "fix": "List one or more extensions such as [\".pptx\", \".ppt\"]"
  },
  "fileEditorExtensionInvalid": {
    "violation": "file editor extension must start with a dot followed by lowercase letters, digits, dots, underscores or hyphens",
    "fix": "Use a lowercase extension such as \".pptx\""
  },
  "fileEditorExtensionDuplicate": {
    "violation": "duplicate file editor extension",
    "fix": "List each extension once"
  },
  "fileEditorBinaryCapableInvalid": {
    "violation": "binaryCapable must be a boolean",
    "fix": "Use true or false"
  },
  "fileEditorMaxEditBytesInvalid": {
    "violation": "maxEditBytes must be a positive integer up to 1073741824",
    "fix": "Use a positive byte ceiling such as 52428800"
  },
  "surfaceWholeScreenInvalid": {
    "violation": "surface wholeScreen declaration is invalid",
    "fix": "Use { eligible?: boolean, leftTabs?: (up to 4), rightTabs?: (up to 4) } with unique id and label on each tab"
  },
  "fileEditorWholeScreenInvalid": {
    "violation": "file editor wholeScreen declaration is invalid",
    "fix": "Use { eligible?: boolean, leftTab?: { id, label, icon? }, rightTabs?: (up to 4) } with unique id and label on each tab"
  },
  "panePickerRegionInvalid": {
    "violation": "defaultRegion must be \"main\", \"right\", or \"floating\"",
    "fix": "Use \"main\", \"right\", or \"floating\""
  },
  "panePickerPlacementInvalid": {
    "violation": "defaultPlacement must be \"tab\" or \"split\"",
    "fix": "Use \"tab\" or \"split\""
  },
  "panePickerParamsInvalid": {
    "violation": "params must be an object",
    "fix": "Use a durable JSON object for params"
  },
  "panePickerLookInvalid": {
    "violation": "order, atFirst, live, hue or drawing has an unknown value",
    "fix": "Use an integer order, true or false, and a hue and drawing named in the schema"
  },
  "panePickerCapabilitiesInvalid": {
    "violation": "capabilities must be an array of strings",
    "fix": "Use a JSON array of capability strings"
  },
  "railObject": {
    "violation": "rail contribution must be an object",
    "fix": "Use a rail contribution object"
  },
  "railIdMissing": {
    "violation": "rail contribution without an id",
    "fix": "Add an id"
  },
  "railLabelMissing": {
    "violation": "rail contribution without a label",
    "fix": "Add a label"
  },
  "railPlacementInvalid": {
    "violation": "must be \"section\", \"takeover\", \"footer\", or \"workspace\"",
    "fix": "Use \"placement\": \"section\", \"takeover\", \"footer\", or \"workspace\""
  },
  "railDefaultCollapsedInvalid": {
    "violation": "defaultCollapsed must be a boolean",
    "fix": "Use true or false"
  },
  "commandObject": {
    "violation": "command contribution must be an object",
    "fix": "Use a command contribution object"
  },
  "commandIdMissing": {
    "violation": "command without an id",
    "fix": "Add an id"
  },
  "commandTitleMissing": {
    "violation": "missing title",
    "fix": "Add a command title"
  },
  "projectIntegrationObject": {
    "violation": "project integration contribution must be an object",
    "fix": "Use a project integration contribution object"
  },
  "projectIntegrationIdInvalid": {
    "violation": "project integration id is invalid",
    "fix": "Use \"action-board\", \"nexus\", or \"changes\""
  },
  "projectIntegrationContractInvalid": {
    "violation": "project integration contract is invalid",
    "fix": "Use the official contract paired with the contribution id"
  },
  "projectIntegrationVersionInvalid": {
    "violation": "project integration version is unsupported",
    "fix": "Use contract version 1"
  },
  "projectIntegrationTitleMissing": {
    "violation": "project integration title is missing",
    "fix": "Add a title"
  },
  "projectIntegrationGoToLabelMissing": {
    "violation": "project integration Go-to label is missing",
    "fix": "Add goToLabel"
  },
  "projectIntegrationRuntimeLinksObject": {
    "violation": "runtimeLinks must be an object",
    "fix": "Use { \"write\": [\"<kind>\", ...] }"
  },
  "projectIntegrationRuntimeLinksWriteInvalid": {
    "violation": "runtimeLinks.write must be a non-empty array of runtime link kinds",
    "fix": "List the kinds this integration writes, e.g. [\"nexus-thread\"], or omit runtimeLinks to stay read-only"
  },
  "projectIntegrationRuntimeLinkKindInvalid": {
    "violation": "runtime link kind must match [a-z0-9][a-z0-9._-]{0,63}",
    "fix": "Use a lowercase token such as \"nexus-thread\""
  },
  "projectIntegrationRuntimeLinkKindDuplicate": {
    "violation": "duplicate runtime link kind",
    "fix": "List each kind once"
  },
  "projectIntegrationFleetObject": {
    "violation": "fleet must be an object",
    "fix": "Use { \"kinds\": [\"<kind>\", ...], \"label\": \"<label>\" }"
  },
  "projectIntegrationFleetKindsInvalid": {
    "violation": "fleet.kinds must be a non-empty array of runtime link kinds",
    "fix": "List the runtime link kinds that are Fleet members, e.g. [\"my-agent\"], or omit fleet"
  },
  "projectIntegrationFleetLabelInvalid": {
    "violation": "fleet.label must be a non-blank string of at most 64 characters without control characters",
    "fix": "Use a short human label such as \"Linked agent\""
  },
  "projectPageComponentsInvalid": {
    "violation": "pageComponents requires a non-empty list and a fleet declaration on this integration",
    "fix": "Declare fleet on the same integration or omit pageComponents"
  },
  "projectPageComponentInvalid": {
    "violation": "invalid page component declaration",
    "fix": "Use a unique lowercase id such as agent-activity, version 1 and source fleet"
  },
  "projectPageComponentDuplicate": {
    "violation": "duplicate page component id",
    "fix": "Give each page component a unique id within the plugin"
  },
  "projectIntegrationProjectTabObject": {
    "violation": "projectTab must be an object",
    "fix": "Use { \"label\": \"<tab label>\" }"
  },
  "projectIntegrationProjectTabLabelInvalid": {
    "violation": "projectTab.label must be a non-blank string of at most 32 characters without control characters",
    "fix": "Use a short tab label such as \"Nexus\""
  },
  "settingObject": {
    "violation": "settings contribution must be an object",
    "fix": "Use a settings contribution object"
  },
  "settingIdMissing": {
    "violation": "settings contribution without an id",
    "fix": "Add an id"
  },
  "settingTitleMissing": {
    "violation": "settings contribution without a title",
    "fix": "Add a title"
  },
  "settingCategoryMissing": {
    "violation": "settings contribution without a category",
    "fix": "Add a category"
  },
  "settingSurfaceMissing": {
    "violation": "settings contribution without a surfaceId",
    "fix": "Reference a manifest-declared settings surface"
  },
  "settingKeywordsInvalid": {
    "violation": "settings keywords must be an array of strings",
    "fix": "Use a JSON array of keyword strings"
  },
  "settingSectionsInvalid": {
    "violation": "invalid settings sections or rows",
    "fix": "Use unique section keys and row ids, give each row a declared section and use sectionTabs only with sections"
  },
  "settingRailInvalid": {
    "violation": "settings rail must be an object",
    "fix": "Use { \"label\": \"...\" }"
  },
  "settingRailLabelMissing": {
    "violation": "settings rail without a label",
    "fix": "Add a rail label"
  },
  "settingRailOrderInvalid": {
    "violation": "settings rail order must be a number",
    "fix": "Use a numeric rail order"
  },
  "settingDataBoundaryInvalid": {
    "violation": "settings dataBoundary must be \"plugin\"",
    "fix": "Use \"dataBoundary\": \"plugin\""
  },
  "backendObject": {
    "violation": "backend must be an object",
    "fix": "Use a backend declaration object"
  },
  "backendKindInvalid": {
    "violation": "backend kind must be \"python\" or \"process\"",
    "fix": "Use \"kind\": \"python\" or \"kind\": \"process\""
  },
  "backendPythonModule": {
    "violation": "backend kind \"python\" requires a module",
    "fix": "Add \"module\": \"<import path>\", e.g. \"lens_nexus.backend\""
  },
  "backendProcessCommand": {
    "violation": "backend kind \"process\" requires a command",
    "fix": "Add \"command\": [\"<executable>\", ...]"
  },
  "sidecarsArray": {
    "violation": "sidecars must be an array",
    "fix": "Use a JSON array of sidecar declarations"
  },
  "sidecarObject": {
    "violation": "sidecar declaration must be an object",
    "fix": "Use a sidecar declaration object"
  },
  "sidecarIdMissing": {
    "violation": "sidecar without an id",
    "fix": "Add an id"
  },
  "sidecarCommandInvalid": {
    "violation": "sidecar command must be a non-empty array of strings",
    "fix": "Use \"command\": [\"<executable>\", ...]"
  },
  "sidecarHealthMissing": {
    "violation": "missing health",
    "fix": "Add \"health\": { \"kind\": \"http\", \"url\": \"...\" }"
  },
  "sidecarHealthObject": {
    "violation": "health must be an object",
    "fix": "Use \"health\": { \"kind\": \"http\", \"url\": \"...\" }"
  },
  "sidecarHealthKind": {
    "violation": "health.kind must be \"http\"",
    "fix": "Use \"kind\": \"http\""
  },
  "sidecarHealthUrl": {
    "violation": "health.url must be a string",
    "fix": "Add a health URL"
  },
  "sidecarRestart": {
    "violation": "must be \"backoff\" or \"never\"",
    "fix": "Use \"restart\": \"backoff\" or \"never\""
  },
  "sidecarEnv": {
    "violation": "env must be an object of strings",
    "fix": "Use string environment values"
  },
  "sidecarCapability": {
    "violation": "sidecars declared without the sidecar capability",
    "fix": "Add \"sidecar\" to capabilities"
  },
  "agentToolCapability": {
    "violation": "agentTools declared without the mcp:tools capability",
    "fix": "Add \"mcp:tools\" to capabilities"
  },
  "agentToolBackendRequired": {
    "violation": "agentTools require a backend handler",
    "fix": "Declare a python or process backend in lens-plugin.json#backend"
  },
  "agentToolsTooMany": {
    "violation": "too many agentTools (maximum 64)",
    "fix": "Declare at most 64 agentTools per plugin"
  },
  "agentToolObject": {
    "violation": "agent tool contribution must be an object",
    "fix": "Use an agent tool contribution object"
  },
  "agentToolIdInvalid": {
    "violation": "agent tool id must match ^[a-z][a-z0-9_]{0,63}$",
    "fix": "Use lowercase snake_case, e.g. \"list_items\""
  },
  "agentToolDuplicateId": {
    "fix": "Agent tool ids must be unique within a plugin"
  },
  "agentToolTitleInvalid": {
    "violation": "agent tool title must be a non-empty single-line string of at most 120 characters",
    "fix": "Add a concise display title"
  },
  "agentToolDescriptionInvalid": {
    "violation": "agent tool description must be a non-empty string of at most 2048 characters",
    "fix": "Add a clear tool description"
  },
  "agentToolCommandInvalid": {
    "violation": "agent tool command must match <namespace>.<method>",
    "fix": "Use a backend command owned by this plugin's namespace"
  },
  "agentToolCommandNamespace": {
    "fix": "Agent tool commands must target this plugin's own wire namespace"
  },
  "agentToolEffectInvalid": {
    "violation": "agent tool effect must be \"read\", \"write\", or \"destructive\"",
    "fix": "Use \"read\", \"write\", or \"destructive\""
  },
  "agentToolScopeInvalid": {
    "violation": "agent tool resourceScope must match mcp:<namespace>/<path>",
    "fix": "Use a path-like ACL scope under mcp:<namespace>/, e.g. \"mcp:action_board/read\""
  },
  "agentToolScopeNamespace": {
    "fix": "Agent tool resourceScope must start with mcp:<this plugin namespace>/"
  },
  "agentToolTimeoutInvalid": {
    "violation": "agent tool timeoutMs must be an integer between 100 and 60000",
    "fix": "Use an integer timeoutMs in [100, 60000] or omit it for the 15000ms default"
  },
  "agentToolInputSchemaInvalid": {
    "violation": "invalid agent tool inputSchema",
    "fix": "Use a strict object schema with additionalProperties: false"
  },
  "agentToolOutputSchemaInvalid": {
    "violation": "invalid agent tool outputSchema",
    "fix": "Use a strict object schema with additionalProperties: false"
  },
  "frontendObject": {
    "violation": "frontend must be an object",
    "fix": "Use { \"entry\": \"ui\" }"
  },
  "frontendEntry": {
    "violation": "frontend.entry must be a string",
    "fix": "Add \"entry\": \"ui\""
  },
  "activationArray": {
    "violation": "activation must be an array of strings",
    "fix": "Use activation event strings"
  },
  "usesInvalid": {
    "violation": "uses must be an array of provided library names",
    "fix": "List only libraries supplied by Lens in uses"
  },
  "requiresArray": {
    "violation": "requires must be an array of plugin ids",
    "fix": "Use a JSON array of reverse-DNS plugin ids, e.g. [\"lens.action-board\"]"
  },
  "requiresInvalid": {
    "violation": "invalid plugin id in requires",
    "fix": "Use reverse-DNS plugin ids in requires, e.g. \"lens.action-board\""
  },
  "dataObject": {
    "violation": "data must be a JSON object",
    "fix": "Use { \"stores\": [...], \"extensions\": [...] }"
  },
  "dataCapability": {
    "violation": "data block declared without \"storage:data\" capability",
    "fix": "Add \"storage:data\" to capabilities in lens-plugin.json"
  },
  "dataStoresArray": {
    "violation": "data.stores must be a JSON array",
    "fix": "Provide an array of store declarations under data.stores"
  },
  "dataStoreObject": {
    "violation": "store declaration must be an object",
    "fix": "Use a JSON object for each store"
  },
  "dataStoreSlugInvalid": {
    "violation": "invalid C24 store slug",
    "fix": "Use a lowercase slug matching ^[a-z][a-z0-9-]{0,63}$"
  },
  "dataStoreSlugDuplicate": {
    "violation": "duplicate store slug",
    "fix": "Store slugs must be unique within a plugin"
  },
  "dataStoreDurabilityInvalid": {
    "violation": "invalid durability",
    "fix": "Set durability to \"product\" or \"rebuildable\""
  },
  "dataStoreStorageClassInvalid": {
    "violation": "invalid storageClass",
    "fix": "Set storageClass to \"durable\", \"transport\", \"stream\", or \"cache\""
  },
  "dataStoreRetentionInvalid": {
    "violation": "invalid retention",
    "fix": "Set retention to \"keep\", \"14d\", \"24h\", or \"on_delivery\""
  },
  "dataStoreSchemaVersionInvalid": {
    "violation": "invalid schemaVersion",
    "fix": "Set schemaVersion to an integer >= 1"
  },
  "dataStoreSharedAccessInvalid": {
    "violation": "invalid sharedAccess",
    "fix": "Set sharedAccess to \"none\", \"read\", or \"read_write\""
  },
  "dataStoreTablesInvalid": {
    "violation": "invalid tables declaration",
    "fix": "Use an array of lowercase snake_case table names matching ^[a-z][a-z0-9_]{0,63}$"
  },
  "dataStoreCollectionsInvalid": {
    "violation": "store must declare at least one collection",
    "fix": "Add one or more collection entries to data.stores[].collections"
  },
  "dataCollectionVectorDimInvalid": {
    "violation": "invalid vectorDim",
    "fix": "Set vectorDim to an integer between 1 and 4096"
  },
  "dataFilesArray": {
    "violation": "data.files must be a JSON array",
    "fix": "Provide an array of file declarations under data.files"
  },
  "dataFileObject": {
    "violation": "file declaration must be an object",
    "fix": "Use a JSON object for each entry in data.files"
  },
  "dataFileNameInvalid": {
    "violation": "invalid storage file name",
    "fix": "Use a lowercase file name matching ^[a-z][a-z0-9._-]{0,63}$"
  },
  "dataFileNameDuplicate": {
    "violation": "duplicate storage file name",
    "fix": "File names must be unique within data.files"
  },
  "dataCollectionObject": {
    "violation": "collection must be an object",
    "fix": "Use a JSON object for each collection"
  },
  "dataCollectionNameInvalid": {
    "violation": "invalid collection name",
    "fix": "Use lowercase snake_case matching ^[a-z][a-z0-9_]{0,63}$"
  },
  "dataCollectionNameDuplicate": {
    "violation": "duplicate collection name in store",
    "fix": "Collection names must be unique within a store"
  },
  "dataCollectionBaseInvalid": {
    "violation": "unknown base datatype",
    "fix": "Use one of: \"LensRecord\", \"LensLink\", \"LensEvent\", \"LensKV\""
  },
  "dataCollectionExtensibleInvalid": {
    "violation": "extensible must be a boolean",
    "fix": "Use true or false"
  },
  "dataCollectionKvExtensible": {
    "violation": "LensKV collections cannot be extensible",
    "fix": "Set extensible to false or use LensRecord / LensLink / LensEvent"
  },
  "dataCollectionIndexesInvalid": {
    "violation": "invalid indexes declaration",
    "fix": "Use an array of non-empty arrays of valid field identifier strings"
  },
  "dataCollectionWritableByInvalid": {
    "violation": "writableBy must be an array of plugin ids or \"*\"",
    "fix": "Use e.g. [\"*\"] or [\"lens.project\"]"
  },
  "dataCollectionImmutableDeleteKindsInvalid": {
    "violation": "immutableDeleteKinds must be an array of non-empty strings",
    "fix": "List event kind strings that cannot be deleted"
  },
  "dataExportsArray": {
    "violation": "exports must be an array",
    "fix": "Use an array of export declarations"
  },
  "dataExportObject": {
    "violation": "export must be an object",
    "fix": "Use a JSON object for each export"
  },
  "dataExportNameInvalid": {
    "violation": "invalid export name",
    "fix": "Use an export name matching ^[a-z][a-z0-9_.-]{0,63}$"
  },
  "dataExportNameDuplicate": {
    "violation": "duplicate export name",
    "fix": "Export names must be unique per store"
  },
  "dataExportCollectionUnknown": {
    "violation": "export references undeclared collection",
    "fix": "Reference a collection declared in the same store"
  },
  "dataExportModeInvalid": {
    "violation": "unsupported export mode",
    "fix": "Set export mode to \"read\""
  },
  "dataExportAllowInvalid": {
    "violation": "allow must be a non-empty array of plugin ids or \"*\"",
    "fix": "Use [\"*\"] or list allowed plugin ids"
  },
  "dataExtensionsArray": {
    "violation": "data.extensions must be a JSON array",
    "fix": "Provide an array of extension declarations under data.extensions"
  },
  "dataExtensionObject": {
    "violation": "extension declaration must be an object",
    "fix": "Use a JSON object for each extension"
  },
  "dataExtensionTargetPluginInvalid": {
    "violation": "invalid targetPlugin",
    "fix": "Use a valid reverse-DNS plugin id"
  },
  "dataExtensionRequiresMissing": {
    "violation": "extension targets a plugin not listed in requires",
    "fix": "Add the target plugin id to requires in lens-plugin.json"
  },
  "dataExtensionTargetCollectionInvalid": {
    "violation": "invalid targetCollection",
    "fix": "Use a valid collection name matching ^[a-z][a-z0-9_]{0,63}$"
  },
  "dataExtensionTargetStoreInvalid": {
    "violation": "invalid targetStore",
    "fix": "Use a valid C24 store slug or omit targetStore"
  },
  "dataExtensionIndexPathsInvalid": {
    "violation": "indexPaths must be an array of field identifier strings",
    "fix": "Use e.g. [\"projectId\", \"trackId\"]"
  }
} as const;

export type FixedCapability = (typeof PLUGIN_CAPABILITIES)[number];
export type Capability = FixedCapability | `plugin:${string}:open`;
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
  | `onSurface:${string}`
  | `onRail:${string}`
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
  version: 1;
  source: "fleet";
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

export type PluginReferenceKindGrammar = "at-name" | "hash-name" | "prefixed-hex";

/** A kind of reference this plugin resolves in text it does not own (presentation only). */
export interface PluginReferenceKindContribution {
  id: string;
  title: string;
  grammar: PluginReferenceKindGrammar;
  /** prefixed-hex only: the id's fixed prefix (`m_`). */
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

/** A file editor/viewer contributed for the Files `fileEditors` seat. */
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

export type PluginPeekMode = "description" | "custom";

/** A component peek contributed under the shared peek protocol. */
export interface PluginPeekContribution {
  id: string;
  version: 1;
  mode: PluginPeekMode;
  referenceKind?: string;
}

export type PluginPanePickerRegion = "main" | "right" | "floating";
export type PluginPanePickerPlacement = "tab" | "split";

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
  /** The plugin binds a source of rows with `ctx.panePicker.bind`. */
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
  if (!seg) throw new Error(`plugin id ${id} has no namespace segment`);
  return seg.replace(/-/g, "_");
}

export function agentToolWireName(pluginId: PluginId, toolId: string): string {
  return `${pluginNamespace(pluginId)}__${toolId}`;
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
  return `[plugin-gate] ${error.pluginId}: ${error.locus} ${error.violation}. ${error.fix}.`;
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
    return fail(folder, `lens-plugin.json#${topExtra}`, "extraField");
  }

  const id = stringValue(raw.id);
  if (!id || !PLUGIN_ID_PATTERN.test(id)) {
    return fail(
      folder,
      "lens-plugin.json#id",
      "idInvalid",
      `"${String(raw.id)}" is not a valid plugin id`,
    );
  }
  if (id !== folder) {
    return fail(
      folder,
      "lens-plugin.json#id",
      "folderMismatch",
      `plugin folder "${folder}" must match the manifest id "${id}"`,
      `Rename the folder to "${id}"`,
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
        `unknown capability "${String(capability)}"`,
      );
    }
  }

  if (raw.contributes !== undefined) {
    if (!isRecord(raw.contributes)) {
      return fail(folder, "lens-plugin.json#contributes", "contributesObject");
    }
    const extra = firstExtraKey(raw.contributes, CONTRIBUTES_FIELDS);
    if (extra) {
      return fail(folder, `lens-plugin.json#contributes.${extra}`, "extraField");
    }
    for (const plane of CONTRIBUTES_FIELDS) {
      const value = raw.contributes[plane];
      if (value !== undefined && !Array.isArray(value)) {
        return fail(
          folder,
          `lens-plugin.json#contributes.${plane}`,
          "contributionArray",
          `contributes.${plane} must be an array`,
        );
      }
    }

    const surfaces = raw.contributes.surfaces ?? [];
    const seenSurfaceIds = new Set<string>();
    for (const [index, surface] of (surfaces as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.surfaces[${index}]`;
      if (!isRecord(surface)) return fail(folder, locus, "surfaceObject");
      const extra = firstExtraKey(surface, SURFACE_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      const surfaceId = stringValue(surface.id);
      if (!surfaceId) return fail(folder, locus, "surfaceIdMissing");
      if (seenSurfaceIds.has(surfaceId)) {
        return fail(
          folder,
          locus,
          "surfaceDuplicateId",
          `duplicate surface id "${surfaceId}"`,
        );
      }
      seenSurfaceIds.add(surfaceId);
      const slot = surface.slot;
      if (typeof slot !== "string" || !PLUGIN_SLOTS.includes(slot as PluginSlot)) {
        return fail(
          folder,
          `${locus}.slot`,
          "surfaceSlotInvalid",
          `slot "${String(slot)}" is not valid`,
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
          `surface "${surfaceId}" declares slot "main" without headerInset`,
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
          `${locus}.headerRightControls`,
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
        return fail(folder, `${locus}.header`, "surfaceHeaderInvalid");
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
          `${locus}.chrome`,
          "surfaceChromeInvalid",
          `chrome "${String(surface.chrome)}" is not valid`,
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
          `${locus}.presentation`,
          "surfacePresentationInvalid",
        );
      }
      if (
        surface.railBehavior !== undefined &&
        !RAIL_BEHAVIORS.includes(surface.railBehavior as RailBehavior)
      ) {
        return fail(folder, `${locus}.railBehavior`, "surfaceRailBehaviorInvalid");
      }
      if (
        surface.regionClaim !== undefined &&
        (typeof surface.regionClaim !== "string" ||
          !REGION_CLAIMS.includes(surface.regionClaim as RegionClaim))
      ) {
        return fail(folder, `${locus}.regionClaim`, "surfaceRegionClaimInvalid");
      }
      if (surface.listed !== undefined && typeof surface.listed !== "boolean") {
        return fail(folder, `${locus}.listed`, "surfaceListedInvalid");
      }
      if (
        surface.seat !== undefined &&
        (typeof surface.seat !== "string" ||
          !SURFACE_SEATS.includes(surface.seat as SurfaceSeat) ||
          surface.listed !== false)
      ) {
        return fail(folder, `${locus}.seat`, "surfaceSeatInvalid");
      }
      if (surface.showsNotes !== undefined && !stringArray(surface.showsNotes)) {
        return fail(folder, `${locus}.showsNotes`, "surfaceShowsNotesInvalid");
      }
      if (
        surface.companionOf !== undefined &&
        typeof surface.companionOf !== "string"
      ) {
        return fail(folder, `${locus}.companionOf`, "surfaceCompanionInvalid");
      }
      if (
        surface.restorableParams !== undefined &&
        !stringArray(surface.restorableParams)
      ) {
        return fail(
          folder,
          `${locus}.restorableParams`,
          "surfaceRestorableParamsInvalid",
        );
      }
      if (surface.cardinality !== undefined && surface.cardinality !== 1) {
        return fail(
          folder,
          `${locus}.cardinality`,
          "surfaceCardinalityInvalid",
        );
      }
      if (
        surface.initialState !== undefined &&
        !isRecord(surface.initialState)
      ) {
        return fail(
          folder,
          `${locus}.initialState`,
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
          return fail(folder, `${locus}.wholeScreen`, "surfaceWholeScreenInvalid");
        }
      }
    }

    for (const [index, panePicker] of ((raw.contributes.panePicker ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.panePicker[${index}]`;
      if (!isRecord(panePicker)) return fail(folder, locus, "panePickerObject");
      const extra = firstExtraKey(panePicker, PANE_PICKER_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (!stringValue(panePicker.id)) return fail(folder, locus, "panePickerIdMissing");
      if (!stringValue(panePicker.title)) {
        return fail(folder, `${locus}.title`, "panePickerTitleMissing");
      }
      const paneSurfaceId = stringValue(panePicker.surfaceId);
      if (!paneSurfaceId) {
        return fail(folder, `${locus}.surfaceId`, "panePickerSurfaceMissing");
      }
      if (!seenSurfaceIds.has(paneSurfaceId)) {
        return fail(
          folder,
          `${locus}.surfaceId`,
          "panePickerSurfaceUnknown",
          `unknown surface "${paneSurfaceId}"`,
        );
      }
      if (
        panePicker.defaultRegion !== undefined &&
        panePicker.defaultRegion !== "main" &&
        panePicker.defaultRegion !== "right" &&
        panePicker.defaultRegion !== "floating"
      ) {
        return fail(folder, `${locus}.defaultRegion`, "panePickerRegionInvalid");
      }
      if (
        panePicker.defaultPlacement !== undefined &&
        panePicker.defaultPlacement !== "tab" &&
        panePicker.defaultPlacement !== "split"
      ) {
        return fail(
          folder,
          `${locus}.defaultPlacement`,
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
        return fail(folder, `${locus}.params`, "panePickerParamsInvalid");
      }
      if (
        panePicker.capabilities !== undefined &&
        !stringArray(panePicker.capabilities)
      ) {
        return fail(
          folder,
          `${locus}.capabilities`,
          "panePickerCapabilitiesInvalid",
        );
      }
    }

    const seenReferenceKindIds = new Set<string>();
    const seenReferenceGrammars = new Set<string>();
    for (const [index, kind] of ((raw.contributes.referenceKinds ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.referenceKinds[${index}]`;
      if (!isRecord(kind)) return fail(folder, locus, "referenceKindObject");
      const extra = firstExtraKey(kind, REFERENCE_KIND_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (typeof kind.id !== "string" || !REFERENCE_KIND_ID_PATTERN.test(kind.id)) {
        return fail(folder, `${locus}.id`, "referenceKindIdInvalid");
      }
      if (!stringValue(kind.title)) return fail(folder, `${locus}.title`, "referenceKindTitleMissing");
      if (typeof kind.grammar !== "string" || !(REFERENCE_KIND_GRAMMARS as readonly string[]).includes(kind.grammar)) {
        return fail(folder, `${locus}.grammar`, "referenceKindGrammarInvalid");
      }
      const prefixed = kind.grammar === "prefixed-hex";
      if (
        prefixed
          ? typeof kind.prefix !== "string" || !REFERENCE_KIND_PREFIX_PATTERN.test(kind.prefix)
          : kind.prefix !== undefined
      ) {
        return fail(folder, `${locus}.prefix`, "referenceKindPrefixInvalid");
      }
      const grammarKey = prefixed ? `prefixed-hex:${kind.prefix}` : kind.grammar;
      if (seenReferenceKindIds.has(kind.id) || seenReferenceGrammars.has(grammarKey)) {
        return fail(folder, locus, "referenceKindDuplicate");
      }
      seenReferenceKindIds.add(kind.id);
      seenReferenceGrammars.add(grammarKey);
      const kindSurface = stringValue(kind.surface);
      if (!kindSurface || !seenSurfaceIds.has(kindSurface)) {
        return fail(
          folder,
          `${locus}.surface`,
          "referenceKindSurfaceUnknown",
          `unknown surface "${String(kind.surface ?? "")}"`,
        );
      }
    }

    const seenFileEditorIds = new Set<string>();
    for (const [index, editor] of ((raw.contributes.fileEditors ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.fileEditors[${index}]`;
      if (!isRecord(editor)) return fail(folder, locus, "fileEditorObject");
      const extra = firstExtraKey(editor, FILE_EDITOR_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      const editorId = stringValue(editor.id);
      if (!editorId) return fail(folder, `${locus}.id`, "fileEditorIdMissing");
      if (seenFileEditorIds.has(editorId)) {
        return fail(folder, locus, "fileEditorIdDuplicate", `duplicate file editor id "${editorId}"`);
      }
      seenFileEditorIds.add(editorId);
      if (!stringValue(editor.title)) {
        return fail(folder, `${locus}.title`, "fileEditorTitleMissing");
      }
      const extensions = editor.extensions;
      if (!Array.isArray(extensions) || extensions.length === 0) {
        return fail(folder, `${locus}.extensions`, "fileEditorExtensionsInvalid");
      }
      const seenExts = new Set<string>();
      for (const [extIndex, ext] of (extensions as unknown[]).entries()) {
        const extLocus = `${locus}.extensions[${extIndex}]`;
        if (typeof ext !== "string" || !FILE_EDITOR_EXTENSION_PATTERN.test(ext)) {
          return fail(folder, extLocus, "fileEditorExtensionInvalid");
        }
        if (seenExts.has(ext)) {
          return fail(folder, extLocus, "fileEditorExtensionDuplicate", `duplicate file editor extension "${ext}"`);
        }
        seenExts.add(ext);
      }
      if (typeof editor.binaryCapable !== "boolean") {
        return fail(folder, `${locus}.binaryCapable`, "fileEditorBinaryCapableInvalid");
      }
      if ((editor.surface === undefined || editor.maxEditBytes !== undefined) && (
        typeof editor.maxEditBytes !== "number" ||
        !Number.isInteger(editor.maxEditBytes) ||
        editor.maxEditBytes < 1 ||
        editor.maxEditBytes > FILE_EDITOR_MAX_EDIT_BYTES_MAX
      )) {
        return fail(folder, `${locus}.maxEditBytes`, "fileEditorMaxEditBytesInvalid");
      }
      if (editor.surface !== undefined && !seenSurfaceIds.has(stringValue(editor.surface) ?? "")) {
        return fail(folder, `${locus}.surface`, "fileEditorSurfaceUnknown", `unknown surface "${String(editor.surface)}"`);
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
          return fail(folder, `${locus}.wholeScreen`, "fileEditorWholeScreenInvalid");
        }
      }
    }

    const seenPeekIds = new Set<string>();
    const hasFrontendEntry = isRecord(raw.frontend) && !!stringValue(raw.frontend.entry);
    for (const [index, peek] of ((raw.contributes.peeks ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.peeks[${index}]`;
      if (!isRecord(peek)) return fail(folder, locus, "peekObject");
      const extra = firstExtraKey(peek, PEEK_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (typeof peek.id !== "string" || !PEEK_ID_PATTERN.test(peek.id)) {
        return fail(folder, `${locus}.id`, "peekIdInvalid");
      }
      if (seenPeekIds.has(peek.id)) {
        return fail(folder, locus, "peekDuplicate", `duplicate peek id "${peek.id}"`);
      }
      seenPeekIds.add(peek.id);
      if (peek.version !== PEEK_VERSION) {
        return fail(folder, `${locus}.version`, "peekVersionInvalid");
      }
      if (typeof peek.mode !== "string" || !(PEEK_MODES as readonly string[]).includes(peek.mode)) {
        return fail(folder, `${locus}.mode`, "peekModeInvalid");
      }
      if (peek.mode === "custom" && !hasFrontendEntry) {
        return fail(folder, `${locus}.mode`, "peekCustomModeRequiresFrontend");
      }
      if (peek.referenceKind !== undefined) {
        const refKind = stringValue(peek.referenceKind);
        if (!refKind || !seenReferenceKindIds.has(refKind)) {
          return fail(
            folder,
            `${locus}.referenceKind`,
            "peekReferenceKindUnknown",
            `unknown referenceKind "${String(peek.referenceKind ?? "")}"`,
          );
        }
      }
    }

    for (const [index, rail] of ((raw.contributes.rail ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.rail[${index}]`;
      if (!isRecord(rail)) return fail(folder, locus, "railObject");
      const extra = firstExtraKey(rail, RAIL_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (!stringValue(rail.id)) return fail(folder, locus, "railIdMissing");
      if (!stringValue(rail.label)) return fail(folder, locus, "railLabelMissing");
      if (
        rail.placement !== "section" &&
        rail.placement !== "takeover" &&
        rail.placement !== "footer" &&
        rail.placement !== "workspace"
      ) {
        return fail(folder, `${locus}.placement`, "railPlacementInvalid");
      }
      if (
        rail.defaultCollapsed !== undefined &&
        typeof rail.defaultCollapsed !== "boolean"
      ) {
        return fail(
          folder,
          `${locus}.defaultCollapsed`,
          "railDefaultCollapsedInvalid",
        );
      }
    }

    for (const [index, command] of ((raw.contributes.commands ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.commands[${index}]`;
      if (!isRecord(command)) return fail(folder, locus, "commandObject");
      const extra = firstExtraKey(command, COMMAND_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (!stringValue(command.id)) return fail(folder, locus, "commandIdMissing");
      if (!stringValue(command.title)) {
        return fail(folder, `${locus}.title`, "commandTitleMissing");
      }
    }

    const seenProjectIntegrationIds = new Set<string>();
    const seenPageComponentIds = new Set<string>();
    for (const [index, integration] of ((raw.contributes.projectIntegrations ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.projectIntegrations[${index}]`;
      if (!isRecord(integration)) return fail(folder, locus, "projectIntegrationObject");
      const extra = firstExtraKey(integration, PROJECT_INTEGRATION_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (integration.id !== "action-board" && integration.id !== "nexus" && integration.id !== "changes") {
        return fail(folder, `${locus}.id`, "projectIntegrationIdInvalid");
      }
      if (seenProjectIntegrationIds.has(integration.id)) {
        return fail(folder, locus, "surfaceDuplicateId", `duplicate project integration id "${integration.id}"`);
      }
      seenProjectIntegrationIds.add(integration.id);
      const expectedContract = integration.id === "action-board"
        ? "lens.project-action-board"
        : integration.id === "nexus"
          ? "lens.project-nexus"
          : "lens.project-changes";
      if (integration.contract !== expectedContract) {
        return fail(folder, `${locus}.contract`, "projectIntegrationContractInvalid");
      }
      if (
        typeof integration.version !== "number" ||
        !Number.isInteger(integration.version) ||
        integration.version < 1
      ) {
        return fail(folder, `${locus}.version`, "projectIntegrationVersionInvalid");
      }
      if (!stringValue(integration.title)) {
        return fail(folder, `${locus}.title`, "projectIntegrationTitleMissing");
      }
      if (!stringValue(integration.goToLabel)) {
        return fail(folder, `${locus}.goToLabel`, "projectIntegrationGoToLabelMissing");
      }
      if (integration.runtimeLinks !== undefined) {
        const linksLocus = `${locus}.runtimeLinks`;
        if (!isRecord(integration.runtimeLinks)) {
          return fail(folder, linksLocus, "projectIntegrationRuntimeLinksObject");
        }
        const linksExtra = firstExtraKey(
          integration.runtimeLinks,
          PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS,
        );
        if (linksExtra) return fail(folder, `${linksLocus}.${linksExtra}`, "extraField");
        const write = integration.runtimeLinks.write;
        if (!Array.isArray(write) || write.length === 0) {
          return fail(folder, `${linksLocus}.write`, "projectIntegrationRuntimeLinksWriteInvalid");
        }
        const seenKinds = new Set<string>();
        for (const [kindIndex, kind] of (write as unknown[]).entries()) {
          const kindLocus = `${linksLocus}.write[${kindIndex}]`;
          if (typeof kind !== "string" || !RUNTIME_LINK_KIND_PATTERN.test(kind)) {
            return fail(folder, kindLocus, "projectIntegrationRuntimeLinkKindInvalid");
          }
          if (seenKinds.has(kind)) {
            return fail(
              folder,
              kindLocus,
              "projectIntegrationRuntimeLinkKindDuplicate",
              `duplicate runtime link kind "${kind}"`,
            );
          }
          seenKinds.add(kind);
        }
      }
      const pmKind = integration.projectManagerKind;
      if (pmKind !== undefined && (typeof pmKind !== "string" || !RUNTIME_LINK_KIND_PATTERN.test(pmKind))) {
        return fail(folder, `${locus}.projectManagerKind`, "projectIntegrationRuntimeLinkKindInvalid");
      }
      if (integration.fleet !== undefined) {
        const fleetLocus = `${locus}.fleet`;
        if (!isRecord(integration.fleet)) {
          return fail(folder, fleetLocus, "projectIntegrationFleetObject");
        }
        const fleetExtra = firstExtraKey(integration.fleet, PROJECT_INTEGRATION_FLEET_FIELDS);
        if (fleetExtra) return fail(folder, `${fleetLocus}.${fleetExtra}`, "extraField");
        const fleetKinds = integration.fleet.kinds;
        if (!Array.isArray(fleetKinds) || fleetKinds.length === 0) {
          return fail(folder, `${fleetLocus}.kinds`, "projectIntegrationFleetKindsInvalid");
        }
        const seenFleetKinds = new Set<string>();
        for (const [kindIndex, kind] of (fleetKinds as unknown[]).entries()) {
          const kindLocus = `${fleetLocus}.kinds[${kindIndex}]`;
          if (typeof kind !== "string" || !RUNTIME_LINK_KIND_PATTERN.test(kind)) {
            return fail(folder, kindLocus, "projectIntegrationRuntimeLinkKindInvalid");
          }
          if (seenFleetKinds.has(kind)) {
            return fail(
              folder,
              kindLocus,
              "projectIntegrationRuntimeLinkKindDuplicate",
              `duplicate runtime link kind "${kind}"`,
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
          return fail(folder, `${fleetLocus}.label`, "projectIntegrationFleetLabelInvalid");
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
              component.version !== 1 || component.source !== "fleet") {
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
        const tabLocus = `${locus}.projectTab`;
        if (!isRecord(integration.projectTab)) {
          return fail(folder, tabLocus, "projectIntegrationProjectTabObject");
        }
        const tabExtra = firstExtraKey(integration.projectTab, PROJECT_INTEGRATION_PROJECT_TAB_FIELDS);
        if (tabExtra) return fail(folder, `${tabLocus}.${tabExtra}`, "extraField");
        const tabLabel = integration.projectTab.label;
        if (
          typeof tabLabel !== "string" ||
          tabLabel.trim().length === 0 ||
          Array.from(tabLabel).length > PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH ||
          FLEET_LABEL_CONTROL.test(tabLabel)
        ) {
          return fail(folder, `${tabLocus}.label`, "projectIntegrationProjectTabLabelInvalid");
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
      const locus = `lens-plugin.json#contributes.agentTools[${index}]`;
      if (!isRecord(tool)) {
        return fail(folder, locus, "agentToolObject");
      }
      const extra = firstExtraKey(tool, AGENT_TOOL_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (typeof tool.id !== "string" || !AGENT_TOOL_ID_PATTERN.test(tool.id)) {
        return fail(folder, `${locus}.id`, "agentToolIdInvalid");
      }
      if (seenAgentToolIds.has(tool.id)) {
        return fail(folder, `${locus}.id`, "agentToolDuplicateId", `duplicate agent tool id "${tool.id}"`);
      }
      seenAgentToolIds.add(tool.id);
      if (
        typeof tool.title !== "string" ||
        tool.title.trim().length === 0 ||
        Array.from(tool.title).length > AGENT_TOOL_TITLE_MAX_LENGTH ||
        FLEET_LABEL_CONTROL.test(tool.title)
      ) {
        return fail(folder, `${locus}.title`, "agentToolTitleInvalid");
      }
      if (
        typeof tool.description !== "string" ||
        tool.description.trim().length === 0 ||
        Array.from(tool.description).length > AGENT_TOOL_DESCRIPTION_MAX_LENGTH
      ) {
        return fail(folder, `${locus}.description`, "agentToolDescriptionInvalid");
      }
      if (
        typeof tool.command !== "string" ||
        tool.command.length > AGENT_TOOL_COMMAND_MAX_LENGTH ||
        !AGENT_TOOL_COMMAND_PATTERN.test(tool.command)
      ) {
        return fail(folder, `${locus}.command`, "agentToolCommandInvalid");
      }
      const cmdDomain = tool.command.split(".")[0];
      if (cmdDomain !== toolNamespace) {
        return fail(
          folder,
          `${locus}.command`,
          "agentToolCommandNamespace",
          `command "${tool.command}" targets foreign namespace "${cmdDomain}" (expected "${toolNamespace}.*")`,
        );
      }
      if (typeof tool.effect !== "string" || !(AGENT_TOOL_EFFECTS as readonly string[]).includes(tool.effect)) {
        return fail(folder, `${locus}.effect`, "agentToolEffectInvalid");
      }
      if (
        typeof tool.resourceScope !== "string" ||
        tool.resourceScope.length > AGENT_TOOL_SCOPE_MAX_LENGTH ||
        !AGENT_TOOL_SCOPE_PATTERN.test(tool.resourceScope)
      ) {
        return fail(folder, `${locus}.resourceScope`, "agentToolScopeInvalid");
      }
      if (!tool.resourceScope.startsWith(`mcp:${toolNamespace}/`)) {
        return fail(
          folder,
          `${locus}.resourceScope`,
          "agentToolScopeNamespace",
          `resourceScope "${tool.resourceScope}" does not belong to namespace "mcp:${toolNamespace}/"`,
        );
      }
      if (tool.timeoutMs !== undefined) {
        if (
          typeof tool.timeoutMs !== "number" ||
          !Number.isInteger(tool.timeoutMs) ||
          tool.timeoutMs < AGENT_TOOL_TIMEOUT_MIN ||
          tool.timeoutMs > AGENT_TOOL_TIMEOUT_MAX
        ) {
          return fail(folder, `${locus}.timeoutMs`, "agentToolTimeoutInvalid");
        }
      }
      const inputErr = validateAgentToolSchema(tool.inputSchema);
      if (inputErr) {
        return fail(folder, `${locus}.inputSchema`, "agentToolInputSchemaInvalid", inputErr);
      }
      if (tool.outputSchema !== undefined) {
        const outputErr = validateAgentToolSchema(tool.outputSchema);
        if (outputErr) {
          return fail(folder, `${locus}.outputSchema`, "agentToolOutputSchemaInvalid", outputErr);
        }
      }
    }

    for (const [index, setting] of ((raw.contributes.settings ?? []) as unknown[]).entries()) {
      const locus = `lens-plugin.json#contributes.settings[${index}]`;
      if (!isRecord(setting)) return fail(folder, locus, "settingObject");
      const extra = firstExtraKey(setting, SETTING_FIELDS);
      if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
      if (!stringValue(setting.id)) return fail(folder, locus, "settingIdMissing");
      if (!stringValue(setting.title)) {
        return fail(folder, `${locus}.title`, "settingTitleMissing");
      }
      if (!stringValue(setting.category)) {
        return fail(folder, `${locus}.category`, "settingCategoryMissing");
      }
      if (!stringValue(setting.surfaceId)) {
        return fail(folder, `${locus}.surfaceId`, "settingSurfaceMissing");
      }
      if (
        setting.keywords !== undefined &&
        !stringArray(setting.keywords)
      ) {
        return fail(folder, `${locus}.keywords`, "settingKeywordsInvalid");
      }
      const sections = new Set<string>();
      const rows = new Set<string>();
      for (const kind of ["sections", "rows"] as const) {
        const items = setting[kind];
        if (items === undefined) continue;
        if (!Array.isArray(items)) return fail(folder, locus, "settingSectionsInvalid");
        const isRow = kind === "rows";
        const fields = isRow ? [
  "id",
  "section",
  "label",
  "keywords"
] : [
  "key",
  "title",
  "keywords"
];
        const seen = isRow ? rows : sections;
        for (const item of items) {
          if (!isRecord(item) || firstExtraKey(item, fields)) return fail(folder, locus, "settingSectionsInvalid");
          const key = stringValue(isRow ? item.id : item.key);
          if (!key || /[/?#\s]/.test(key) || seen.has(key) ||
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
          return fail(folder, `${locus}.rail`, "settingRailInvalid");
        }
        const railExtra = firstExtraKey(setting.rail, SETTING_RAIL_FIELDS);
        if (railExtra) {
          return fail(folder, `${locus}.rail.${railExtra}`, "extraField");
        }
        if (!stringValue(setting.rail.label)) {
          return fail(folder, `${locus}.rail`, "settingRailLabelMissing");
        }
        if (
          setting.rail.icon !== undefined &&
          typeof setting.rail.icon !== "string"
        ) {
          return fail(folder, `${locus}.rail.icon`, "settingRailInvalid");
        }
        if (
          setting.rail.group !== undefined &&
          typeof setting.rail.group !== "string"
        ) {
          return fail(folder, `${locus}.rail.group`, "settingRailInvalid");
        }
        if (
          setting.rail.order !== undefined &&
          typeof setting.rail.order !== "number"
        ) {
          return fail(folder, `${locus}.rail.order`, "settingRailOrderInvalid");
        }
      }
      if (setting.dataBoundary !== "plugin") {
        return fail(folder, `${locus}.dataBoundary`, "settingDataBoundaryInvalid");
      }
    }
  }

  if (raw.frontend !== undefined) {
    if (!isRecord(raw.frontend)) {
      return fail(folder, "lens-plugin.json#frontend", "frontendObject");
    }
    const extra = firstExtraKey(raw.frontend, FRONTEND_FIELDS);
    if (extra) return fail(folder, `lens-plugin.json#frontend.${extra}`, "extraField");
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
    if (extra) return fail(folder, `lens-plugin.json#backend.${extra}`, "extraField");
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
    const locus = `lens-plugin.json#sidecars[${index}]`;
    if (!isRecord(sidecar)) return fail(folder, locus, "sidecarObject");
    const extra = firstExtraKey(sidecar, SIDECAR_FIELDS);
    if (extra) return fail(folder, `${locus}.${extra}`, "extraField");
    if (!stringValue(sidecar.id)) return fail(folder, locus, "sidecarIdMissing");
    if (!stringArray(sidecar.command) || sidecar.command.length === 0) {
      return fail(folder, `${locus}.command`, "sidecarCommandInvalid");
    }
    if (sidecar.health === undefined) {
      return fail(folder, `${locus}.health`, "sidecarHealthMissing");
    }
    if (!isRecord(sidecar.health)) {
      return fail(folder, `${locus}.health`, "sidecarHealthObject");
    }
    const healthExtra = firstExtraKey(sidecar.health, HEALTH_FIELDS);
    if (healthExtra) return fail(folder, `${locus}.health.${healthExtra}`, "extraField");
    if (sidecar.health.kind !== "http") {
      return fail(folder, `${locus}.health.kind`, "sidecarHealthKind");
    }
    if (!stringValue(sidecar.health.url)) {
      return fail(folder, `${locus}.health.url`, "sidecarHealthUrl");
    }
    if (
      typeof sidecar.restart !== "string" ||
      !SIDECAR_RESTART_POLICIES.includes(sidecar.restart as SidecarRestartPolicy)
    ) {
      return fail(folder, `${locus}.restart`, "sidecarRestart");
    }
    if (
      sidecar.env !== undefined &&
      (!isRecord(sidecar.env) || !hasOnlyStringValues(sidecar.env))
    ) {
      return fail(folder, `${locus}.env`, "sidecarEnv");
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
        return fail(folder, `lens-plugin.json#requires[${rIdx}]`, "requiresInvalid");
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
    if (extraData) return fail(folder, `lens-plugin.json#data.${extraData}`, "extraField");

    const stores = raw.data.stores ?? [];
    if (!Array.isArray(stores)) {
      return fail(folder, "lens-plugin.json#data.stores", "dataStoresArray");
    }
    const seenSlugs = new Set<string>();
    for (const [sIdx, store] of (stores as unknown[]).entries()) {
      const sLocus = `lens-plugin.json#data.stores[${sIdx}]`;
      if (!isRecord(store)) return fail(folder, sLocus, "dataStoreObject");
      const extraStore = firstExtraKey(store, DATA_STORE_FIELDS);
      if (extraStore) return fail(folder, `${sLocus}.${extraStore}`, "extraField");
      if (typeof store.slug !== "string" || !DATA_STORE_SLUG_PATTERN.test(store.slug)) {
        return fail(folder, `${sLocus}.slug`, "dataStoreSlugInvalid");
      }
      if (seenSlugs.has(store.slug)) {
        return fail(folder, `${sLocus}.slug`, "dataStoreSlugDuplicate");
      }
      seenSlugs.add(store.slug);
      if (
        typeof store.durability !== "string" ||
        !(PLUGIN_DATA_DURABILITIES as readonly string[]).includes(store.durability)
      ) {
        return fail(folder, `${sLocus}.durability`, "dataStoreDurabilityInvalid");
      }
      if (
        store.storageClass !== undefined &&
        (typeof store.storageClass !== "string" ||
          !(PLUGIN_DATA_STORAGE_CLASSES as readonly string[]).includes(store.storageClass))
      ) {
        return fail(folder, `${sLocus}.storageClass`, "dataStoreStorageClassInvalid");
      }
      if (
        store.retention !== undefined &&
        (typeof store.retention !== "string" ||
          !(PLUGIN_DATA_RETENTIONS as readonly string[]).includes(store.retention))
      ) {
        return fail(folder, `${sLocus}.retention`, "dataStoreRetentionInvalid");
      }
      if (
        store.schemaVersion !== undefined &&
        (typeof store.schemaVersion !== "number" ||
          !Number.isInteger(store.schemaVersion) ||
          store.schemaVersion < 1)
      ) {
        return fail(folder, `${sLocus}.schemaVersion`, "dataStoreSchemaVersionInvalid");
      }
      if (
        store.sharedAccess !== undefined &&
        (typeof store.sharedAccess !== "string" ||
          !(PLUGIN_DATA_SHARED_ACCESSES as readonly string[]).includes(store.sharedAccess))
      ) {
        return fail(folder, `${sLocus}.sharedAccess`, "dataStoreSharedAccessInvalid");
      }
      const tables = store.tables ?? [];
      if (
        !Array.isArray(tables) ||
        !(tables as unknown[]).every(
          (t) => typeof t === "string" && DATA_COLLECTION_NAME_PATTERN.test(t),
        )
      ) {
        return fail(folder, `${sLocus}.tables`, "dataStoreTablesInvalid");
      }
      const storeCollections = store.collections ?? [];
      if (!Array.isArray(storeCollections) || (storeCollections.length === 0 && tables.length === 0)) {
        return fail(folder, `${sLocus}.collections`, "dataStoreCollectionsInvalid");
      }
      const seenCols = new Set<string>();
      for (const [cIdx, col] of (storeCollections as unknown[]).entries()) {
        const cLocus = `${sLocus}.collections[${cIdx}]`;
        if (!isRecord(col)) return fail(folder, cLocus, "dataCollectionObject");
        const extraCol = firstExtraKey(col, DATA_COLLECTION_FIELDS);
        if (extraCol) return fail(folder, `${cLocus}.${extraCol}`, "extraField");
        if (typeof col.name !== "string" || !DATA_COLLECTION_NAME_PATTERN.test(col.name)) {
          return fail(folder, `${cLocus}.name`, "dataCollectionNameInvalid");
        }
        if (seenCols.has(col.name)) {
          return fail(folder, `${cLocus}.name`, "dataCollectionNameDuplicate");
        }
        seenCols.add(col.name);
        if (
          typeof col.base !== "string" ||
          !(PLUGIN_DATA_BASES as readonly string[]).includes(col.base)
        ) {
          return fail(folder, `${cLocus}.base`, "dataCollectionBaseInvalid");
        }
        if (col.extensible !== undefined && typeof col.extensible !== "boolean") {
          return fail(folder, `${cLocus}.extensible`, "dataCollectionExtensibleInvalid");
        }
        if (col.extensible === true && col.base === "LensKV") {
          return fail(folder, `${cLocus}.extensible`, "dataCollectionKvExtensible");
        }
        if (
          col.retention !== undefined &&
          (typeof col.retention !== "string" ||
            !(PLUGIN_DATA_RETENTIONS as readonly string[]).includes(col.retention))
        ) {
          return fail(folder, `${cLocus}.retention`, "dataStoreRetentionInvalid");
        }
        if (
          col.vectorDim !== undefined &&
          (typeof col.vectorDim !== "number" ||
            !Number.isInteger(col.vectorDim) ||
            col.vectorDim < 1 ||
            col.vectorDim > 4096)
        ) {
          return fail(folder, `${cLocus}.vectorDim`, "dataCollectionVectorDimInvalid");
        }
        if (col.indexes !== undefined) {
          if (!Array.isArray(col.indexes)) {
            return fail(folder, `${cLocus}.indexes`, "dataCollectionIndexesInvalid");
          }
          for (const idxSpec of col.indexes as unknown[]) {
            if (
              !Array.isArray(idxSpec) ||
              idxSpec.length === 0 ||
              !idxSpec.every((f) => typeof f === "string" && DATA_FIELD_NAME_PATTERN.test(f))
            ) {
              return fail(folder, `${cLocus}.indexes`, "dataCollectionIndexesInvalid");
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
            return fail(folder, `${cLocus}.writableBy`, "dataCollectionWritableByInvalid");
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
              `${cLocus}.immutableDeleteKinds`,
              "dataCollectionImmutableDeleteKindsInvalid",
            );
          }
        }
      }
      const exportsList = store.exports ?? [];
      if (!Array.isArray(exportsList)) {
        return fail(folder, `${sLocus}.exports`, "dataExportsArray");
      }
      const seenExports = new Set<string>();
      for (const [eIdx, exp] of (exportsList as unknown[]).entries()) {
        const eLocus = `${sLocus}.exports[${eIdx}]`;
        if (!isRecord(exp)) return fail(folder, eLocus, "dataExportObject");
        const extraExp = firstExtraKey(exp, DATA_EXPORT_FIELDS);
        if (extraExp) return fail(folder, `${eLocus}.${extraExp}`, "extraField");
        if (typeof exp.name !== "string" || !DATA_EXPORT_NAME_PATTERN.test(exp.name)) {
          return fail(folder, `${eLocus}.name`, "dataExportNameInvalid");
        }
        if (seenExports.has(exp.name)) {
          return fail(folder, `${eLocus}.name`, "dataExportNameDuplicate");
        }
        seenExports.add(exp.name);
        if (typeof exp.collection !== "string" || !seenCols.has(exp.collection)) {
          return fail(folder, `${eLocus}.collection`, "dataExportCollectionUnknown");
        }
        if (exp.mode !== undefined && exp.mode !== "read") {
          return fail(folder, `${eLocus}.mode`, "dataExportModeInvalid");
        }
        if (exp.allow !== undefined) {
          if (
            !Array.isArray(exp.allow) ||
            exp.allow.length === 0 ||
            !(exp.allow as unknown[]).every(
              (v) => typeof v === "string" && (v === "*" || PLUGIN_ID_PATTERN.test(v)),
            )
          ) {
            return fail(folder, `${eLocus}.allow`, "dataExportAllowInvalid");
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
      const fLocus = `lens-plugin.json#data.files[${fIdx}]`;
      if (!isRecord(fileDecl)) return fail(folder, fLocus, "dataFileObject");
      const extraFile = firstExtraKey(fileDecl, DATA_FILE_FIELDS);
      if (extraFile) return fail(folder, `${fLocus}.${extraFile}`, "extraField");
      if (typeof fileDecl.name !== "string" || !DATA_FILE_NAME_PATTERN.test(fileDecl.name)) {
        return fail(folder, `${fLocus}.name`, "dataFileNameInvalid");
      }
      if (seenFiles.has(fileDecl.name)) {
        return fail(folder, `${fLocus}.name`, "dataFileNameDuplicate");
      }
      seenFiles.add(fileDecl.name);
      if (
        typeof fileDecl.storageClass !== "string" ||
        !(PLUGIN_DATA_STORAGE_CLASSES as readonly string[]).includes(fileDecl.storageClass)
      ) {
        return fail(folder, `${fLocus}.storageClass`, "dataStoreStorageClassInvalid");
      }
      if (
        fileDecl.retention !== undefined &&
        (typeof fileDecl.retention !== "string" ||
          !(PLUGIN_DATA_RETENTIONS as readonly string[]).includes(fileDecl.retention))
      ) {
        return fail(folder, `${fLocus}.retention`, "dataStoreRetentionInvalid");
      }
    }

    const extensions = raw.data.extensions ?? [];
    if (!Array.isArray(extensions)) {
      return fail(folder, "lens-plugin.json#data.extensions", "dataExtensionsArray");
    }
    for (const [xIdx, ext] of (extensions as unknown[]).entries()) {
      const xLocus = `lens-plugin.json#data.extensions[${xIdx}]`;
      if (!isRecord(ext)) return fail(folder, xLocus, "dataExtensionObject");
      const extraExt = firstExtraKey(ext, DATA_EXTENSION_FIELDS);
      if (extraExt) return fail(folder, `${xLocus}.${extraExt}`, "extraField");
      if (typeof ext.targetPlugin !== "string" || !PLUGIN_ID_PATTERN.test(ext.targetPlugin)) {
        return fail(folder, `${xLocus}.targetPlugin`, "dataExtensionTargetPluginInvalid");
      }
      if (ext.targetPlugin !== id && !requiresList.includes(ext.targetPlugin)) {
        return fail(folder, `${xLocus}.targetPlugin`, "dataExtensionRequiresMissing");
      }
      if (
        typeof ext.targetCollection !== "string" ||
        !DATA_COLLECTION_NAME_PATTERN.test(ext.targetCollection)
      ) {
        return fail(folder, `${xLocus}.targetCollection`, "dataExtensionTargetCollectionInvalid");
      }
      if (
        ext.targetStore !== undefined &&
        (typeof ext.targetStore !== "string" || !DATA_STORE_SLUG_PATTERN.test(ext.targetStore))
      ) {
        return fail(folder, `${xLocus}.targetStore`, "dataExtensionTargetStoreInvalid");
      }
      if (ext.indexPaths !== undefined) {
        if (
          !Array.isArray(ext.indexPaths) ||
          !(ext.indexPaths as unknown[]).every(
            (p) => typeof p === "string" && DATA_FIELD_NAME_PATTERN.test(p),
          )
        ) {
          return fail(folder, `${xLocus}.indexPaths`, "dataExtensionIndexPathsInvalid");
        }
      }
    }
  }

  pluginNamespace(id);
  return promoted(raw);
}

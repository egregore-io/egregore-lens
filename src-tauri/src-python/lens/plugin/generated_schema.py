# Generated from src/plugin/schema/lens-plugin-manifest.schema.json.
# Do not edit by hand. Run: node scripts/generate-plugin-schema.mjs

from __future__ import annotations

import re
import json
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from lens.plugin.interop_schema import validate_interop, validate_schema

INTEROP_DEFINITIONS = json.loads("{\"interop\":{\"type\":\"object\",\"additionalProperties\":false,\"properties\":{\"exports\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"$ref\":\"#/$defs/interopExport\"}},\"dependencies\":{\"type\":\"array\",\"maxItems\":32,\"items\":{\"$ref\":\"#/$defs/interopDependency\"}}}},\"interopIdentifier\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":128,\"pattern\":\"^[a-z][a-z0-9._-]*$\"},\"interopTitle\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":200},\"interopDescription\":{\"type\":\"string\",\"minLength\":1,\"maxLength\":2048},\"interopExport\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"contractId\",\"majorVersion\",\"title\",\"operations\"],\"properties\":{\"contractId\":{\"$ref\":\"#/$defs/interopIdentifier\"},\"majorVersion\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":2147483647},\"title\":{\"$ref\":\"#/$defs/interopTitle\"},\"operations\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":64,\"items\":{\"$ref\":\"#/$defs/interopOperation\"}}}},\"interopOperation\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"id\",\"title\",\"description\",\"effect\",\"permission\",\"inputSchema\",\"outputSchema\",\"handler\"],\"properties\":{\"id\":{\"$ref\":\"#/$defs/interopIdentifier\"},\"title\":{\"$ref\":\"#/$defs/interopTitle\"},\"description\":{\"$ref\":\"#/$defs/interopDescription\"},\"effect\":{\"type\":\"string\",\"enum\":[\"read\",\"change\",\"open\",\"execute\"]},\"permission\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"title\",\"description\"],\"properties\":{\"title\":{\"$ref\":\"#/$defs/interopTitle\"},\"description\":{\"$ref\":\"#/$defs/interopDescription\"}}},\"inputSchema\":{\"$ref\":\"#/$defs/interopValueSchema\"},\"outputSchema\":{\"$ref\":\"#/$defs/interopValueSchema\"},\"handler\":{\"type\":\"string\",\"enum\":[\"frontend\",\"backend\"]}}},\"interopDependency\":{\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"contractId\",\"majorVersion\",\"feature\",\"reason\",\"required\",\"operations\"],\"oneOf\":[{\"required\":[\"pluginId\"],\"not\":{\"required\":[\"provider\"]}},{\"required\":[\"provider\"],\"not\":{\"required\":[\"pluginId\"]}}],\"properties\":{\"pluginId\":{\"$ref\":\"#/$defs/pluginId\"},\"provider\":{\"type\":\"string\",\"enum\":[\"select\"]},\"contractId\":{\"$ref\":\"#/$defs/interopIdentifier\"},\"majorVersion\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":2147483647},\"feature\":{\"$ref\":\"#/$defs/interopTitle\"},\"reason\":{\"$ref\":\"#/$defs/interopDescription\"},\"required\":{\"type\":\"boolean\"},\"operations\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":64,\"uniqueItems\":true,\"items\":{\"$ref\":\"#/$defs/interopIdentifier\"}}}},\"interopValueSchema\":{\"description\":\"Bounded schema subset: see README.md; the gate additionally enforces type-specific keys, finite numbers, depth, nodes, bytes, and duplicate identifiers.\",\"type\":\"object\",\"additionalProperties\":false,\"required\":[\"type\"],\"properties\":{\"type\":{\"enum\":[\"object\",\"array\",\"string\",\"integer\",\"number\",\"boolean\",\"null\"]},\"properties\":{\"type\":\"object\",\"maxProperties\":64,\"additionalProperties\":{\"$ref\":\"#/$defs/interopValueSchema\"}},\"required\":{\"type\":\"array\",\"maxItems\":64,\"uniqueItems\":true,\"items\":{\"type\":\"string\"}},\"additionalProperties\":{\"type\":\"boolean\"},\"items\":{\"$ref\":\"#/$defs/interopValueSchema\"},\"minItems\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000000},\"maxItems\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000000},\"minLength\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000000},\"maxLength\":{\"type\":\"integer\",\"minimum\":0,\"maximum\":1000000},\"minimum\":{\"type\":\"number\"},\"maximum\":{\"type\":\"number\"},\"enum\":{\"type\":\"array\",\"minItems\":1,\"maxItems\":64,\"uniqueItems\":true,\"items\":{\"type\":[\"string\",\"number\",\"boolean\",\"null\"]}}}},\"pluginId\":{\"type\":\"string\",\"pattern\":\"^[a-z][a-z0-9-]*(\\\\.[a-z][a-z0-9-]*)+$\"}}")

PLUGIN_ID_PATTERN_SOURCE = "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$"
PLUGIN_LOGO_PATTERN_SOURCE = "^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\\.svg(?![\\s\\S])"
PLUGIN_LOGO_PATTERN = re.compile(PLUGIN_LOGO_PATTERN_SOURCE)
PLUGIN_LOGO_MAX_LENGTH = 256
PLUGIN_OPEN_CAP_PATTERN_SOURCE = "^plugin:[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+:open$"
PLUGIN_ID_PATTERN = re.compile(PLUGIN_ID_PATTERN_SOURCE)
PLUGIN_OPEN_CAP_PATTERN = re.compile(PLUGIN_OPEN_CAP_PATTERN_SOURCE)
# Same token rule as Projects runtime link storage (kind, role, owner).
RUNTIME_LINK_KIND_PATTERN_SOURCE = "^[a-z0-9][a-z0-9._-]{0,63}$"
RUNTIME_LINK_KIND_PATTERN = re.compile(RUNTIME_LINK_KIND_PATTERN_SOURCE)

KNOWN_CAPABILITIES: frozenset[str] = frozenset(("storage", "storage:data", "plugins:discover", "plugins:invoke", "events:session", "events:nav", "events:turn", "events:fleet", "events:terminal", "events:pact", "events:session-stream", "events:hook-requests", "events:runtime-snapshot", "bus:transport", "agent:tools", "agent:scaffolds", "mcp:tools", "network:localhost", "network:internet", "sidecar", "kernel:chat-plane", "kernel:editor-plane", "kernel:sessions:read", "kernel:terminal"))
PLUGIN_SLOTS = ("main", "left", "right", "bottom")
PLUGIN_CHROMES = ("main", "inspector", "rail")
SURFACE_HEADER_INSETS = ("offset", "under")
SURFACE_PRESENTATIONS = ("chat", "view", "inspector")
SURFACE_HEADERS = ("descriptor",)
RAIL_BEHAVIORS = ("available", "follow", "dedicated")
SURFACE_SEATS = ("ticket-tab", "ticket-mark", "ticket-card", "commit-window")
REGION_CLAIMS = ("shared", "exclusive")
SIDECAR_RESTART_POLICIES = ("backoff", "never")

TOP_LEVEL_FIELDS = frozenset(("id", "name", "version", "description", "logo", "kernel", "interop", "contributes", "capabilities", "frontend", "backend", "sidecars", "activation", "dataSpaces", "requires", "data", "uses", "lanes", "laneUses"))
CONTRIBUTES_FIELDS = frozenset(("surfaces", "rail", "commands", "projectIntegrations", "agentTools", "settings", "panePicker", "referenceKinds", "fileEditors", "peeks"))
SURFACE_FIELDS = frozenset(("id", "label", "slot", "chrome", "headerInset", "headerRightControls", "header", "presentation", "restorableParams", "listed", "seat", "showsNotes", "railBehavior", "regionClaim", "companionOf", "cardinality", "wholeScreen", "initialState"))
RAIL_FIELDS = frozenset(("id", "placement", "label", "defaultCollapsed"))
COMMAND_FIELDS = frozenset(("id", "title"))
PROJECT_INTEGRATION_FIELDS = frozenset(("id", "contract", "version", "title", "goToLabel", "runtimeLinks", "projectManagerKind", "fleet", "pageComponents", "projectTab"))
PROJECT_INTEGRATION_RUNTIME_LINKS_FIELDS = frozenset(("write",))
PROJECT_INTEGRATION_FLEET_FIELDS = frozenset(("kinds", "label"))
PROJECT_INTEGRATION_FLEET_LABEL_MAX_LENGTH = 64
PAGE_COMPONENT_FIELDS = frozenset(("id", "version", "source"))
PAGE_COMPONENT_ID_PATTERN = re.compile("^[a-z][a-z0-9-]{0,63}$")
PROJECT_INTEGRATION_PROJECT_TAB_FIELDS = frozenset(("label",))
PROJECT_INTEGRATION_PROJECT_TAB_LABEL_MAX_LENGTH = 32
# Unicode category Cc, as the Projects locator rule.
FLEET_LABEL_CONTROL = re.compile(r"[\u0000-\u001f\u007f-\u009f]")
AGENT_TOOL_FIELDS = frozenset(("id", "title", "description", "command", "effect", "resourceScope", "timeoutMs", "inputSchema", "outputSchema"))
AGENT_TOOL_EFFECTS = ("read", "write", "destructive")
AGENT_TOOL_ID_PATTERN = re.compile("^[a-z][a-z0-9_]{0,63}$")
AGENT_TOOL_TITLE_MAX_LENGTH = 120
AGENT_TOOL_DESCRIPTION_MAX_LENGTH = 2048
AGENT_TOOL_COMMAND_PATTERN = re.compile("^[a-z][a-z0-9_]*\\.[a-z][a-z0-9_]*$")
AGENT_TOOL_COMMAND_MAX_LENGTH = 128
AGENT_TOOL_SCOPE_PATTERN = re.compile("^mcp:[a-z][a-z0-9_]*/(?:[a-z0-9_-]+|\\{[a-z][a-zA-Z0-9_]*\\})(?:/(?:[a-z0-9_-]+|\\{[a-z][a-zA-Z0-9_]*\\}))*$")
AGENT_TOOL_SCOPE_MAX_LENGTH = 256
AGENT_TOOL_TIMEOUT_MIN = 100
AGENT_TOOL_TIMEOUT_MAX = 60000
AGENT_TOOL_TIMEOUT_DEFAULT = 15000
AGENT_TOOLS_MAX_ITEMS = 64
PANE_PICKER_FIELDS = frozenset(("id", "title", "description", "icon", "category", "order", "atFirst", "hue", "drawing", "live", "capabilities", "surfaceId", "defaultRegion", "defaultPlacement", "params", "requiresContext", "paneContext"))
PANE_PICKER_HUES = frozenset(("blue", "violet", "amber", "indigo", "green", "orange", "rose"))
PANE_PICKER_DRAWINGS = frozenset(("waves", "hexagons", "sheets", "globe", "steps", "ribbons", "layers", "rings", "rays", "dial", "strands", "frames"))
REFERENCE_KIND_FIELDS = frozenset(("id", "title", "grammar", "prefix", "surface"))
REFERENCE_KIND_GRAMMARS = frozenset(("at-name", "hash-name", "prefixed-hex"))
REFERENCE_KIND_ID_PATTERN = re.compile("^[a-z][a-z0-9-]{0,31}$")
REFERENCE_KIND_PREFIX_PATTERN = re.compile("^[a-z]{1,8}_$")
FILE_EDITOR_FIELDS = frozenset(("id", "title", "extensions", "binaryCapable", "maxEditBytes", "surface", "wholeScreen"))
FILE_EDITOR_EXTENSION_PATTERN = re.compile("^\\.[a-z0-9][a-z0-9._-]{0,31}$")
FILE_EDITOR_MAX_EDIT_BYTES_MAX = 1073741824
PEEK_FIELDS = frozenset(("id", "version", "mode", "referenceKind"))
PEEK_ID_PATTERN = re.compile("^[a-z][a-z0-9-]{0,31}$")
PEEK_VERSION = 1
PEEK_MODES = frozenset(("description", "custom"))
SETTING_FIELDS = frozenset(("id", "title", "description", "category", "surfaceId", "keywords", "sections", "rows", "sectionTabs", "rail", "dataBoundary"))
SETTING_RAIL_FIELDS = frozenset(("label", "icon", "group", "order"))
BACKEND_PYTHON_FIELDS = frozenset(("kind", "module"))
BACKEND_PROCESS_FIELDS = frozenset(("kind", "command"))
SIDECAR_FIELDS = frozenset(("id", "command", "health", "restart", "env"))
HEALTH_FIELDS = frozenset(("kind", "url"))
FRONTEND_FIELDS = frozenset(("entry",))
PROVIDED_LIBRARIES = frozenset(("pact", "threads"))
DATA_FIELDS = frozenset(("stores", "extensions", "files"))
DATA_STORE_FIELDS = frozenset(("slug", "durability", "storageClass", "retention", "schemaVersion", "sharedAccess", "collections", "tables", "exports"))
DATA_COLLECTION_FIELDS = frozenset(("name", "base", "extensible", "retention", "vectorDim", "indexes", "writableBy", "immutableDeleteKinds"))
DATA_EXPORT_FIELDS = frozenset(("name", "collection", "mode", "allow"))
DATA_EXTENSION_FIELDS = frozenset(("targetPlugin", "targetCollection", "targetStore", "indexPaths"))
DATA_FILE_FIELDS = frozenset(("name", "storageClass", "retention", "description"))
DATA_STORE_SLUG_PATTERN = re.compile("^[a-z][a-z0-9-]{0,63}$")
DATA_COLLECTION_NAME_PATTERN = re.compile("^[a-z][a-z0-9_]{0,63}$")
DATA_FIELD_NAME_PATTERN = re.compile("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")
DATA_EXPORT_NAME_PATTERN = re.compile("^[a-z][a-z0-9_.-]{0,63}$")
DATA_FILE_NAME_PATTERN = re.compile("^[a-z][a-z0-9._-]{0,63}$")
DATA_DURABILITIES = frozenset(("product", "rebuildable"))
DATA_STORAGE_CLASSES = frozenset(("durable", "transport", "stream", "cache"))
DATA_RETENTIONS = frozenset(("keep", "14d", "24h", "on_delivery"))
DATA_SHARED_ACCESSES = frozenset(("none", "read", "read_write"))
DATA_BASES = frozenset(("LensRecord", "LensLink", "LensEvent", "LensKV"))

GATE_FIXES = {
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
}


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
    slot: Literal["main", "left", "right", "bottom"] = "main"
    chrome: Literal["main", "inspector", "rail"] = "main"
    header_inset: Literal["offset", "under"] | None = Field(
        default=None, alias="headerInset"
    )
    header_right_controls: bool | None = Field(
        default=None, alias="headerRightControls"
    )
    header: Literal["descriptor"] | None = None
    presentation: Literal["chat", "view", "inspector"] | None = None
    rail_behavior: Literal["available", "follow", "dedicated"] | None = Field(
        default=None, alias="railBehavior"
    )
    region_claim: Literal["shared", "exclusive"] | None = Field(
        default=None, alias="regionClaim"
    )
    companion_of: str | None = Field(default=None, alias="companionOf")
    listed: bool = True
    seat: Literal["ticket-tab", "ticket-mark", "ticket-card", "commit-window"] | None = None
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
    id: str = Field(pattern="^[a-z][a-z0-9-]{0,63}$")
    version: Literal[1]
    source: Literal["fleet"]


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
    title: str = Field(min_length=1, max_length=120)
    description: str = Field(min_length=1, max_length=2048)
    command: str = Field(min_length=3, max_length=128)
    effect: Literal["read", "write", "destructive"]
    resource_scope: str = Field(min_length=5, max_length=256, alias="resourceScope")
    timeout_ms: int = Field(
        default=15000,
        ge=100,
        le=60000,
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
    hue: Literal["blue", "violet", "amber", "indigo", "green", "orange", "rose"] | None = None
    drawing: Literal["waves", "hexagons", "sheets", "globe", "steps", "ribbons", "layers", "rings", "rays", "dial", "strands", "frames"] | None = None
    live: bool = False
    capabilities: list[str] = Field(default_factory=list)
    surface_id: str = Field(alias="surfaceId")
    default_region: Literal["main", "right", "floating"] | None = Field(
        default=None, alias="defaultRegion"
    )
    default_placement: Literal["tab", "split"] | None = Field(
        default=None, alias="defaultPlacement"
    )
    params: dict | None = None
    requires_context: dict | None = Field(default=None, alias="requiresContext")
    pane_context: dict | None = Field(default=None, alias="paneContext")


class ReferenceKindContribution(_Model):
    id: str
    title: str
    grammar: Literal["at-name", "hash-name", "prefixed-hex"]
    prefix: str | None = None
    surface: str


class FileEditorContribution(_Model):
    id: str = Field(min_length=1)
    title: str = Field(min_length=1)
    extensions: list[str] = Field(min_length=1)
    binary_capable: bool = Field(alias="binaryCapable")
    max_edit_bytes: int | None = Field(default=None, ge=1, le=1073741824, alias="maxEditBytes")
    surface: str | None = None


class PeekContribution(_Model):
    id: str = Field(min_length=1)
    version: Literal[1]
    mode: Literal["description", "custom"]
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
    restart: Literal["backoff", "never"]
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
                        or entry["version"] != 1
                        or entry.get("source") != "fleet"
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
                fields = frozenset(("id", "section", "label", "keywords")) if is_row else frozenset(("key", "title", "keywords"))
                seen_keys = row_ids if is_row else section_keys
                for entry in entries:
                    part = _record(entry)
                    if part is None or _extra_key(part, fields):
                        return _gate(folder, locus, "settingSectionsInvalid")
                    key = _string(part.get("id" if is_row else "key"))
                    title = _string(part.get("label" if is_row else "title"))
                    if (not key or re.search(r"[/?#\s]", key) or key in seen_keys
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

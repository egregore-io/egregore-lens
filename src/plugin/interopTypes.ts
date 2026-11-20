/** Public plugin interop wire types. Leases and management are host-private. */
export type InteropJson = null | boolean | number | string | InteropJson[] | { [key: string]: InteropJson };

/** Strict schema subset, validated at manifest promotion (schema/README.md). */
export interface InteropValueSchema {
  type: "object" | "array" | "string" | "integer" | "number" | "boolean" | "null";
  properties?: Record<string, InteropValueSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: InteropValueSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: Array<null | boolean | number | string>;
}

export interface PluginInteropOperation {
  id: string;
  title: string;
  description: string;
  effect: "read" | "change" | "open" | "execute";
  permission: { title: string; description: string };
  inputSchema: InteropValueSchema;
  outputSchema: InteropValueSchema;
  handler: "frontend" | "backend";
}

export interface PluginInteropExport {
  contractId: string;
  majorVersion: number;
  title: string;
  operations: PluginInteropOperation[];
}

export type PluginInteropDependency = {
  contractId: string;
  majorVersion: number;
  feature: string;
  reason: string;
  required: boolean;
  operations: string[];
} & ({ pluginId: string; provider?: never } | { provider: "select"; pluginId?: never });

export interface PluginInteropDeclaration {
  exports?: PluginInteropExport[];
  dependencies?: PluginInteropDependency[];
}

export interface PluginInteropRequest {
  pluginId: string;
  contract: string;
  version: number;
  operation: string;
  args: InteropJson;
}

export interface PluginInteropCatalogEntry {
  pluginId: string;
  name: string;
  version: string;
  installationId: string;
  status: "active" | "inactive" | "failed" | "disabled" | "replaced" | "retired";
  exports: PluginInteropExport[];
  dependencies: PluginInteropDependency[];
}

export interface PluginInteropAPI {
  /** Explicit user action: navigate to this caller's access review, never grant or invoke. */
  reviewAccess(target: { pluginId: string }): Promise<void>;
  list(options?: { cursor?: string }): Promise<PluginInteropCatalogPage>;
  invoke(request: PluginInteropRequest, options?: { signal?: AbortSignal }): Promise<InteropJson>;
  bind(contract: string, version: number, operation: string, handler: PluginInteropHandler): Promise<void>;
}

export type PluginInteropHandler = (
  args: InteropJson,
  context: { readonly signal: AbortSignal; readonly callerPluginId: string; readonly deadlineMs: number },
) => InteropJson | Promise<InteropJson>;

export type PluginInteropHandlers = Readonly<Record<string, PluginInteropHandler>>;

export interface PluginInteropCatalogPage {
  items: PluginInteropCatalogEntry[];
  nextCursor: string | null;
}

/** Kernel transport only: never expose these leases through plugin ctx. */
export interface PrivateInteropBootstrap {
  managementLease: string;
  plugins: Record<string, { callerLease: string; ownerLease: string }>;
}

export interface PrivateInteropBeginResult {
  invocationId: string;
  handler: "frontend" | "backend";
}

/** Nonblocking interop_result polling; honor retryAfterMs between pending polls. */
export type PrivateInteropResult =
  | { state: "pending"; retryAfterMs: number }
  | { state: "completed"; value: InteropJson };

export interface PrivateInteropDispatch extends PluginInteropRequest {
  callerPluginId: string;
  deadlineMs: number;
}

export interface PrivateInteropCompletion {
  ownerLease: string;
  invocationId: string;
  value?: InteropJson;
  failed?: boolean;
}

/** Human management surfaces only, not part of PluginInteropAPI. */
export type InteropDecision = "allow" | "deny" | "revoke";
export type InteropDecisionState = InteropDecision | "pending";

export interface InteropPairDecision {
  pluginId: string;
  contract: string;
  version: number;
  operation: string;
  decision: InteropDecisionState;
}

export interface InteropPairDecisionPage {
  items: InteropPairDecision[];
  nextCursor: string | null;
}

export interface InteropManagementCatalogEntry extends PluginInteropCatalogEntry {
  discoveryDecision: InteropDecisionState;
}

export interface InteropManagementCatalogPage {
  items: InteropManagementCatalogEntry[];
  nextCursor: string | null;
}

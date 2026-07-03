/**
 * Capabilities v1 — closed set. Source of truth: the frozen contract at
 * `internal/design/plugin-contracts-v1.md` §5. Changing this set is a versioned
 * kernel-major change, not an edit.
 *
 * The set is CLOSED: unknown strings are registration errors at the gate, never
 * warnings. The gate (P1-6) imports `PLUGIN_CAPABILITIES` to validate; do not
 * duplicate this list anywhere else.
 *
 * `plugin:<id>:open` is the only templated capability — modelled with a
 * template-literal type so the closed set stays exact while still admitting
 * cross-plugin open grants declared against a target id.
 */

/** The fixed capability strings (everything except the templated open grant). */
export type FixedCapability =
  | "storage"
  | "events:session"
  | "events:nav"
  | "events:turn"
  | "events:fleet"
  | "bus:transport"
  | "agent:tools"
  | "agent:scaffolds"
  | "network:localhost"
  | "network:internet"
  | "sidecar"
  | "kernel:chat-plane"
  | "kernel:sessions:read";

/**
 * A plugin capability. Either a fixed string from the v1 closed set, or a
 * `plugin:<id>:open` grant that lets this plugin open another plugin's listed
 * surfaces through canonical nav.
 */
export type Capability = FixedCapability | `plugin:${string}:open`;

/**
 * Runtime-readable frozen list of the FIXED capabilities. The templated
 * `plugin:*:open` grant is matched separately at the gate (prefix match on the
 * declared target id). Kept in one place so the gate and any dev-tooling agree.
 */
export const PLUGIN_CAPABILITIES = [
  "storage",
  "events:session",
  "events:nav",
  "events:turn",
  "events:fleet",
  "bus:transport",
  "agent:tools",
  "agent:scaffolds",
  "network:localhost",
  "network:internet",
  "sidecar",
  "kernel:chat-plane",
  "kernel:sessions:read",
] as const satisfies readonly FixedCapability[];

/** True iff `value` is one of the fixed v1 capabilities. */
export function isFixedCapability(value: string): value is FixedCapability {
  return (PLUGIN_CAPABILITIES as readonly string[]).includes(value);
}

/** True iff `value` is a well-formed `plugin:<id>:open` grant. */
export function isPluginOpenCapability(value: string): boolean {
  return /^plugin:[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+:open$/.test(value);
}

/** True iff `value` is any valid v1 capability (fixed or templated open). */
export function isCapability(value: string): value is Capability {
  return isFixedCapability(value) || isPluginOpenCapability(value);
}

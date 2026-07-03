/**
 * The plugin manifest — `lens-plugin.json`. Source of truth: the frozen
 * contract at `internal/design/plugin-contracts-v1.md` §1 (+ field rules).
 *
 * Two manifest shapes live here:
 *  - `RawPluginManifest`  — the loose JSON shape a `lens-plugin.json` parses as
 *    BEFORE the gate runs. This is what the loader (P1-2) reads and the gate
 *    (P1-6) validates. `headerInset` is optional everywhere because JSON can
 *    omit it; the gate is what decides that is illegal for `slot:"main"`.
 *  - `PluginManifest`     — the validated, narrowed shape exposed on
 *    `ctx.manifest`. Here a `slot:"main"` surface WITHOUT `headerInset` is a
 *    *type error* — the violation is impossible to EXPRESS in plugin code,
 *    before the gate ever runs (Owner's guessable / impossible-to-express bar).
 *
 * The gate promotes `RawPluginManifest` → `PluginManifest`; `ctx.manifest` is
 * `Readonly<PluginManifest>`. Resolve-from-source (invariant #4) means frames
 * and hosts read contract values off THIS object, never threaded open-input.
 */
import type { Capability } from "./capabilities";

// --- plugin id ------------------------------------------------------------

/**
 * Plugin id = command namespace + storage scope + event-stream prefix.
 * Last dotted segment is the wire namespace (`lens.nexus` → `nexus.*`).
 * The gate enforces uniqueness of that last segment across installed plugins.
 */
export const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** A plugin id string (e.g. `lens.nexus`). Branded for documentation only. */
export type PluginId = string;

/** Derive the wire namespace (last dotted segment) from a plugin id. */
export function pluginNamespace(id: PluginId): string {
  const seg = id.split(".").pop();
  if (!seg) throw new Error(`plugin id ${id!} has no namespace segment`);
  return seg;
}

// --- chrome + slots -------------------------------------------------------

/** Region a surface lands in. `main` reserves header height (needs headerInset). */
export type PluginSlot = "main" | "left" | "right" | "bottom";

/** Chrome kind the shell renders around the surface. Contract §1. */
export type PluginChrome = "main" | "inspector" | "rail";

/** Header-inset declaration — main-region surfaces MUST declare one. */
export type SurfaceHeaderInset = "offset" | "under";

/** Claim shape against the region's tab stack. */
export type RegionClaim = "shared" | "exclusive";

// --- activation events ----------------------------------------------------

/** Activation triggers (contract §1 `activation`). Lazy by default. */
export type ActivationEvent =
  | `onSurface:${string}`
  | `onRail:${string}`
  | "onBoot:sidecars"
  | "onBoot:backend";

// --- contributions --------------------------------------------------------

/** Rail entry. Contract §1 `contributes.rail`. */
export interface PluginRailContribution {
  id: string;
  placement: "section";
  label: string;
}

/**
 * Palette command. Contract §1 `contributes.commands` + §2 `ctx.commands.bind`.
 *
 * RESOLVED (tracker §Fresh-eyes #2): manifest `commands` = PALETTE entries
 * `{ id, title }` bound via `ctx.commands.bind` to a `CommandRun`. Backend wire
 * names are a SEPARATE concept — DERIVED from `host.command(fn)` (namespace =
 * plugin id last segment), never manifest-declared.
 */
export interface PluginCommandContribution {
  id: string;
  title?: string;
}

/** Agent-tool contribution (agent plane, P4). Reserved shape. */
export interface PluginAgentToolContribution {
  id: string;
}

/** Settings row contribution. Reserved shape. */
export interface PluginSettingContribution {
  id: string;
}

/** Fields shared by every surface contribution, regardless of slot. */
interface PluginSurfaceContributionBase {
  id: string;
  label: string;
  chrome: PluginChrome;
  /** Params that are durable identity for this surface's nav-history entry. */
  restorableParams?: readonly string[];
  /** Companion surfaces stay out of user-facing launchers (`listed: false`). */
  listed?: boolean;
  /** Exclusive claims own their whole region instead of joining its tab stack. */
  regionClaim?: RegionClaim;
  /** Sibling surface id (same plugin) this surface belongs to. */
  companionOf?: string;
}

/**
 * A MAIN-slot surface. `headerInset` is REQUIRED — the gate enforces this at
 * registration (invariant resolve-from-source), and the type makes it
 * impossible to express a main contribution without it.
 */
export interface MainPluginSurfaceContribution
  extends PluginSurfaceContributionBase {
  slot: "main";
  headerInset: SurfaceHeaderInset;
}

/** A non-main surface. `headerInset` is forbidden here (`never`). */
export interface OtherPluginSurfaceContribution
  extends PluginSurfaceContributionBase {
  slot: "left" | "right" | "bottom";
  headerInset?: never;
}

/**
 * A surface contribution. The `slot` discriminant makes "main without
 * headerInset" a TYPE error — the strongest form of invariant #4/#5.
 *
 * RESOLVED (tracker §Fresh-eyes #4): manifest surface ids stay BARE here; the
 * registry auto-prefixes `<plugin>:<surface>` in palette/URL/restorableParams
 * (mirroring wire-namespace derivation), so collisions are un-expressible by
 * construction. That prefixing is a P1-7/P1-6 concern, not this manifest type.
 */
export type PluginSurfaceContribution =
  | MainPluginSurfaceContribution
  | OtherPluginSurfaceContribution;

/** Everything a plugin can statically contribute (rendered before code loads). */
export interface PluginContributes {
  surfaces?: readonly PluginSurfaceContribution[];
  rail?: readonly PluginRailContribution[];
  commands?: readonly PluginCommandContribution[];
  agentTools?: readonly PluginAgentToolContribution[];
  settings?: readonly PluginSettingContribution[];
}

// --- sidecar + backend declarations --------------------------------------

/** Sidecar restart policy. Contract §4. */
export type SidecarRestartPolicy = "backoff" | "never";

/** Sidecar health probe. Contract §1 reserves `kind: "http"`. */
export interface SidecarHealthCheck {
  kind: "http";
  url: string;
}

/**
 * Sidecar declaration — declaration only, never code. The kernel supervisor
 * (P1-4) owns lifecycle; failures surface loudly on the plugin's surfaces.
 */
export interface PluginSidecarDeclaration {
  id: string;
  command: readonly string[];
  health: SidecarHealthCheck;
  restart: SidecarRestartPolicy;
  env?: Record<string, string>;
}

/**
 * Backend declaration. `kind: "python"` is an in-process module (bundled,
 * trusted); `kind: "process"` is an external process over stdio (any language)
 * — same bridge protocol, reserved now per contract §3 so manifests don't
 * change when process backends land.
 */
export type PluginBackendDeclaration =
  | { kind: "python"; module: string }
  | { kind: "process"; command: readonly string[] };

// --- the manifest shapes --------------------------------------------------

/** Loose JSON shape a `lens-plugin.json` parses as, BEFORE the gate runs. */
export interface RawPluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  kernel?: string;
  contributes?: {
    surfaces?: Array<
      Omit<PluginSurfaceContributionBase, "id"> & {
        id: string;
        slot: PluginSlot;
        headerInset?: SurfaceHeaderInset;
      }
    >;
    rail?: PluginRailContribution[];
    commands?: PluginCommandContribution[];
    agentTools?: PluginAgentToolContribution[];
    settings?: PluginSettingContribution[];
  };
  capabilities?: string[];
  frontend?: { entry: string };
  backend?: PluginBackendDeclaration;
  sidecars?: PluginSidecarDeclaration[];
  activation?: string[];
}

/**
 * The validated manifest — the authoritative shape exposed on `ctx.manifest`.
 * A main surface without `headerInset` is not expressible here (see
 * `PluginSurfaceContribution`); the gate produces this from a RawManifest.
 */
export interface PluginManifest {
  readonly id: PluginId;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly kernel?: string;
  readonly contributes: Readonly<PluginContributes>;
  readonly capabilities: readonly Capability[];
  readonly frontend?: { entry: string };
  readonly backend?: PluginBackendDeclaration;
  readonly sidecars?: readonly PluginSidecarDeclaration[];
  readonly activation?: readonly ActivationEvent[];
}

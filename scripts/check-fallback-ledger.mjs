import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Fallback ledger gate for the Window Composition Contracts migration.
//
// Each marker below is migration-compatibility scaffolding that must be deleted
// before the migration is "done". `baseline` is the allowlist: the current,
// known count of compat lines for that marker. The gate is a strict ratchet:
//
//   current > baseline  -> FAIL: new fallback introduced. Remove it, or (only if
//     genuinely unavoidable) raise the baseline here AND in the ledger doc with a
//     written justification.
//   current < baseline  -> FAIL: compat was removed (good). Lower the baseline to
//     the new count here AND in the ledger doc so the count stays exact.
//   current === baseline -> pass.
//
// The migration is complete only when every baseline reaches 0. The human-
// readable catalog (owner phase, forcing function, deletion criteria) lives at
// internal/plans/lens-window-composition-contracts/06-fallback-ledger.md.
//
// This intentionally does NOT gate legitimate, permanent behavior:
//   - runtime fallbacks unrelated to this migration (appearance, profiles, token
//     accounting, streaming buffers),
//   - the contractual main-region chat default tenant,
//   - the corrupt-snapshot deactivation fallback,
//   - `Exclude<RegionId, "left">` — the structural fact that the left region is a
//     rail, not a tiled/splittable region.

const ROOT = process.cwd();
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const MARKERS = [
  {
    id: "surface-binding",
    label: "surfaceBinding compatibility field",
    owner: "Phase 9",
    scopes: ["src"],
    pattern: /surfaceBinding/,
    baseline: 0,
  },
  {
    id: "scaffold-binding",
    label: "PaneContribution.scaffoldBinding compatibility field",
    owner: "Phase 9",
    scopes: ["src"],
    pattern: /scaffoldBinding/,
    baseline: 0,
  },
  {
    id: "extension-store-coupling",
    label: "extension render code importing non-extension stores",
    owner: "Phase 7 / Phase 9",
    scopes: ["src/ui/extensions"],
    pattern: /@\/stores\/(?!extensions\/)/,
    // Baseline 0 = no remaining extension render imports of non-extension
    // stores. The historic entries now live only in git history; any new one
    // fails the ratchet and must route through src/ui/extensions/host.ts.
    // host.ts is exempt BY NAME (closed set, exact path): it is the boundary
    // module, not render code — its function is importing core seams to
    // re-export them as the extension-facing API (the L2 navigation door
    // lives there). Render files are still forced through it by
    // check-ui-architecture; any new host re-export is a visible host.ts
    // diff. Same reasoning as the by-name backendInvoke door allowlist in
    // check-runtime-boundary.mjs.
    exemptFiles: new Set(["src/ui/extensions/host.ts"]),
    baseline: 0,
  },
  {
    id: "extension-store-reexport-shims",
    label: "extension-store hook re-export shims for render surfaces",
    owner: "Phase 7 / Phase 9",
    scopes: ["src/stores/extensions"],
    pattern:
      /useExtensionSessionStore|useScaffoldPort|useExplorerSurfaceState|LAYOUT_SURFACE_CLOSED_EVENT|export\s+\{[^}]*\}\s+from\s+["']@\/stores\/(?:session|ai\/scaffolds|workbench)/,
    baseline: 0,
  },
  {
    id: "left-rail-compat-route",
    label: "left-slot (RAIL_SLOT) special routing in useOpenExtensionSurface",
    owner: "Phase 9",
    scopes: ["src/stores/extensions"],
    pattern: /RAIL_SLOT/,
    baseline: 0,
  },
  {
    id: "coding-raw-event-bus",
    label: "Coding sibling-surface raw browser events (replace with composition bus)",
    owner: "Phase 8 / Phase 9",
    scopes: ["src/ui/extensions/projects-dashboard"],
    pattern: /window\.dispatchEvent/,
    // T-1728: Cross-surface usage strip preference updates live in the owning
    // Usage port (`src/ports/usage/UsagePort.ts` -> `usageStripPreferenceStore.ts`
    // in-process listener set + cross-window `storage` events). Intentional
    // local window invalidation for Projects Home Refresh lives at the owning
    // extension-runtime host seam (`requestProjectsHomeRefresh` in
    // `src/stores/extensions/extensionRuntime.ts`, re-exported via `host.ts`).
    baseline: 0,
  },
];

const failures = [];
const report = [];

for (const marker of MARKERS) {
  let current = 0;
  const contributingFiles = [];
  for (const scope of marker.scopes) {
    for (const file of walk(join(ROOT, scope))) {
      const rel = normalize(relative(ROOT, file));
      if (isTest(rel)) continue;
      if (marker.exemptFiles?.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      let fileHits = 0;
      for (const line of source.split("\n")) {
        if (marker.pattern.test(line)) fileHits += 1;
      }
      if (fileHits > 0) {
        current += fileHits;
        contributingFiles.push(`${rel} (${fileHits})`);
      }
    }
  }
  report.push({ marker, current });

  if (current > marker.baseline) {
    failures.push(
      `${marker.id}: ${current} > baseline ${marker.baseline} (${marker.owner}). ` +
        `New "${marker.label}" was introduced. Remove it, or raise the baseline in ` +
        `scripts/check-fallback-ledger.mjs and 06-fallback-ledger.md with justification.\n` +
        contributingFiles.map((entry) => `    ${entry}`).join("\n"),
    );
  } else if (current < marker.baseline) {
    failures.push(
      `${marker.id}: ${current} < baseline ${marker.baseline} (${marker.owner}). ` +
        `Compatibility was removed — good. Lower the baseline to ${current} in ` +
        `scripts/check-fallback-ledger.mjs and 06-fallback-ledger.md so the ledger stays exact.`,
    );
  }
}

if (failures.length > 0) {
  console.error("Fallback ledger check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

const total = report.reduce((sum, entry) => sum + entry.current, 0);
console.log(
  `Fallback ledger check passed (${total} migration-compat lines remaining; target 0).`,
);
for (const { marker, current } of report) {
  console.log(`  ${current === 0 ? "✓" : "·"} ${marker.id}: ${current} (${marker.owner})`);
}

function isTest(file) {
  return /\.test\.[cm]?[tj]sx?$/.test(file) || file.includes("/__tests__/");
}

function* walk(path) {
  let entries;
  try {
    entries = readdirSync(path);
  } catch {
    return; // scope directory may not exist yet; skip it
  }
  for (const entry of entries) {
    const fullPath = join(path, entry);
    if (statSync(fullPath).isDirectory()) {
      yield* walk(fullPath);
      continue;
    }
    if (SOURCE_EXTENSIONS.has(extensionOf(entry))) yield fullPath;
  }
}

function extensionOf(file) {
  const index = file.lastIndexOf(".");
  return index >= 0 ? file.slice(index) : "";
}

function normalize(path) {
  return path.split("\\").join("/");
}

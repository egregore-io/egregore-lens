#!/usr/bin/env node
/**
 * Ratchet gate: keeps raw internal IDs out of Lens UI.
 *
 * Scans production .ts/.tsx files across src/ and plugins/*\/ui/ for:
 *   1. Display-name / label / title fallbacks to internal IDs (`name ?? agentId`)
 *   2. Direct rendering of internal IDs in JSX text, `<code>`, or `<option>`
 *   3. Internal IDs exposed in `title={...}` / `aria-label={...}` tooltips
 *   4. Explicit visible "Agent ID" / "Run ID" / "Session ID" / "<dt>ID</dt>" readouts
 *
 * Existing counts live in scripts/internal-id-baseline.json and may only go DOWN.
 * New files must have zero matches. After cleaning a file, tighten the baseline:
 *   node scripts/check-no-internal-ids.mjs --update-baseline
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INTERNAL_ID_ALLOW_NOTE = "lens-id-allow";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);

const ID_FIELD_STEMS = [
  "agentId",
  "agent_id",
  "durableAgentId",
  "sessionId",
  "session_id",
  "projectId",
  "project_id",
  "accountId",
  "account_id",
  "profileId",
  "profile_id",
  "peerId",
  "peer_id",
  "nodeId",
  "node_id",
  "deviceId",
  "device_id",
  "runId",
  "run_id",
  "roleId",
  "role_id",
  "providerId",
  "provider_id",
  "pluginId",
  "plugin_id",
  "toolId",
  "tool_id",
  "contractId",
  "operationId",
  "setId",
  "surfaceId",
  "surface_id",
  "threadId",
  "thread_id",
  "messageId",
  "message_id",
  "memberId",
  "member_id",
  "personId",
  "person_id",
  "userId",
  "user_id",
  "ownerId",
  "owner_id",
  "authorId",
  "author_id",
  "senderId",
  "sender_id",
  "targetId",
  "target_id",
  "jobId",
  "job_id",
  "loopId",
  "loop_id",
  "grantId",
  "grant_id",
  "requestId",
  "request_id",
  "clientId",
  "client_id",
  "workspaceId",
  "workspace_id",
  "channelId",
  "channel_id",
  "roomId",
  "room_id",
  "ticketId",
  "ticket_id",
  "modelId",
  "model_id",
  "shortId",
].join("|");

const DISPLAY_HINT =
  String.raw`(?:displayName|display_name|label|title|name|Name|session_title|shortName|humanName|friendlyName|shownName|who|askedBy|parentAgent|deleteTargetName)`;

const ID_FALLBACK_PATTERN = new RegExp(
  String.raw`\b${DISPLAY_HINT}\b[^\n;]*?(?:\?\?|\|\|)\s*(?:[A-Za-z_$][\w$?.]*\.)?(?:(?:${ID_FIELD_STEMS})\b|id(?:\.slice\([^)]*\))?(?:\b|(?=\s*[,)}\]` + "`" + String.raw`:;])))`,
  "g",
);

const DIRECT_ID_JSX_PATTERN = new RegExp(
  String.raw`>\s*\{\s*(?:[A-Za-z_$][\w$?.]*\.)?(?:(?:${ID_FIELD_STEMS})\b|\bid\b(?:\.slice\([^)]*\))?)\s*(?:[^}<"']{0,8})?\}\s*<`,
  "g",
);

const DIRECT_ID_TOOLTIP_PATTERN = new RegExp(
  String.raw`\b(?:title|aria-label)=\{\s*(?:[A-Za-z_$][\w$?.]*\.)?(?:(?:${ID_FIELD_STEMS})\b|\bid\b)\s*\}`,
  "g",
);

const DIRECT_ID_LABEL_PATTERN =
  /(?:<dt>\s*(?:(?:Agent|Session|Project|Account|Run|Job|Loop|Peer|Node|Device|Plugin|Provider|Thread|Message|Request|Client|Member|Person|User)\s+)?ID\s*<\/dt>|label="(?:Agent|Session|Project|Account|Run|Job|Loop|Peer|Node|Device|Plugin|Provider)\s+ID"|>\s*(?:Agent|Session|Project|Account|Run|Job|Loop|Peer|Node|Device)\s+ID\s*<)/g;

const COMMENT_ONLY_LINE = /^\s*(?:\/\/|\/\*|\*)/;

// Strip ONLY non-display expressions/attributes so visible IDs on the same line
// (e.g. `<li key={row.id}>{row.agentId}</li>` or `<span data-testid={row.id} title={row.sessionId}>`)
// are still scanned and counted accurately.
const NON_DISPLAY_ATTR_EXPR =
  /\b(?:key|data-testid|htmlFor|aria-controls|aria-labelledby|aria-activedescendant)=(?:\{[^{}]*\}|"[^"]*"|'[^']*')/g;
const LOCALE_COMPARE_EXPR = /[A-Za-z_$][\w$?.]*\.localeCompare\([^()]*\)/g;

function stripNonDisplayExpressions(line) {
  return line
    .replace(NON_DISPLAY_ATTR_EXPR, "")
    .replace(LOCALE_COMPARE_EXPR, "");
}

function normalize(filePath) {
  return filePath.split("\\").join("/");
}

function isTestOrFixtureFile(relativeFile) {
  return (
    /(?:^|\/)(?:__tests__|__mocks__|fixtures|testdata)\//.test(relativeFile) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(relativeFile) ||
    /(?:^|\/)[^/]*Fixtures?\.[cm]?[jt]sx?$/.test(relativeFile)
  );
}

function discoverAuditRoots(repoRoot) {
  const roots = [];
  if (existsSync(join(repoRoot, "src"))) roots.push("src");
  const pluginsDir = join(repoRoot, "plugins");
  if (existsSync(pluginsDir)) {
    for (const entry of readdirSync(pluginsDir).sort()) {
      const uiDir = join(pluginsDir, entry, "ui");
      if (existsSync(uiDir) && statSync(uiDir).isDirectory()) {
        roots.push(normalize(relative(repoRoot, uiDir)));
      }
    }
  }
  return roots;
}

function* walk(dirPath) {
  for (const entry of readdirSync(dirPath).sort()) {
    const fullPath = join(dirPath, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === "dist-electron") continue;
      yield* walk(fullPath);
      continue;
    }
    const ext = entry.endsWith(".tsx") ? ".tsx" : entry.endsWith(".ts") ? ".ts" : "";
    if (SOURCE_EXTENSIONS.has(ext)) yield fullPath;
  }
}

function collectPatternMatches(sanitizedLine, pattern, kind, occupiedSpans) {
  const found = [];
  pattern.lastIndex = 0;
  for (const match of sanitizedLine.matchAll(pattern)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const overlaps = occupiedSpans.some(([s, e]) => start < e && end > s);
    if (overlaps) continue;
    occupiedSpans.push([start, end]);
    found.push({ kind, start, end, text: match[0].trim() });
  }
  return found;
}

export function scanInternalIdLines(content, relativeFile) {
  const matches = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const previous = lines[index - 1] ?? "";
    if (line.includes(INTERNAL_ID_ALLOW_NOTE) || previous.includes(INTERNAL_ID_ALLOW_NOTE)) {
      continue;
    }
    if (COMMENT_ONLY_LINE.test(line)) {
      continue;
    }

    const sanitized = stripNonDisplayExpressions(line);
    const occupiedSpans = [];
    const lineHits = [
      ...collectPatternMatches(sanitized, DIRECT_ID_LABEL_PATTERN, "direct-id-label", occupiedSpans),
      ...collectPatternMatches(sanitized, DIRECT_ID_TOOLTIP_PATTERN, "direct-id-tooltip", occupiedSpans),
      ...collectPatternMatches(sanitized, DIRECT_ID_JSX_PATTERN, "direct-id-jsx", occupiedSpans),
      ...collectPatternMatches(sanitized, ID_FALLBACK_PATTERN, "id-fallback", occupiedSpans),
    ].sort((a, b) => a.start - b.start);

    for (const hit of lineHits) {
      matches.push({
        file: relativeFile,
        line: index + 1,
        kind: hit.kind,
        snippet: hit.text,
      });
    }
  }
  return matches;
}

function readBaselineAtGitRef(repoRoot, baseRef) {
  try {
    const raw = execFileSync(
      "git",
      ["-C", repoRoot, "show", `${baseRef}:scripts/internal-id-baseline.json`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { exists: true, baseline: JSON.parse(raw) };
  } catch (error) {
    const stderr = String(error?.stderr ?? error?.message ?? "");
    if (/exists on disk, but not in|does not exist in|Path 'scripts\/internal-id-baseline\.json'/.test(stderr)) {
      return { exists: false, baseline: null };
    }
    throw new Error(`Unable to read scripts/internal-id-baseline.json at base ref ${baseRef}: ${stderr.trim()}`);
  }
}

export function compareBaselineAgainstBase(currentBaseline, baseBaseline, baseRef) {
  const findings = [];
  for (const [file, count] of Object.entries(currentBaseline)) {
    const allowed = baseBaseline[file] ?? 0;
    if (count > allowed) {
      findings.push({
        scope: "production",
        category: "internal-id-baseline-regression",
        file,
        line: null,
        message: `scripts/internal-id-baseline.json raised ceiling for ${file}: ${count} > ${allowed} on ${baseRef}. Baseline entries may only decrease.`,
      });
    }
  }
  return findings;
}

export function runInternalIdAudit(repoRoot = process.cwd(), options = {}) {
  const { updateBaseline = false, baseRef = null } = options;
  const baselinePath = join(repoRoot, "scripts", "internal-id-baseline.json");
  const auditRoots = discoverAuditRoots(repoRoot);

  const counts = {};
  const matchesByFile = new Map();

  for (const root of auditRoots) {
    const fullRoot = join(repoRoot, root);
    if (!existsSync(fullRoot)) continue;
    for (const file of walk(fullRoot)) {
      const relativeFile = normalize(relative(repoRoot, file));
      if (isTestOrFixtureFile(relativeFile)) continue;
      const content = readFileSync(file, "utf8");
      const fileMatches = scanInternalIdLines(content, relativeFile);
      if (fileMatches.length > 0) {
        counts[relativeFile] = fileMatches.length;
        matchesByFile.set(relativeFile, fileMatches);
      }
    }
  }

  const findings = [];
  const baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : {};

  if (baseRef) {
    const baseInfo = readBaselineAtGitRef(repoRoot, baseRef);
    if (baseInfo.exists && baseInfo.baseline) {
      findings.push(...compareBaselineAgainstBase(baseline, baseInfo.baseline, baseRef));
    }
  }

  if (updateBaseline) {
    const tightened = {};
    const increases = [];
    for (const [file, count] of Object.entries(counts)) {
      const allowed = baseline[file] ?? 0;
      if (count > allowed) {
        increases.push(`${file}: ${count} > baseline ${allowed}`);
      } else {
        tightened[file] = count;
      }
    }
    if (increases.length > 0) {
      for (const msg of increases) {
        findings.push({
          scope: "production",
          category: "internal-id-ratchet",
          file: msg.split(":")[0],
          line: null,
          message: `Cannot raise internal-id baseline: ${msg}`,
        });
      }
    } else {
      writeFileSync(
        baselinePath,
        `${JSON.stringify(tightened, Object.keys(tightened).sort(), 2)}\n`,
      );
    }
  } else {
    for (const [file, count] of Object.entries(counts)) {
      const allowed = baseline[file] ?? 0;
      if (count > allowed) {
        const fileMatches = matchesByFile.get(file) ?? [];
        const preview = fileMatches
          .slice(0, 5)
          .map((m) => `L${m.line} [${m.kind}] ${m.snippet}`)
          .join("; ");
        findings.push({
          scope: "production",
          category: "internal-id-ratchet",
          file,
          line: fileMatches[0]?.line ?? null,
          message: `${file} internal-id ratchet: ${count} occurrence(s) (baseline ${allowed}). Use shared helpers from @/lib/humanLabels instead of raw IDs. (${preview})`,
        });
      }
    }
  }

  const totalMatches = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const baselineTotal = Object.values(baseline).reduce((sum, n) => sum + n, 0);

  return {
    ok: findings.length === 0,
    auditedRoots: auditRoots,
    findings,
    counts,
    summary: {
      files: Object.keys(counts).length,
      occurrences: totalMatches,
      baselineFiles: Object.keys(baseline).length,
      baselineOccurrences: baselineTotal,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const updateBaseline = process.argv.includes("--update-baseline");
  const jsonOutput = process.argv.includes("--json");
  const rootFlagIdx = process.argv.indexOf("--root");
  const root =
    rootFlagIdx >= 0 && process.argv[rootFlagIdx + 1]
      ? resolve(process.argv[rootFlagIdx + 1])
      : process.cwd();
  const baseRefIdx = process.argv.indexOf("--base-ref");
  const baseRef =
    (baseRefIdx >= 0 && process.argv[baseRefIdx + 1]) ||
    process.env.INTERNAL_ID_BASE_REF ||
    null;

  const result = runInternalIdAudit(root, { updateBaseline, baseRef });

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }

  if (!result.ok) {
    console.error(`Internal-ID ratchet failed (${result.findings.length} finding(s)):`);
    for (const finding of result.findings) {
      console.error(`- ${finding.message}`);
    }
    process.exit(1);
  }

  if (updateBaseline) {
    console.log(
      `Internal-ID baseline tightened: ${result.summary.files} files, ${result.summary.occurrences} occurrences.`,
    );
  } else {
    const shrinkHint =
      result.summary.occurrences < result.summary.baselineOccurrences
        ? ` (below baseline ${result.summary.baselineOccurrences}; run --update-baseline to tighten)`
        : "";
    console.log(
      `Internal-ID ratchet passed (${result.summary.files} files, ${result.summary.occurrences} occurrences <= baseline ${result.summary.baselineOccurrences})${shrinkHint}.`,
    );
  }
}

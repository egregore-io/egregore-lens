import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  FAILURE_CATCH_SITE_RECORDS,
  FAILURE_SURFACING_GATE_FILES,
  type FailureCatchSiteRecord,
} from "./failureSurfacingContract";

const repoRoot = process.cwd();

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) return listFiles(full);
    return full;
  });
}

describe("failure surfacing contract", () => {
  it("classifies every load-bearing failure catch site", () => {
    expect(Object.keys(FAILURE_CATCH_SITE_RECORDS).sort()).toEqual(
      [
        "composer.imageAttachment.runtimeWrite",
        "composer.input.contractSubmit",
        "composer.input.customSubmit",
        "core.userAction.runUserAction",
        "plugin.activation.inlinePanel",
        "plugin.backendFailureReporter",
        "plugin.ctx.fail",
        "plugin.lensNexus.conversationHistory",
        "plugin.lensNexus.conversationSend",
        "wire.snapshotBoot",
      ].sort(),
    );
  });

  it("requires visible-content failures to carry inline or activation state", () => {
    const records = Object.entries(FAILURE_CATCH_SITE_RECORDS) as Array<
      [string, FailureCatchSiteRecord]
    >;
    const visibleRecords = records.filter(([, record]) =>
      record.kind === "surfaced" && record.inlineTarget !== undefined,
    );

    expect(visibleRecords.length).toBeGreaterThan(0);
    for (const [id, record] of visibleRecords) {
      expect(record.kind).toBe("surfaced");
      if (record.kind !== "surfaced") continue;
      expect(record.surfaces).toEqual(
        expect.arrayContaining(["inline-alert"]),
      );
      expect(record.inlineTarget?.role, id).toBe("alert");
    }
  });

  it("proves the accepted Nexus visible-load pattern is ctx.fail plus inline alert", () => {
    const source = readRepoFile("plugins/lens.nexus/ui/components/Conversation.tsx");

    expect(source).toContain("ui.ctx.fail(`nexus.history(${target})`, error)");
    expect(source).toContain("setLoadError({");
    expect(source).toContain("setRows((previous) => (previous && previous.length > 0 ? previous : null))");
    expect(source).toContain("setRowsSource(null)");
    expect(source).toContain('role="alert"');
    expect(source).toContain("nx-conversation-error");
  });

  it("keeps plugin code on ctx.fail instead of private toast imports", () => {
    const pluginFiles = listFiles(path.join(repoRoot, "plugins")).filter(
      (file) => /\.(ts|tsx)$/.test(file) && !/\.(test|spec)\.(ts|tsx)$/.test(file),
    );
    const offenders = pluginFiles.filter((file) => {
      const source = readFileSync(file, "utf8");
      return /from\s+["']@\/stores\/toasts["']/.test(source);
    });

    expect(offenders).toEqual([]);
  });

  it("keeps the gate tied to every canonical failure file", () => {
    for (const relativePath of FAILURE_SURFACING_GATE_FILES) {
      expect(readRepoFile(relativePath).length, relativePath).toBeGreaterThan(0);
    }
  });

  it("pins the helper surfaces to interaction log and toast semantics", () => {
    const source = readRepoFile("src/stores/userActions/userActionErrors.ts");

    expect(source).toContain("logInteraction(options.area");
    expect(source).toContain("showToast({");
    expect(source).toContain('kind: "error"');
    expect(source).toContain("if (options.rethrow) throw error");
  });
});

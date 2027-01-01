import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildModelSearchIndex,
  modelRowText,
  prioritizeProviderGroups,
  selectModels,
} from "./modelPickerFilter";
import type { ProviderGroup } from "@/lib/types";

function makeGroup(provider: string, count: number, prefix = "model"): ProviderGroup {
  return {
    provider,
    available: true,
    models: Array.from({ length: count }, (_, i) => ({
      id: `${provider}:${prefix}-${i}`,
      label: `${prefix} ${i}`,
      model: `${prefix}-${i}`,
    })),
  };
}

const renderedCount = (sel: ReturnType<typeof selectModels>) =>
  sel.filteredGroups.reduce((n, g) => n + g.models.length, 0);

test("caps total rendered rows FLAT across groups, but counts every match", () => {
  const groups = [makeGroup("a", 40), makeGroup("b", 40), makeGroup("c", 40)]; // 120
  const sel = selectModels(buildModelSearchIndex(groups), "", 50);
  assert.equal(renderedCount(sel), 50, "renders exactly the cap");
  assert.equal(sel.shownMatches, 50);
  assert.equal(sel.totalMatches, 120, "totalMatches counts past the cap (for the 'N of M' hint)");
});

test("empty query returns everything when under the cap", () => {
  const sel = selectModels(buildModelSearchIndex([makeGroup("a", 10)]), "", 50);
  assert.equal(sel.totalMatches, 10);
  assert.equal(sel.shownMatches, 10);
  assert.equal(sel.filteredGroups.length, 1);
});

test("filters by label / id substring and drops non-matching groups", () => {
  const groups = [makeGroup("openai", 3, "gpt"), makeGroup("anthropic", 3, "claude")];
  const sel = selectModels(buildModelSearchIndex(groups), "claude", 50);
  assert.equal(sel.totalMatches, 3);
  assert.equal(sel.filteredGroups.length, 1);
  assert.equal(sel.filteredGroups[0]!.provider, "anthropic");
});

test("matches on the provider name even when id/label do not contain it", () => {
  const groups: ProviderGroup[] = [
    { provider: "fireworks", available: true, models: [{ id: "fw:m1", label: "Mixtral", model: "m1" }] },
  ];
  const sel = selectModels(buildModelSearchIndex(groups), "fireworks", 50);
  assert.equal(sel.totalMatches, 1, "provider name is part of the search key");
});

test("no matches yields empty groups and zero counts", () => {
  const sel = selectModels(buildModelSearchIndex([makeGroup("a", 10, "gpt")]), "zzz-nope", 50);
  assert.equal(sel.totalMatches, 0);
  assert.equal(sel.shownMatches, 0);
  assert.equal(sel.filteredGroups.length, 0);
});

test("prioritizes requested live provider groups without changing model order", () => {
  const groups = [
    makeGroup("openrouter", 2),
    makeGroup("claude-code", 2, "claude"),
    makeGroup("codex", 2, "gpt"),
    makeGroup("ollama", 2),
  ];

  const prioritized = prioritizeProviderGroups(groups, ["codex", "claude-code"]);

  assert.deepEqual(
    prioritized.map((group) => group.provider),
    ["codex", "claude-code", "openrouter", "ollama"],
  );
  assert.deepEqual(prioritized[0]?.models, groups[2]?.models);
});

test("a row begins with the model's own name, and says the maker once", () => {
  const row = (id: string, label: string) => modelRowText({ id, label, model: id });
  assert.deepEqual(row("opencode/deepseek-v4-flash", "opencode/DeepSeek V4 Flash"), { name: "DeepSeek V4 Flash", beside: "opencode" });
  assert.deepEqual(row("opencode/big-pickle", "Pickle"), { name: "Pickle", beside: "opencode/big-pickle" });
  assert.deepEqual(row("opus", "Opus"), { name: "Opus", beside: undefined });
});

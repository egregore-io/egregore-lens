import { expect, it, vi } from "vitest";
import { bindBoardThreads } from "./threadAccess";
import manifest from "../../../plugins/lens.action-board/lens-plugin.json";

function fixture() {
  const current = {
    manifest: { ...manifest }, extension: {} as object | undefined, disabled: false, revision: 1,
  };
  const registry = {
    manifest: vi.fn((_id: string) => current.manifest),
    extension: (_id: string) => current.extension,
    disabled: (_id: string) => current.disabled,
    revision: () => current.revision,
  };
  const source = { generation: () => 7, actionItems: {
    list: vi.fn(), listColumns: vi.fn(), listDecisions: vi.fn(),
  } };
  return { current, source, registry };
}

it("binds only the registered Board companion to its own subject provider", () => {
  const { current, registry, source } = fixture();
  const bound = bindBoardThreads(source, registry);
  expect(registry.manifest).toHaveBeenCalledWith("lens.action-board");
  expect(bound.generation()).toBe(7);
  current.manifest = { ...manifest };
  expect(bound.generation()).toBeNull();
});

it.each(["other", "undeclared", "disabled", "absent", "reinstalled"])("refuses %s Board access before reading", reason => {
  const { current, source, registry } = fixture();
  const bound = bindBoardThreads(source, registry);
  if (reason === "other") current.manifest.id = "lens.other";
  if (reason === "undeclared") current.manifest.uses = [];
  if (reason === "disabled") current.disabled = true;
  if (reason === "absent") current.extension = undefined;
  if (reason === "reinstalled") current.revision++;
  expect(bound.generation()).toBeNull();
  if (reason !== "reinstalled") expect(() => bindBoardThreads(source, registry)).toThrow(/unavailable/);
  expect(source.actionItems.list).not.toHaveBeenCalled();
});

// The runtime binding of projects.link_project_folder (C44): it sends only
// {project_id, path} and checks what comes back; the host, not the
// renderer, validates the path and decides repo or folder.
import { beforeEach, describe, expect, it, vi } from "vitest";

const reply = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("../transports/nativeBackend", () => ({
  hasBackendBridge: vi.fn(() => true),
  hasElectronBridge: vi.fn(() => false),
  isTauriRuntime: vi.fn(() => false),
  invokeBackend: vi.fn(async () => reply.value),
  invokeBackendWithDevFallback: vi.fn(async () => reply.value),
  withTimeout: vi.fn((promise: Promise<unknown>) => promise),
}));

import { invokeBackend } from "../transports/nativeBackend";
import { linkProjectFolder } from "./tauriDomains";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";

const resource = {
  id: "r1",
  project_id: "p1",
  kind: "repo",
  label: "lens",
  uri: "file:///home/u/Projects/lens",
  path: "/home/u/Projects/lens",
  external_source: null,
  external_id: null,
  role: "supporting",
  trust_level: "ask",
  created_at: 1,
  updated_at: 1,
  metadata: {},
};
const detail = { project: { id: "p1" }, resources: [resource], resource_relations: [], runtime_links: [], work_links: [], sessions: [] };

beforeEach(() => {
  vi.mocked(invokeBackend).mockClear();
  reply.value = { status: "linked", resource, detail };
});

describe("linkProjectFolder", () => {
  it("sends exactly the project and the path", async () => {
    await expect(linkProjectFolder("p1", "/home/u/Projects/lens")).resolves.toEqual({
      status: "linked",
      resource,
      detail,
    });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["projects.link_project_folder", { project_id: "p1", path: "/home/u/Projects/lens" }],
    ]);
  });

  it("returns an existing link as already_linked", async () => {
    reply.value = { status: "already_linked", resource, detail };
    await expect(linkProjectFolder("p1", "/home/u/Projects/lens/")).resolves.toMatchObject({
      status: "already_linked",
      resource: { id: "r1" },
    });
  });

  it.each([
    ["an unknown status", { status: "maybe", resource, detail }],
    ["no resource", { status: "linked", detail }],
    ["a resource without an id", { status: "linked", resource: { ...resource, id: "" }, detail }],
    ["a resource that is not a repo or folder", { status: "linked", resource: { ...resource, kind: "url" }, detail }],
    ["no detail", { status: "linked", resource }],
    ["nothing", null],
  ])("refuses %s", async (_name, value) => {
    reply.value = value;
    await expect(linkProjectFolder("p1", "/x")).rejects.toThrow("invalid project folder link result");
  });

  it("is the runtime's projects.linkFolder", () => {
    expect(typeof linkProjectFolder).toBe("function");
    expect(createTauriPythonRuntime().projects.linkFolder).toBe(linkProjectFolder);
  });
});

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createPluginInteropRuntime, type InteropTransport } from "../interop";
import type { PluginManifest } from "../manifest";
import type { InteropJson, PluginInteropHandler } from "../interopTypes";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/interop_host.py", import.meta.url));
const python = process.env.LENS_INTEROP_TEST_PYTHON
  ?? process.env.LENS_TEST_PYTHON
  ?? [
    process.env.VIRTUAL_ENV ? resolve(process.env.VIRTUAL_ENV, "bin/python") : "",
    resolve(root, ".venv/bin/python"),
    resolve(root, "src-tauri/src-python/.venv/bin/python"),
    resolve(root, "../egregore-lens/.venv/bin/python"),
    resolve(root, "../egregore-lens/src-tauri/src-python/.venv/bin/python"),
  ].filter(Boolean).find(existsSync)
  ?? "python3";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function withHost(run: (host: {
  manifests: { consumer: PluginManifest; provider: PluginManifest; workers: number };
  transport: InteropTransport;
  completed: string[];
}) => Promise<void>) {
  const directory = mkdtempSync(resolve(tmpdir(), "lens-interop-host-"));
  // Deliberately do not inherit provider/Nexus credentials or live app paths.
  const child = spawn(python, ["-u", fixture], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: directory,
      XDG_DATA_HOME: resolve(directory, "xdg"),
      LENS_DATA_HOME: resolve(directory, "lens"),
      PYTHONPATH: resolve(root, "src-tauri/src-python"),
      PYTHONDONTWRITEBYTECODE: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ready = deferred<{ consumer: PluginManifest; provider: PluginManifest; workers: number }>();
  const pending = new Map<number, { wire: string; result: ReturnType<typeof deferred<unknown>>; timer: ReturnType<typeof setTimeout> }>();
  const completed: string[] = [];
  let nextId = 0;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const fail = (error: Error) => {
    ready.reject(error);
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.result.reject(error);
    }
    pending.clear();
  };
  child.on("error", error => fail(new Error(`Real Python interop host unavailable (${python}); set LENS_INTEROP_TEST_PYTHON to an interpreter with Lens dependencies: ${error.message}`)));
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done => child.once("close", (code, signal) => {
    fail(new Error(`Real interop host exited (${code ?? signal}): ${stderr}`));
    done({ code, signal });
  }));
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      const message = JSON.parse(line);
      if (message.type === "event" && message.event === "fixture.ready") ready.resolve(message.payload);
      if (message.type !== "response") return;
      const entry = pending.get(message.id);
      if (!entry) throw new Error("Unexpected or duplicate Electron response");
      pending.delete(message.id);
      clearTimeout(entry.timer);
      completed.push(entry.wire);
      if (message.ok) entry.result.resolve(message.result);
      else entry.result.reject(new Error(message.error));
    } catch (error) { fail(error as Error); }
  });
  const transport: InteropTransport = (wire, args) => {
    const id = ++nextId;
    const result = deferred<unknown>();
    const timer = setTimeout(() => {
      pending.delete(id);
      result.reject(new Error(`Electron command timed out: ${wire}`));
    }, 4000);
    pending.set(id, { wire, result, timer });
    child.stdin.write(JSON.stringify({ type: "invoke", id, command: wire, args }) + "\n");
    return result.promise;
  };
  const startupDeadline = setTimeout(() => ready.reject(new Error(`Real host startup timed out (${python}): ${stderr}`)), 5000);
  try {
    const manifests = await ready.promise;
    clearTimeout(startupDeadline);
    await run({ manifests, transport, completed });
    expect(pending.size).toBe(0);
    expect(existsSync(resolve(directory, "lens/plugin-interop/authority.sqlite3"))).toBe(true);
  } finally {
    clearTimeout(startupDeadline);
    child.stdin.end();
    const shutdownDeadline = setTimeout(() => child.kill("SIGKILL"), 3000);
    const exit = await closed;
    clearTimeout(shutdownDeadline);
    lines.close();
    rmSync(directory, { recursive: true, force: true });
    expect(exit, `Real host (${python}) stderr: ${stderr}`).toEqual({ code: 0, signal: null });
    expect(stderr).toBe("");
  }
}

describe("production TypeScript → Python Electron interop", () => {
  it("enforces discovery/grants and exact results, keeps four workers responsive, revokes and cancels without disclosing held results", async () => {
    await withHost(async ({ manifests, transport, completed }) => {
      expect(manifests.workers).toBe(4);
      const runtime = createPluginInteropRuntime(transport);
      const caller = runtime.create(manifests.consumer);
      const provider = runtime.create(manifests.provider);
      const held = new Map<string, { result: ReturnType<typeof deferred<InteropJson>>; signal: AbortSignal }>();
      const handler: PluginInteropHandler = (args, context) => ({ value: (args as { value: string }).value, caller: context.callerPluginId, via: "frontend" });
      const echo = vi.fn(handler);
      await provider.api.bind("fixture.echo", 1, "echo", echo);
      await provider.api.bind("fixture.echo", 1, "held", (args, context) => {
        const result = deferred<InteropJson>();
        held.set((args as { value: string }).value, { result, signal: context.signal });
        return result.promise;
      });
      const request = (operation = "echo", value = "value") => ({ pluginId: "fixture.provider", contract: "fixture.echo", version: 1, operation, args: { value } });
      const decide = (operations: string[], decision: "allow" | "deny" | "revoke") => runtime.management.decide({ callerPluginId: "fixture.consumer", pluginId: "fixture.provider", contract: "fixture.echo", version: 1, operations, decision });
      const completeCount = () => completed.filter(wire => wire === "plugins.interop_complete").length;
      let settled = 0;
      try {
        await Promise.all([caller.activate(), provider.activate()]);
        await expect(caller.api.list()).rejects.toMatchObject({ code: "discovery_denied" });
        await runtime.management.decideDiscovery("fixture.consumer", "allow");
        const catalog = await caller.api.list();
        expect(catalog.items.map(item => item.pluginId).sort()).toEqual(["fixture.consumer", "fixture.provider"]);
        expect(JSON.stringify(catalog)).not.toMatch(/Lease|credential/);
        await expect(caller.api.invoke(request("undeclared"))).rejects.toMatchObject({ code: "undeclared", outcomeUnknown: false });
        await expect(caller.api.invoke(request())).rejects.toMatchObject({ code: "denied", outcomeUnknown: false });
        expect(echo).not.toHaveBeenCalled();
        await decide(["echo", "held", "backend"], "allow");

        const value = 'exact: "quoted"\nUnicode Ω 🎯';
        await expect(caller.api.invoke(request("echo", value))).resolves.toEqual({ value, caller: "fixture.consumer", via: "frontend" });
        settled++;
        await expect(caller.api.invoke(request("backend", value))).resolves.toEqual({ value, caller: "fixture.consumer", via: "backend" });
        expect(echo).toHaveBeenCalledTimes(1);

        // All four caller slots are held simultaneously. Result polling must
        // not monopolize Electron's four command workers and block settlement.
        const concurrent = Array.from({ length: 4 }, (_, i) => caller.api.invoke(request("held", `slot-${i}`)));
        const joined = Promise.all(concurrent);
        await vi.waitFor(() => expect(held.size).toBe(4), { timeout: 3000 });
        await expect(runtime.management.catalog()).resolves.toHaveProperty("items");
        for (let i = 0; i < 4; i++) held.get(`slot-${i}`)!.result.resolve({ value: `slot-${i}`, caller: "fixture.consumer", via: "frontend" });
        expect(await joined).toEqual(Array.from({ length: 4 }, (_, i) => ({ value: `slot-${i}`, caller: "fixture.consumer", via: "frontend" })));
        settled += 4;

        const revoked = caller.api.invoke(request("held", "secret-revoked"));
        const revocation = expect(revoked).rejects.toMatchObject({ code: "revoked", outcomeUnknown: true });
        await vi.waitFor(() => expect(held.has("secret-revoked")).toBe(true), { timeout: 3000 });
        await decide(["held"], "revoke");
        await revocation;
        await vi.waitFor(() => expect(held.get("secret-revoked")!.signal.aborted).toBe(true));
        held.get("secret-revoked")!.result.resolve({ value: "secret-revoked", caller: "fixture.consumer", via: "frontend" });
        settled++;
        await vi.waitFor(() => expect(completeCount()).toBe(settled), { timeout: 3000 });

        await decide(["held"], "allow");
        const controller = new AbortController();
        const cancelled = caller.api.invoke(request("held", "secret-cancelled"), { signal: controller.signal });
        const cancellation = expect(cancelled).rejects.toMatchObject({ code: "cancelled", outcomeUnknown: true });
        await vi.waitFor(() => expect(held.has("secret-cancelled")).toBe(true), { timeout: 3000 });
        controller.abort();
        await cancellation;
        await vi.waitFor(() => expect(held.get("secret-cancelled")!.signal.aborted).toBe(true));
        held.get("secret-cancelled")!.result.resolve({ value: "secret-cancelled", caller: "fixture.consumer", via: "frontend" });
        settled++;
        await vi.waitFor(() => expect(completeCount()).toBe(settled), { timeout: 3000 });
      } finally {
        for (const entry of held.values()) entry.result.resolve({ value: "cleanup", caller: "fixture.consumer", via: "frontend" });
        await Promise.all([caller.retire(), provider.retire()]);
      }
    });
  }, 20000);
});

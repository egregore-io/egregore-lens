// Temporary worker homes only. No daemon, real account or store is contacted.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { LensStoreError, type LensRow } from "@/threads/storage/transport";

type Method = "read" | "batch" | "tables" | "changes" | "receipt";
type Pending = { resolve(value: unknown): void; reject(error: unknown): void };

function request(id: number, method: Method, args: LensRow) {
  return JSON.stringify({ jsonrpc: "2.0", id, method: "lens.functions", params: {
    action: "call", isOperator: true, callerAgentId: null, tool: "lens__" + method, arguments: args,
  } }) + "\n";
}

function result(reply: { error?: { message: string }; result?: LensRow }) {
  if (reply.error) throw new LensStoreError("internal_error", reply.error.message);
  if (!reply.result) throw new Error("Missing plugin result");
  const { refused, kind } = reply.result;
  if (typeof refused === "string") throw new LensStoreError(String(kind), refused, { kind });
  return reply.result;
}

export function realWorker() {
  const bin = process.env.LENS_PLUGIN_BIN;
  if (!bin) throw new Error("Set LENS_PLUGIN_BIN to the compiled nexus-lens executable");
  const home = mkdtempSync(join(tmpdir(), "lens-rust-worker-"));
  const env = { ...process.env, NEXUS_HOME: home };
  const workers = new Set<ReturnType<typeof spawn>>();
  let closed = false;
  let id = 0;

  function start() {
    const child = spawn(bin!, ["--plugin-worker"], { env, stdio: ["pipe", "pipe", "inherit"] });
    const pending = new Map<number, Pending>();
    function fail(error: Error) {
      for (const call of pending.values()) call.reject(error);
      pending.clear();
      child.kill();
    }
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", code => {
      fail(new Error("Plugin worker closed: " + code));
      workers.delete(child);
      if (closed && !workers.size) rmSync(home, { recursive: true, force: true });
    });
    createInterface({ input: child.stdout }).on("line", line => {
      try {
        const reply = JSON.parse(line);
        const call = pending.get(reply.id);
        if (!call) throw new Error("Unknown worker reply ID");
        pending.delete(reply.id);
        try { call.resolve(result(reply)); } catch (error) { call.reject(error); }
      } catch (error) { fail(error as Error); }
    });
    workers.add(child);
    return { child, pending };
  }

  let active: ReturnType<typeof start> | undefined;
  return {
    home,
    async invoke(method: Method, args: LensRow): Promise<unknown> {
      if (closed || active?.child.stdin.destroyed) throw new Error("Plugin worker is closed");
      const worker = active ??= start();
      const line = request(++id, method, args);
      return new Promise((resolve, reject) => {
        worker.pending.set(id, { resolve, reject });
        worker.child.stdin.write(line);
      });
    },
    /** Messages as the hook message.accepted of Nexus hands them over. */
    async keep(messages: object[]): Promise<unknown> {
      const worker = active ??= start();
      return new Promise((resolve, reject) => {
        worker.pending.set(++id, { resolve, reject });
        worker.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method: "lens.messages", params: { messages } }) + "\n");
      });
    },
    // Existing fixtures inspect committed rows synchronously. Use a second worker
    // against the same temporary home, never an independent SQL connection.
    inspect(method: "read" | "batch" | "tables", args: LensRow) {
      if (closed) throw new Error("Plugin worker is closed");
      // A regular file gives the worker a definite EOF on all supported Node versions.
      const file = join(home, "inspect.json");
      writeFileSync(file, request(++id, method, args));
      const fd = openSync(file, "r");
      try {
        const reply = spawnSync(bin, ["--plugin-worker"], { env, stdio: [fd, "pipe", "pipe"],
          timeout: 5000, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
        if (reply.error) throw reply.error;
        if (reply.status !== 0) throw new Error("Plugin inspection failed: " + reply.stderr);
        return result(JSON.parse(reply.stdout));
      } finally {
        closeSync(fd);
      }
    },
    restart() {
      if (closed) throw new Error("Plugin worker is closed");
      active?.child.stdin.end();
      active = start();
    },
    close() {
      if (closed) return;
      closed = true;
      for (const child of workers) child.stdin?.end();
      if (!workers.size) rmSync(home, { recursive: true, force: true });
    },
  };
}

import { useEffect, useState } from "react";
import { reviewedUI } from "@/runtime/reviewedUI";

export type PackageEntry = {
  id: string;
  name: string;
  available?: { version: string; size: number };
  installed: { version: string; enabled: boolean; pending?: string } | null;
};

export function useReviewedList() {
  const [jobs, setJobs] = useState<Record<string, { progress?: string; error?: string }>>({});
  async function run(item: PackageEntry, action: Action, open: () => void) {
    const { id, installed } = item;
    const progress = action === "install" ? (installed ? "Updating…" : "Installing…")
      : action === "remove" ? "Removing…" : action === "enable" ? "Starting…" : "Stopping…";
    setJobs(old => ({ ...old, [id]: { progress } }));
    try {
      await changePackage(item, action);
      setJobs(old => ({ ...old, [id]: {} }));
      if (action === "install" && !installed) open();
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/^Error invoking remote method .*?: Error: /, "") : "Could not change this plugin.";
      setJobs(old => ({ ...old, [id]: { error: message } }));
    }
  }
  const [packages, setPackages] = useState<PackageEntry[]>([]);
  const [problem, setProblem] = useState("");
  const [revision, retry] = useState(0);
  useEffect(() => {
    const host = reviewedUI();
    if (!host) return;
    let turn = 0;
    async function read() {
      const mine = ++turn;
      try {
        const list = await host!.request("list");
        const items = await Promise.all(list.map(async ({ id, name, versions }) => ({
          id, name, available: versions[0], installed: await host!.request("status", id),
        })));
        if (mine === turn) {
          setPackages(items.filter(item => item.available || item.installed));
          setProblem("");
        }
      } catch {
        // Nothing is published yet: offline or missing list shows the quiet empty state, never an error alert.
        if (mine === turn) {
          setPackages([]);
          setProblem("");
        }
      }
    }
    const unsubscribe = host.watch(read);
    void read();
    return () => { turn++; unsubscribe(); };
  }, [revision]);
  return { packages, jobs, run, problem, retry: () => retry(n => n + 1) };
}

type Action = "install" | "enable" | "disable" | "remove";
export async function changePackage(item: PackageEntry, action: Action) {
  const host = reviewedUI();
  if (!host) throw new Error("Open this page in the Lens desktop app.");
  const { id, available } = item;
  if (action === "install") {
    if (!available) throw new Error("This version is no longer available.");
    await host.request("install", id, available.version);
  } else {
    await host.request(action, id);
  }
  const { syncReviewedPlugin } = await import("@/plugin/runtime/reviewedWindows");
  await syncReviewedPlugin(id);
  const state = await host.request("status", id);
  if (action === "install" && state?.pending === available?.version && state?.pending) return;
  if (action === "install" && state?.version !== available?.version)
    throw new Error("The update failed. Your previous version is still installed.");
  if ((action === "enable" || (action === "install" && item.installed?.enabled !== false)) && !state?.enabled)
    throw new Error("The plugin could not start. Turn it on to try again.");
}

import * as react from "react";
import * as reactDOM from "react-dom";
import * as jsxRuntime from "react/jsx-runtime";
import * as plugin from "../index";
import { reviewedUI } from "@/runtime/reviewedUI";
import { surfaceUserActionError } from "@/stores/userActions/userActionErrors";
import { mountReviewedPlugin } from "../registerManifestPlugins";
import { prepareReviewedUI } from "./prepareReviewedUI";

type Ready = Awaited<ReturnType<typeof prepareReviewedUI>>;
type Mounted = Ready & { version: string; release(): Promise<void> };

function report(error: unknown) {
  surfaceUserActionError(error, { area: "plugins", action: "load", message: "Could not load plugin" });
}

const refreshers = new Map<string, () => Promise<void>>();

export async function syncReviewedPlugin(id: string) {
  const refresh = refreshers.get(id);
  if (!refresh) throw new Error("The plugin manager is still starting. Try again.");
  await refresh();
}

export async function followReviewedPlugins() {
  const host = reviewedUI();
  if (!host) return;
  for (const { id } of await host.request("list")) {
    let current: Mounted | undefined;
    let queue = Promise.resolve();
    let waiting = false;
    function occupied() {
      const activity = current?.activity();
      return Boolean(activity?.busy || activity?.unsaved);
    }
    const activity = () => {
      void host!.request("activity", id, occupied()).catch(report);
      if (waiting && !occupied()) refresh();
    };
    const apply = async () => {
      const state = await host.request("status", id);
      if (current?.version === (state?.enabled ? state.version : undefined)) return;
      waiting = occupied();
      if (waiting) return;
      let candidate: Ready | undefined;
      try {
        const source = state?.enabled ? await host.request("load", id) : null;
        if (source && source.item.manifest?.version !== state?.version) return;
        if (source) {
          candidate = await prepareReviewedUI(source.entry, { react, reactDOM, jsxRuntime, plugin },
            new AbortController().signal, activity);
        }
        if (occupied()) {
          waiting = true;
          await candidate?.stop("rollback");
          return;
        }
        if (current) {
          const old = current;
          current = undefined;
          await old.release();
          await old.stop(state?.enabled ? "replaced" : state ? "disabled" : "removed");
        }
        if (candidate && source && state) {
          current = { ...candidate, version: state.version,
            release: await mountReviewedPlugin(source.item, candidate.plugin, source.logo) };
        }
        activity();
      } catch (error) {
        await candidate?.stop("rollback").catch(report);
        if (state?.enabled) await host.request("failed", id, state.version);
        throw error;
      }
    };
    function refresh() {
      queue = queue.then(apply).catch(report);
      return queue;
    }
    refreshers.set(id, refresh);
    host.watch(changed => { if (changed === id) void refresh(); });
    await refresh();
  }
}

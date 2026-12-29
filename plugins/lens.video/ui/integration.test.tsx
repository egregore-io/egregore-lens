// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import type { PluginInteropAPI } from "@lens/plugin";
import { VideoEditor, type Workspace } from "./VideoEditor";
import { createWorkspace } from "./useEditorWorkspace";
import { sampleProject } from "./Project";
import { importEdit } from "./Handoff";
import { sample } from "./cut";
import { writer } from "./library";
import type { VideoStorage } from "./storage";
import { atFrame, initialCut, recut, replaceNote, acceptEdit } from "./composition";

afterEach(cleanup);
function memory(seed = true) {
  let revision = 0;
  let state: { version: 1; index: number; projects: Workspace[] } | null = seed
    ? {
        version: 1,
        index: 0,
        projects: [
          {
            ...createWorkspace({ ...sampleProject(), id: "film-1", name: "Test film" }, true),
            revision: 2,
          },
        ],
      }
    : null;
  const store: VideoStorage = {
    load: async <T,>() => ({ revision, state: structuredClone(state) as T | null }),
    save: async (value, r) => {
      if (r !== revision) throw Error("stale");
      state = structuredClone(value) as typeof state;
      return ++revision;
    },
    putMedia: vi.fn(),
    getMedia: vi.fn(),
  };
  return { store, first: () => state?.projects[0] };
}

it("persists a draft and anchored comment, and revisits the same project", async () => {
  const { store, first } = memory();
  const view = render(<VideoEditor store={store} />);
  fireEvent.change(await screen.findByLabelText("Range comment"), { target: { value: "Fix the title" } });
  fireEvent.click(screen.getByRole("button", { name: "Add or save note" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Save note" }));
  fireEvent.change(screen.getByLabelText("Range comment"), { target: { value: "Second instruction" } });
  view.unmount();
  expect(first()?.cut.notes[0].anchor).toEqual({ media: "sample", fps: 30, start: 930, end: 1140, revision: 2 });
  render(<VideoEditor store={store} />);
  await screen.findByDisplayValue("Second instruction");
  expect(screen.getByText("Changes · 4")).toBeTruthy();
});

it("picks any online agent, persists pending send before dispatch, and never resubmits on reload", async () => {
  const { store, first } = memory();
  let staged = false;
  let dispatches = 0;
  const invoke = vi.fn(async ({ operation, args }) => {
    if (operation === "editors") {
      return { editors: [{ agentId: "a_v", sessionId: "s_v", name: "verifier", harness: "antigravity" }] };
    }
    if (operation === "prepare") {
      expect(args.agentId).toBe("a_v");
      return { agentId: "a_v", sessionId: "s_v", target: "one", name: "verifier" };
    }
    if (operation === "dispatch") {
      dispatches++;
      staged = first()?.cut.notes[0].delivery?.state === "sending";
      expect(args.skill).toBe("lens-video");
      return { messageId: "m1" };
    }
    return { proposal: "", state: "working", activity: "Editing range…" };
  });
  const plugins = { invoke } as unknown as PluginInteropAPI;
  const view = render(<VideoEditor store={store} plugins={plugins} />);
  fireEvent.click(await screen.findByRole("button", { name: "Send to verifier" }));
  await screen.findByText(/Text only/);
  expect(dispatches).toBe(0);
  fireEvent.click(screen.getByText("Confirm send to verifier"));
  await screen.findByText("Queued for verifier");
  expect(staged).toBe(true);
  expect(dispatches).toBe(1);
  view.unmount();
  await waitFor(() => expect(first()?.cut.notes[0].delivery?.messageId).toBe("m1"));
  render(<VideoEditor store={store} plugins={plugins} />);
  await screen.findByText("Queued for verifier");
  expect(dispatches).toBe(1);
});

it("keeps stale writes from overwriting another pane", async () => {
  const { store } = memory();
  const failed = vi.fn();
  const stale = writer(store, 0, failed);
  await store.save({}, 0);
  stale.queue({ projects: [], version: 1, index: 0 });
  await expect(stale.flush()).rejects.toThrow("stale");
  expect(failed).toHaveBeenCalledOnce();
});

it("validates expanded editor controls, handles refusals, and keeps edits bounded after a recut", () => {
  const note = sample[2];
  const response = {
    id: 3, revision: 2, base: 1, start: 930, end: 1140, project: "demo",
    caption: "Now", volume: 40, speed: 1.5, transition: "Dissolve", duck: true, summary: "Tightened pacing",
  };
  const check = (delta: object) => importEdit(JSON.stringify({ ...response, ...delta }), note, 1, "demo");
  for (const invalid of [{ base: 2 }, { project: "stale" }, { captionEnd: 211 }, { volume: 101 }, { cue: 1140 }, { speed: 9 }, { script: "no" }]) {
    expect(() => check(invalid)).toThrow();
  }
  const refusal = importEdit(
    JSON.stringify({ id: 3, revision: 2, base: 1, start: 930, end: 1140, project: "demo", refusal: "Needs new B-roll clip." }),
    note, 1, "demo",
  );
  expect(refusal.status).toBe("Open");
  expect(refusal.refusal).toBe("Needs new B-roll clip.");

  const cut = acceptEdit(replaceNote(initialCut(false), check({})), 3, 1);
  const next = recut(cut, cut.sequence);
  expect(next.accepted).toEqual([3]);
  for (const f of [929, 930, 1139, 1140]) {
    const inside = f === 930 || f === 1139;
    expect(atFrame(next.notes, f, next.sequence)).toMatchObject({
      volume: inside ? 0.4 : 1,
      caption: inside ? "Now" : "",
      speed: inside ? 1.5 : 1,
    });
  }
});

it("surfaces inline Review access on denied interop, refreshes on focus, and honors @Agent mention", async () => {
  const { store } = memory();
  let allowed = false;
  const reviewAccess = vi.fn(async () => { allowed = true; });
  const invoke = vi.fn(async ({ operation, args }) => {
    if (!allowed) {
      const err = Object.assign(new Error("denied"), { code: "denied" });
      throw err;
    }
    if (operation === "editors") {
      return {
        editors: [
          { agentId: "a_verifier", sessionId: "s_verifier", name: "verifier", harness: "antigravity" },
          { agentId: "a_tech", sessionId: "s_tech", name: "Tech", harness: "codex" },
        ],
      };
    }
    if (operation === "prepare") {
      expect(args.agentId).toBe("a_tech");
      return { agentId: "a_tech", sessionId: "s_tech", target: "tok-tech", name: "Tech" };
    }
    return { proposal: "" };
  });
  const plugins = { invoke, reviewAccess } as unknown as PluginInteropAPI;
  render(<VideoEditor store={store} plugins={plugins} />);

  // Initial editors call is denied: Review access button appears inline.
  const reviewBtn = await screen.findByRole("button", { name: "Review access" });
  fireEvent.change(screen.getByLabelText("Range comment"), { target: { value: "@Tech add vibrate sound effect here" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to agent" }));
  await screen.findByText(/Video needs permission to reach Nexus agents/);

  // Clicking Review access opens access review; returning focus reloads editors and targets @sender.
  fireEvent.click(reviewBtn);
  await waitFor(() => expect(reviewAccess).toHaveBeenCalledWith({ pluginId: "lens.nexus" }));
  window.dispatchEvent(new Event("focus"));
  fireEvent.click(await screen.findByRole("button", { name: "Send to Tech" }));
  await screen.findByText(/Confirm send to Tech/);
});

it("offers shared Lens @mention autocomplete and resolves picked agent on send", async () => {
  const { store } = memory();
  const invoke = vi.fn(async ({ operation, args }) => {
    if (operation === "editors") {
      return {
        editors: [
          { agentId: "a_verifier", sessionId: "s_verifier", name: "verifier", harness: "antigravity" },
          { agentId: "a_tech", sessionId: "s_tech", name: "Tech", harness: "codex" },
        ],
      };
    }
    if (operation === "prepare") {
      expect(args.agentId).toBe("a_tech");
      return { agentId: "a_tech", sessionId: "s_tech", target: "tok-tech", name: "Tech" };
    }
    return { proposal: "" };
  });
  const plugins = { invoke } as unknown as PluginInteropAPI;
  render(<VideoEditor store={store} plugins={plugins} />);

  // Wait for editors to load so the @ button and autocomplete are active.
  await screen.findByRole("button", { name: "Mention an agent" });
  const field = screen.getByLabelText("Range comment") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "@Te", selectionStart: 3 } });
  const listbox = await screen.findByRole("listbox", { name: "Mention an agent" });
  const option = within(listbox).getByRole("option", { name: /Tech/ });
  fireEvent.click(option);
  await waitFor(() => expect(field.value).toBe("@Tech "));
  fireEvent.change(field, { target: { value: "@Tech add vibrate sound effect here" } });
  fireEvent.click(await screen.findByRole("button", { name: "Send to Tech" }));
  await screen.findByText(/Confirm send to Tech/);
});

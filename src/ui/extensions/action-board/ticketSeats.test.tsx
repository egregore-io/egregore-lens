// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LensPlugin } from "@lens/plugin";
import { registerManifestPlugins } from "@/plugin/registerManifestPlugins";
import { promoteManifest } from "@/plugin/loadManifests";
import { setRegisteredExtensionDisabled, unregisterExtension } from "@/ui/extensions/host";
import { updateLine } from "./actionBoardListModel";
import { isNoteShownElsewhere, TicketCardSeats, useNotesShownElsewhere, useTicketTabs } from "./ticketSeats";

const ID = "lens.seated";
const surface = (id: string, seat: string, more = {}) => ({ id, label: "Imports", slot: "main", chrome: "main", headerInset: "offset", listed: false, seat, ...more });
const ticket = { id: "item-1", ref: "T-12", egregoreProjectId: "p" };
const note = (body: string) => ({ id: "u", kind: "note", body, author: "helper", auto: false, createdAt: 1 });

function Page() {
  const tabs = useTicketTabs(ticket);
  return <><nav>{tabs.map(({ id, label, mark }) => <b key={id}>{label}{mark}</b>)}</nav>{tabs.map(({ id, body }) => <div key={id}>{body}</div>)}
    <TicketCardSeats item={ticket} /><output>{useNotesShownElsewhere().join("|")}</output></>;
}

function register(plugin: LensPlugin) {
  const { manifest, error } = promoteManifest(ID, {
    id: ID, name: "Seated", version: "1.0.0", requires: ["lens.action-board"], capabilities: [],
    contributes: { surfaces: [surface("tab", "ticket-tab", { showsNotes: ["Import done: * rows."] }), surface("mark", "ticket-mark"), surface("card", "ticket-card")] },
    activation: ["onSurface:tab"],
  });
  expect(error).toBeNull();
  registerManifestPlugins({ manifests: [{ pluginId: ID, folder: ID, manifest, error: null }], entries: { [ID]: async () => ({ default: plugin }) } as never });
}

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => {
  cleanup();
  setRegisteredExtensionDisabled("lens.action-board", false);
  await unregisterExtension(ID);
  vi.restoreAllMocks();
});

it("gives a plug-in its tab, mark and strip, and takes them back when it is off", async () => {
  register({ activate(ctx) {
    ctx.surfaces.bind("tab", ({ params }) => <p>Tab of {String(params.ticket)} in {String(params.projectId)}</p>);
    ctx.surfaces.bind("mark", () => <i>mark</i>);
    ctx.surfaces.bind("card", ({ params }) => <em>Card of {String(params.itemId)}</em>);
  } });
  render(<Page />);
  expect(await screen.findByText("Tab of T-12 in p")).toBeTruthy();
  expect(screen.getByRole("navigation").textContent).toBe("Importsmark");
  expect(screen.getByText("Card of item-1")).toBeTruthy();
  expect(isNoteShownElsewhere(note("Import done: 12 rows."))).toBe(true);
  expect(isNoteShownElsewhere(note("Import done: 12 rows. And a word"))).toBe(false);
  expect(isNoteShownElsewhere({ ...note("Import done: 12 rows."), auto: true })).toBe(false);
  expect(updateLine({ latestUpdate: note("Import done: 12 rows.") as never })).toBeNull();

  act(() => setRegisteredExtensionDisabled(ID, true));
  expect(document.body.textContent).toBe("");
  expect(updateLine({ latestUpdate: note("Import done: 12 rows.") as never })).toBe("Import done: 12 rows.");
  act(() => setRegisteredExtensionDisabled(ID, false));
  expect(screen.getByRole("navigation").textContent).toBe("Importsmark");
  // What it needs is off: it brings nothing either.
  act(() => setRegisteredExtensionDisabled("lens.action-board", true));
  expect(document.body.textContent).toBe("");
});

it("a plug-in that fails says so in its tab only", async () => {
  register({ activate() { throw new Error("broken on purpose"); } });
  render(<Page />);
  expect(await screen.findByTestId("plugin-gate-error")).toBeTruthy();
  expect(screen.getAllByTestId("plugin-gate-error")).toHaveLength(1);
  expect(screen.getByRole("navigation").textContent).toBe("Imports");
});

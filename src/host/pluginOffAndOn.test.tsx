// @vitest-environment jsdom
// The Lens plugin is missing, switched off and on again while Lens is open, with a file on the screen.
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { closeDesks, desk, later } from "./__tests__/desk";
import { Reader, Ticket } from "./__tests__/commentPages";

const shared = vi.hoisted(() => ({ port: null as unknown }));
vi.mock("@/ports/comments/runtimeCommentsPort", async original => ({
  ...await original<typeof import("@/ports/comments/runtimeCommentsPort")>(), useRuntimeCommentsPort: () => shared.port }));
vi.mock("@/stores/extensions/commentDelivery", () => ({ useProjectCommentDelivery: () => null }));
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPortOptional: () => null, useLayoutOnPress: () => null, useLayoutPort: () => ({ state: { regions: { main: { activeSurfaceId: null } }, surfaces: {} } }) }));
vi.mock("@/stores/session/sessions", () => ({ useSessionStore: () => ({ sessionId: null, activeSessionMeta: null, toolCalls: [] }) }));
afterEach(async () => { cleanup(); await closeDesks(); });
const { createRequire } = await import("node:module");
const { createSharedDiscussions } = createRequire(import.meta.url)("../../electron/sharedDiscussions.cjs");
const { sharedComments } = await import("@/runtime/implementations/sharedComments");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The window's own way to the host: through the main process, with its refusals. */
function windowOf(host: Awaited<ReturnType<typeof desk>>["start"] extends () => infer H ? H : never) {
  let call: ((operation: string, args: unknown[]) => Promise<never>) | undefined;
  const main = createSharedDiscussions({ invoke: async () => ({ profile: "test" }), warn() {}, parts: {}, load: () => ({ localDiscussionsHost: () => host }) });
  const handlers = new Map<string, (...args: never[]) => unknown>();
  main.connect({ on: () => {}, handle: (name: string, run: never) => handlers.set(name, run) }, () => {});
  const ready = main.start();
  call = async (operation, args) => { await ready; return handlers.get("lens:discussions")!({} as never, operation as never, args as never) as never; };
  return createRuntimeCommentsPort(sharedComments({} as never, { operations: Object.keys(host.comments).filter(name => !name.startsWith("subscribe")),
    call, boardChanged() {}, localAgentRepliesOnly: false,
    watch: (subject: never, changed: () => void) => subject === null ? host.comments.subscribeChanges!(changed) : host.comments.subscribeSubject!(subject, changed) } as never));
}

it("asks nobody while the plugin is missing and a file is open, and is there by itself as soon as it is installed", async () => {
  const { nexus, start, connected, file } = await desk({ plugin: false });
  const host = start();
  await waitFor(() => expect(host.pluginRequired()).toBe(true), { timeout: 5000 });
  shared.port = windowOf(host) satisfies CommentsPort;
  const view = render(<Reader path={file} />);
  later(() => view.unmount());
  await sleep(1500);
  nexus.reset();
  // The owner bar asked again after 2, 4, 8 seconds and so on, and every time the plugin was asked too.
  await sleep(7000);
  expect(nexus.calls).toEqual([]);
  nexus.plugins(true);
  await connected(host);
  await waitFor(() => expect(screen.queryByText(/need the Lens plugin/)).toBeNull(), { timeout: 5000 });
}, 30_000);

it("says quietly that comments are off when the plugin is switched off, keeps what is shown, and goes on when it is back", async () => {
  const { nexus, start, connected, onTicket } = await desk();
  const host = start();
  await connected(host);
  await host.comments.openWithEntry!(onTicket(), {}, { requestId: crypto.randomUUID(), body: "Is this right?" });
  shared.port = windowOf(host);
  const view = render(<Ticket />);
  later(() => view.unmount());
  await screen.findByText("Is this right?");
  nexus.plugins(false);
  await waitFor(() => expect(host.visit()).toBeNull(), { timeout: 5000 });
  expect((await screen.findAllByText(/need the Lens plugin/)).length).toBeGreaterThan(0);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Is this right?")).toBeTruthy();
  await sleep(1000);
  nexus.reset();
  await sleep(4000);
  expect(nexus.calls).toEqual([]);
  nexus.plugins(true);
  await connected(host);
  await waitFor(() => expect(screen.queryByText(/need the Lens plugin/)).toBeNull(), { timeout: 5000 });
  expect(screen.getByText("Is this right?")).toBeTruthy();
}, 30_000);

// @vitest-environment jsdom
// The channel header beside the title: a status dot (word on hover), one
// members button (avatar stack, collapsing to the count), and its menu with
// a Remove per member and Add member. Add and remove open the existing
// member dialogs, so the Nexus calls are the ones they always made.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as frames from "@/ui/design/patterns/frames";
import { makeConversationHeaderRightControls } from "./ChannelMembersHeader";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { makeFramedConversation } from "../laneHeader";
import type { NexusUi } from "../runtime";

afterEach(async () => {
  cleanup();
  // Radix schedules return focus after its scope unmounts.
  await new Promise(resolve => setTimeout(resolve, 0));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MEMBERS = [
  { agentId: "a1", name: "integrator", sessionId: "s_1", agent: "claude", role: null, presence: "online", currentWork: null },
  { agentId: "a2", name: "lookout", sessionId: "s_2", agent: "codex", role: null, presence: "online", currentWork: null },
];

function fakeUi(threadMembers: string[], lastAt: number | null = Date.now()) {
  let snapshot = {
    status: { connected: true, gatewayUrl: "http://g", writeAuthenticated: true },
    sourceEpoch: 1, rosterEpoch: 1, errors: {} as Record<string, string>,
    threads: [{ name: "core-leads", members: threadMembers, lastAt }],
    members: MEMBERS,
  };
  const listeners = new Set<() => void>();
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, refresh: vi.fn(async () => {}) },
    switchGateway: (gatewayUrl: string) => {
      const epoch = snapshot.sourceEpoch + 1;
      snapshot = { ...snapshot, status: { ...snapshot.status, gatewayUrl }, sourceEpoch: epoch, rosterEpoch: epoch };
      for (const listener of listeners) listener();
    },
    channelRoster: vi.fn(async () => MEMBERS),
    laneSourceCurrent: () => true,
    sessionStream: { subscribe: () => () => {} },
    ctx: {},
    addThreadMember: vi.fn(async () => {}),
    removeThreadMember: vi.fn(async () => {}),
  };
  return ui;
}

function renderHeader(ui: ReturnType<typeof fakeUi>) {
  const Header = makeConversationHeaderRightControls(ui as unknown as NexusUi);
  return render(
    <Header active pane={{ active: true, params: { mode: "thread", target: "core-leads" } } as never} updateParams={() => {}} />,
  );
}

function openMembers(count: number) {
  const inlineTrigger = screen.queryByRole("button", { name: `Members (${count})` });
  if (inlineTrigger) {
    fireEvent.keyDown(inlineTrigger, { key: "ArrowDown" });
    return screen.getByRole("menu");
  }
  // B-130: in framed channel headers, Members folds into the ⋯ More menu.
  const more = screen.getByRole("button", { name: /More for core-leads/i });
  fireEvent.keyDown(more, { key: "ArrowDown" });
  const subTrigger = screen.getByRole("menuitem", { name: "Members" });
  fireEvent.keyDown(subTrigger, { key: "ArrowRight" });
  const menus = screen.getAllByRole("menu");
  return menus[menus.length - 1]!;
}

describe("channel header", () => {
  it("is one line: a status dot with its word on hover, then one members button", () => {
    renderHeader(fakeUi(["principal", "integrator"]));
    const status = screen.getByRole("img", { name: "Active in the last day" });
    expect(status.getAttribute("title")).toBe("active");
    expect(status.textContent).toBe("");
    const members = screen.getByRole("button", { name: "Members (2)" });
    expect(members.getAttribute("title")).toBe("principal, integrator");
    expect(screen.queryByRole("button", { name: /Add member|Remove member/ })).toBeNull();
    expect(document.querySelector("[data-nxw-topic]")).toBeNull();
  });

  it("shows three avatars, then +N", () => {
    renderHeader(fakeUi(["principal", "integrator", "lookout", "relayer", "helper"]));
    const avatars = document.querySelector("[data-nxw-avatars]")!;
    expect(avatars.querySelectorAll(".nxw-hdr-avatar")).toHaveLength(3);
    expect(avatars.textContent).toContain("+2");
    expect(document.querySelector("[data-nxw-count]")?.textContent).toBe("5");
  });

  it("collapses to the count alone when the header is tight", () => {
    const css = readFileSync(resolve(process.cwd(), "plugins/lens.nexus/ui/nexus.css"), "utf8");
    const start = css.indexOf("@container lens-header-right-zone (width < 9rem) {");
    expect(start).toBeGreaterThan(-1);
    const tight = css.slice(start, css.indexOf("\n}", start));
    expect(tight).toMatch(/\.nxw-hdr-avatars \{ display: none; \}/);
    expect(tight).toMatch(/\.nxw-hdr-count \{ display: inline; \}/);
    // The count is its own element beside the avatars, so hiding them leaves it.
    renderHeader(fakeUi(["principal", "integrator", "lookout", "relayer"]));
    const button = screen.getByRole("button", { name: "Members (4)" });
    const count = within(button).getByText("4");
    expect(count.closest("[data-nxw-avatars]")).toBeNull();
  });

  it("lists members in one menu: Remove opens the remove dialog with that member chosen", async () => {
    const ui = fakeUi(["principal", "integrator"]);
    renderHeader(ui);
    const menu = openMembers(2);
    expect(within(menu).getByRole("menuitem", { name: "Remove principal" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove integrator" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove members" });
    expect(within(dialog).getByRole("option", { name: "integrator" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove members" }));
    await waitFor(() => expect(ui.removeThreadMember).toHaveBeenCalledWith("core-leads", "integrator", { gatewayUrl: "http://g", sourceEpoch: 1 }));
    expect(ui.removeThreadMember).toHaveBeenCalledTimes(1);
  });

  it("adds a member from the same menu through the add dialog", async () => {
    const ui = fakeUi(["principal", "integrator"]);
    renderHeader(ui);
    fireEvent.click(within(openMembers(2)).getByRole("menuitem", { name: "Add member" }));
    const dialog = await screen.findByRole("dialog", { name: "Add members" });
    fireEvent.click(within(dialog).getByRole("option", { name: "lookout" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add members" }));
    await waitFor(() => expect(ui.addThreadMember).toHaveBeenCalledWith("core-leads", "lookout", { gatewayUrl: "http://g", sourceEpoch: 1 }));
  });

  it.each([360, 300])("keeps the roster and membership actions in More at %i px", async (width) => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const measure = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const rect = measure.call(this);
      return this.hasAttribute("data-surface-frame-row") ? { ...rect, width } : rect;
    });
    const ui = fakeUi(["principal", "integrator"]);
    const nexusUi = ui as unknown as NexusUi;
    const Channel = makeFramedConversation(nexusUi, () => null);
    render(
      <SurfaceFrame frameKey="thread" placement="split" title="Channel"
        policy={() => ({ placement: "split", title: "Channel", handlers: {} })}>
        <Channel params={{ mode: "thread", target: "core-leads" }} active updateParams={() => {}} />
      </SurfaceFrame>,
    );
    const openRoster = () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "More for core-leads" }), { key: "ArrowDown" });
      const members = screen.getByRole("menuitem", { name: "Members" });
      expect(members.getAttribute("aria-disabled")).not.toBe("true");
      fireEvent.keyDown(members, { key: "ArrowRight" });
    };
    openRoster();
    const add = screen.getByRole("menuitem", { name: "Add member" });
    add.focus();
    fireEvent.keyDown(add, { key: "Enter" });
    const addDialog = await screen.findByRole("dialog", { name: "Add members" });
    await waitFor(() => expect(addDialog.contains(document.activeElement)).toBe(true));
    const more = document.querySelector<HTMLButtonElement>('[data-frame-action="more"]')!;
    more.focus();
    expect(addDialog.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(addDialog).getByRole("option", { name: "lookout" }));
    const confirm = within(addDialog).getByRole("button", { name: "Add members" });
    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(document.activeElement).toBe(within(addDialog).getByRole("button", { name: "Close" }));
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(within(addDialog).getByRole("button", { name: "Add members" }));
    await waitFor(() => expect(ui.addThreadMember).toHaveBeenCalledWith("core-leads", "lookout", { gatewayUrl: "http://g", sourceEpoch: 1 }));
    await waitFor(() => expect(document.activeElement).toBe(more));

    openRoster();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove integrator" }));
    const removeDialog = await screen.findByRole("dialog", { name: "Remove members" });
    expect(within(removeDialog).getByRole("option", { name: "integrator" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(removeDialog).getByRole("button", { name: "Remove members" }));
    await waitFor(() => expect(ui.removeThreadMember).toHaveBeenCalledWith("core-leads", "integrator", { gatewayUrl: "http://g", sourceEpoch: 1 }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("marks a quiet channel with a muted dot, and an empty one with a 0 count", () => {
    renderHeader(fakeUi([], null));
    expect(screen.getByRole("img", { name: "Quiet for a day or more" }).getAttribute("title")).toBe("quiet");
    expect(within(screen.getByRole("button", { name: "Members (0)" })).getByText("0")).toBeTruthy();
  });
});

function renderLinkedChannel(ui: ReturnType<typeof fakeUi>, gatewayUrl: string, bindingGateway = gatewayUrl) {
  const Channel = makeFramedConversation(ui as unknown as NexusUi, () => null);
  const params = { mode: "thread", target: "core-leads", gatewayUrl };
  const chatBinding = { resolverId: "lens.nexus.conversation", target: { ...params, gatewayUrl: bindingGateway } };
  render(<SurfaceFrame frameKey="linked" placement="split" title="Channel"
    policy={() => ({ placement: "split", title: "Channel", handlers: {} })}>
    <Channel params={params} chatBinding={chatBinding} active updateParams={() => {}} />
  </SurfaceFrame>);
}

it.each([
  ["http://other", "http://other"],
  ["http://g", "http://other"],
])("withholds Members on a linked channel whose source or binding disagrees (%s, %s)", (gateway, binding) => {
  const ui = fakeUi(["namesake-member"]);
  renderLinkedChannel(ui, gateway, binding);
  expect(screen.queryByRole("button", { name: /Members/ })).toBeNull();
  expect(screen.queryByTitle("namesake-member")).toBeNull();
});

it("adds a registered member on the linked channel's matching Gateway", async () => {
  const ui = fakeUi(["integrator"]);
  renderLinkedChannel(ui, "http://g");
  fireEvent.click(within(openMembers(1)).getByRole("menuitem", { name: "Add member" }));
  const dialog = await screen.findByRole("dialog", { name: "Add members" });
  fireEvent.click(await within(dialog).findByRole("option", { name: "lookout" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Add members" }));
  await waitFor(() => expect(ui.addThreadMember).toHaveBeenCalledWith("core-leads", "lookout", {
    gatewayUrl: "http://g", sourceEpoch: 1,
  }));
  expect(ui.channelRoster).toHaveBeenCalledWith("http://g");
});

it.each(["Remove integrator", "Add member"])("retires the linked channel %s dialog on a source switch", async (action) => {
  const ui = fakeUi(["integrator"]);
  renderLinkedChannel(ui, "http://g");
  fireEvent.click(within(openMembers(1)).getByRole("menuitem", { name: action }));
  await screen.findByRole("dialog");
  if (action === "Add member") expect(ui.channelRoster).toHaveBeenCalledWith("http://g");
  act(() => { ui.switchGateway("http://other"); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: /Members/ })).toBeNull();
  act(() => { ui.switchGateway("http://g"); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(ui.addThreadMember).not.toHaveBeenCalled();
  expect(ui.removeThreadMember).not.toHaveBeenCalled();
});

async function openAdd(count: number) {
  fireEvent.click(within(openMembers(count)).getByRole("menuitem", { name: "Add member" }));
  return screen.findByRole("dialog", { name: "Add members" });
}

it("waits for this opening's roster before selecting or submitting Add on the same channel", async () => {
  const ui = fakeUi(["integrator"]);
  let finishRead!: (rows: typeof MEMBERS) => void;
  const secondRead = new Promise<typeof MEMBERS>(resolve => { finishRead = resolve; });
  ui.channelRoster.mockResolvedValueOnce(MEMBERS).mockReturnValueOnce(secondRead);
  renderLinkedChannel(ui, "http://g");
  const first = await openAdd(1);
  fireEvent.click(await within(first).findByRole("option", { name: "lookout" }));
  fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));

  const second = await openAdd(1);
  const stale = within(second).queryByRole("option", { name: "lookout" });
  if (stale) fireEvent.click(stale);
  fireEvent.submit(second);
  expect(ui.addThreadMember).not.toHaveBeenCalled();
  expect(stale).toBeNull();
  expect(within(second).getByRole("button", { name: "Add members" }).hasAttribute("disabled")).toBe(true);

  await act(async () => { finishRead([{ ...MEMBERS[1], name: "mei" }]); });
  expect(within(second).queryByRole("option", { name: "lookout" })).toBeNull();
  fireEvent.click(within(second).getByRole("option", { name: "mei" }));
  fireEvent.click(within(second).getByRole("button", { name: "Add members" }));
  expect(ui.addThreadMember).toHaveBeenCalledExactlyOnceWith("core-leads", "mei", {
    gatewayUrl: "http://g", sourceEpoch: 1,
  });
});

it("retiring an Add dialog stops the rest of its batch and preserves the reopened dialog", async () => {
  const ui = fakeUi([]);
  let finishWrite!: () => void;
  ui.addThreadMember.mockReturnValueOnce(new Promise<void>(resolve => { finishWrite = resolve; }));
  renderLinkedChannel(ui, "http://g");
  const first = await openAdd(0);
  fireEvent.click(await within(first).findByRole("option", { name: "integrator" }));
  fireEvent.click(within(first).getByRole("option", { name: "lookout" }));
  fireEvent.click(within(first).getByRole("button", { name: "Add members" }));
  expect(ui.addThreadMember).toHaveBeenCalledTimes(1);
  fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));

  const second = await openAdd(0);
  await act(async () => { finishWrite(); });
  expect(ui.addThreadMember).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog", { name: "Add members" })).toBe(second);
});

it("rejects a submit callback captured from the cancelled Add dialog", async () => {
  const modal = vi.spyOn(frames, "ModalDialog");
  const ui = fakeUi(["integrator"]);
  renderLinkedChannel(ui, "http://g");
  const first = await openAdd(1);
  fireEvent.click(await within(first).findByRole("option", { name: "lookout" }));
  const submit = modal.mock.lastCall![0].formProps!.onSubmit!;
  fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
  const second = await openAdd(1);

  fireEvent.submit(first);
  act(() => submit({ preventDefault() {} } as React.FormEvent<HTMLFormElement>));
  expect(ui.addThreadMember).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Add members" })).toBe(second);
});

it("clears and closes member search on Escape without closing the modal and explains an empty add list", async () => {
  const ui = fakeUi(["integrator", "lookout"]);
  renderLinkedChannel(ui, "http://g");
  const dialog = await openAdd(2);

  expect(await within(dialog).findByText("Everyone is already in this channel.")).toBeTruthy();
  expect(within(dialog).queryByText(/No people match/)).toBeNull();

  const searchToggle = within(dialog).getByRole("button", { name: "Search people" });
  fireEvent.click(searchToggle);
  const searchInput = within(dialog).getByRole("textbox", { name: "Search people" }) as HTMLInputElement;
  searchInput.focus();
  fireEvent.change(searchInput, { target: { value: "nobody" } });
  expect(within(dialog).getByText("No people match “nobody”.")).toBeTruthy();

  // Composing Escape must keep the search query, input focus, and modal open.
  fireEvent.keyDown(searchInput, { key: "Escape", isComposing: true });
  fireEvent.keyDown(searchInput, { key: "Escape", keyCode: 229 });
  expect(screen.getByRole("dialog", { name: "Add members" })).toBe(dialog);
  expect(searchInput.value).toBe("nobody");
  expect(document.activeElement).toBe(searchInput);

  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "Add members" })).toBe(dialog);
  expect(searchInput.value).toBe("");

  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect(screen.getByRole("dialog", { name: "Add members" })).toBe(dialog);
  expect(within(dialog).queryByRole("textbox", { name: "Search people" })).toBeNull();
  expect(document.activeElement).toBe(searchToggle);
});

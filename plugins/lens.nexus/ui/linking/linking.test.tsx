// @vitest-environment jsdom
// Pairing a phone, inviting and joining, each from its first press to its end.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DevicesStore, notifyDevicesChanged, setDevicesStoreForTest, DEVICES_CHANGED } from "../devicesStore";
import { MachinesDevicesDeco } from "../MachinesDevicesDeco";
import { PeerLinksStore, setPeerLinksStoreForTest } from "../peerLinksStore";
import type { NexusUi } from "../runtime";

vi.mock("@/ui/design/primitives/display/LineFigure", () => ({ LineFigure: () => null }));

type Answers = Record<string, (args: Record<string, unknown>) => unknown>;
const cleanups: Array<() => void> = [];
const DAY = 86_400_000;
const REACHED = { enabled: true, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io", publicUrl: "https://mill.node.egregorelabs.io", pairing: { ready: true, relayBlind: true } };
const CLOSED = { enabled: false, carrierMode: "relay", relayUrl: "https://node.egregorelabs.io", publicUrl: null, pairing: { ready: false, relayBlind: false } };
const KEEPER = "a_keeper";

/** The page with a Nexus that says what `facts` says, and tells when it changed. */
async function open(step: RegExp | null, { remote = REACHED, answers = {}, links = [] }: { remote?: object; answers?: Answers; links?: object[] } = {}) {
  const facts = { remote: remote as Record<string, unknown>, enrollments: [] as object[], links };
  const invoke = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => answers[cmd]?.(args) ?? { ok: true });
  const snapshot = {
    loading: false, gatewayOffline: false, status: { connected: true, gatewayUrl: "http://127.0.0.1:4100", writeAuthenticated: true },
    members: [
      { name: "keeper", kind: "agent", agent: "claude", agentId: KEEPER, sessionId: "s1", presence: "online" },
      { name: "miller", kind: "agent", agent: "codex", agentId: "a_miller", sessionId: "s2", presence: "online" },
    ],
    runtimes: [], threads: [], avatars: new Map(), sourceEpoch: 1,
  };
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke }, nav: { openSurface: vi.fn() } },
    identityName: () => "Harbour master", openConversation: vi.fn(), needsFirstBoot: () => false, showFirstBootWizard: () => false,
    onIdentityChange: () => () => {}, archivedThreadNames: () => new Set<string>(),
  } as unknown as NexusUi;
  setDevicesStoreForTest(ui, new DevicesStore({
    readDevices: async () => ({
      overview: { nodeId: "n", keyEpoch: 1, signingFingerprint: "", publicKeySpkiB64: "", remoteAccess: { policyRevision: 1, updatedAt: 1, ...facts.remote }, devices: [], enrollments: facts.enrollments },
      ownerAuth: null,
    }) as never,
    subscribeInvalidation: (listener) => {
      window.addEventListener(DEVICES_CHANGED, listener);
      return () => window.removeEventListener(DEVICES_CHANGED, listener);
    },
  }));
  setPeerLinksStoreForTest(ui, new PeerLinksStore({
    readLinksAndInvites: async () => ({ localNode: "mill", localNexusVersion: null, fingerprint: null, links: facts.links, invites: [] }) as never,
    readLinkDetail: async () => ({ sharedThreads: [] }) as never,
    subscribeInvalidation: () => () => {},
  }));
  cleanups.push(() => { setDevicesStoreForTest(ui, null); setPeerLinksStoreForTest(ui, null); });
  await act(async () => { render(<MachinesDevicesDeco ui={ui} />); });
  if (step) {
    await press("Add");
    await press(step);
  }
  const change = (next: Partial<typeof facts>) => act(async () => { Object.assign(facts, next); notifyDevicesChanged(); });
  return { invoke, change, called: (cmd: string) => invoke.mock.calls.filter(([name]) => name === cmd).map(([, args]) => args) };
}
const sheet = () => within(screen.getByTestId("reach-sheet"));
const press = (name: string | RegExp) => act(async () => {
  const place = screen.queryByTestId("reach-sheet") ? sheet() : screen;
  fireEvent.click(place.getByRole("button", { name }));
});
const type = (label: string, value: string) => fireEvent.change(sheet().getByLabelText(label), { target: { value } });
const words = () => screen.getByTestId("reach-sheet").textContent!;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  while (cleanups.length) cleanups.pop()!();
});

const PHONE = /Pair a phone or browser/;
let codes = 0;
const code = (lasts = 600_000) => () => ({
  enrollmentId: `e${++codes}`, pairingCode: "KX4T92HM", confirmationCode: "482107", expiresAt: Date.now() + lasts, createdAt: Date.now(), qrPayload: { publicUrl: null },
});
const phone = () => ({ enrollmentId: `e${codes}`, status: "claimed", label: "Pocket Phone", confirmationCode: "482107", deviceKind: "phone", createdAt: Date.now(), claimedAt: Date.now() });

it("pairs a phone in one panel: the code is there at once, the phone shows up by itself, the number is compared, done", async () => {
  const { change, called } = await open(PHONE, { answers: {
    device_issue_enrollment: code(),
    device_approve_enrollment: () => ({ ok: true, device: { deviceId: "d1", label: "Pocket Phone", scopes: ["read"] }, grants: ["read"] }),
  } });
  const picture = sheet().getByRole("img", { name: "Pairing code for your phone" });
  expect(picture.getAttribute("data-qr-value")).toBe("https://mill.node.egregorelabs.io/login?mode=device&pair=KX4T92HM");
  await press("Use a code instead");
  expect(words()).toContain("mill.node.egregorelabs.io/login");
  expect((sheet().getByLabelText("Pairing code") as HTMLTextAreaElement).value).toBe("KX4T92HM");

  await change({ enrollments: [phone()] });
  expect(sheet().getByRole("heading", { name: "Does your phone show this number?" })).toBeTruthy();
  expect(screen.getByTestId("reach-pair-number").textContent).toBe("482 107");
  fireEvent.click(sheet().getByLabelText(/Message your agents/));
  await press("Same number, let it in");
  expect(called("device_approve_enrollment")).toHaveLength(1);
  expect(JSON.stringify(called("device_update_grants"))).toContain('["read"]');
  await change({ enrollments: [] });
  expect(sheet().getByRole("heading", { name: "Pocket Phone is connected" })).toBeTruthy();
  expect(words()).toContain("It can see your agents.");
  expect(called("device_issue_enrollment")).toHaveLength(1);
});

it("refuses a phone with another number, and starts again with a new code", async () => {
  const { change, called } = await open(PHONE, { answers: { device_issue_enrollment: code() } });
  await change({ enrollments: [phone()] });
  await press("Different number");
  expect(called("device_refuse_enrollment")).toHaveLength(1);
  await change({ enrollments: [] });
  expect(sheet().getByRole("heading", { name: "It was not let in" })).toBeTruthy();
  await press("Make a new code");
  expect(called("device_issue_enrollment")).toHaveLength(2);
  expect(sheet().getByRole("img", { name: "Pairing code for your phone" })).toBeTruthy();
});

it("says when a code has expired", async () => {
  await open(PHONE, { answers: { device_issue_enrollment: code(30) } });
  await waitFor(() => expect(sheet().getByRole("heading", { name: "The code has expired" })).toBeTruthy());
});

it("connects to the relay only after its notice and a press, then goes on by itself", async () => {
  const { change, called } = await open(PHONE, { remote: CLOSED, answers: { device_issue_enrollment: code() } });
  expect(sheet().getByRole("heading", { name: "This goes through the Egregore relay" })).toBeTruthy();
  expect(words()).toContain("We do not read your data");
  expect(words()).not.toMatch(/cannot read/i);
  expect(called("remote_access_update")).toEqual([]);
  await press("Continue");
  expect(called("remote_access_update")).toEqual([expect.objectContaining({ enabled: true, carrierMode: "relay", relayConsentAccepted: true })]);
  await change({ remote: { ...CLOSED, enabled: true, tunnelStatus: { state: "connecting", lastError: null } } });
  expect(words()).toContain("Connecting to Egregore relay");
  expect(called("device_issue_enrollment")).toEqual([]);
  await change({ remote: REACHED });
  expect(sheet().getByRole("img", { name: "Pairing code for your phone" })).toBeTruthy();
});

it("says in words when the way in could not be opened, never with what stood in the answer", async () => {
  await open(PHONE, { remote: CLOSED, answers: { remote_access_update: () => { throw new Error("3 validation errors for Result nodeId Field required [type=missing, input_value={'enabled': True}, input_type=dict]"); } } });
  await press("Continue");
  expect(sheet().getByRole("alert").textContent).toBe("The way in could not be opened. Try again.");
});

it("gives no code where phones cannot be paired safely", async () => {
  const { called } = await open(PHONE, { remote: { ...REACHED, pairing: { ready: false, relayBlind: false }, tunnelStatus: { state: "connected", lastError: null } } });
  expect(sheet().getByRole("alert").textContent).toContain("cannot pair phones safely this way yet");
  expect(called("device_issue_enrollment")).toEqual([]);
});

const SOMEBODY = /Invite someone else/;
const invitation = (args: Record<string, unknown>) => ({
  invite: { inviteId: "i1", mode: args.mode, expiresAt: Date.now() + DAY }, token: "raw", inviteCode: "nxinvite_only-once",
});

it("invites with the chosen time, name and agents, and shows the code only once", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  cleanups.push(() => vi.unstubAllGlobals());
  const { called } = await open(SOMEBODY, { answers: { link_invite_create: invitation } });
  expect(sheet().getByRole("button", { name: /Nobody yet/ }).getAttribute("aria-pressed")).toBe("true");
  type("Name of the computer, if you know it", "Pilot Boat 2");
  await press("1 hour");
  await press(/Chosen agents/);
  // Nobody chosen is not everybody.
  expect((sheet().getByRole("button", { name: "Create invitation" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(sheet().getByLabelText("keeper"));
  await press("Create invitation");
  expect(called("link_invite_create")).toEqual([expect.objectContaining({
    node: "pilot-boat-2", mode: "talk", expiresInMs: 3_600_000, ownerName: "Harbour master", visibility: KEEPER,
  })]);
  await press("Copy code");
  expect(writeText).toHaveBeenCalledWith("nxinvite_only-once");
  await press("Done");
  expect(document.body.innerHTML).not.toContain("only-once");
  expect(JSON.stringify({ ...localStorage })).not.toContain("only-once");
});

it("shows nobody unless something else is chosen, and one's own computer everything", async () => {
  const other = await open(SOMEBODY, { answers: { link_invite_create: invitation } });
  await press("Create invitation");
  expect(other.called("link_invite_create")[0]).toMatchObject({ visibility: "none", expiresInMs: DAY });
  cleanup();
  const own = await open(/Link another of your computers/, { answers: { link_invite_create: invitation } });
  expect(words()).toContain("Your computers see all agents of each other.");
  await press("Create invitation");
  expect(own.called("link_invite_create")[0]).toMatchObject({ mode: "owner" });
  expect(own.called("link_invite_create")[0]).not.toHaveProperty("visibility");
});

it("takes an invitation without a code back and asks for an address; says when that did not work", async () => {
  let offline = true;
  const { called } = await open(SOMEBODY, { answers: {
    link_invite_create: (args) => ({ ...invitation(args), ...(args.publicUrl ? {} : { inviteCode: null }) }),
    link_invite_revoke: () => { if (offline) throw new Error("offline"); return { ok: true }; },
  } });
  await press("Create invitation");
  expect(sheet().getByRole("alert").textContent).toContain("may still be active");
  // Without an address the next one would have no code either.
  expect((sheet().getByRole("button", { name: "Create invitation" }) as HTMLButtonElement).disabled).toBe(true);
  offline = false;
  type("Address the other computer can reach", "https://harbour.example");
  await press("Create invitation");
  expect(called("link_invite_create").at(-1)).toMatchObject({ publicUrl: "https://harbour.example" });
  expect((sheet().getByLabelText("Invitation code") as HTMLTextAreaElement).value).toBe("nxinvite_only-once");
  cleanup();
  await open(SOMEBODY, { answers: { link_invite_create: (args) => ({ ...invitation(args), inviteCode: null }) } });
  await press("Create invitation");
  expect(sheet().getByRole("alert").textContent).toContain("No invitation was made");
});

const JOIN = /Join with an invitation/;
const inviteCode = (more: object = {}) => `nxinvite_${btoa(JSON.stringify({
  v: 1, node: "pilot-boat", url: "wss://node.egregorelabs.io/peer", token: "secret-one-secret-one", mode: "talk", owner: "Pilot", expiresAt: Date.now() + DAY, ...more,
})).replace(/=+$/, "")}`;

it("shows an invitation before anything is connected, and shares nobody unless chosen", async () => {
  const { called } = await open(JOIN);
  type("Invitation code", inviteCode());
  await press("Look at it");
  expect(called("link_accept")).toEqual([]);
  expect(sheet().getByRole("heading", { name: "Join pilot-boat?" })).toBeTruthy();
  for (const said of ["Pilot", "Somebody else’s", "This goes through the Egregore relay", "We do not read your data"]) expect(words()).toContain(said);
  await press("Join");
  expect(called("link_accept")).toEqual([expect.objectContaining({ visibility: "none" })]);
  expect(screen.getByTestId("reach-notice").textContent).toContain("Computer linked.");
});

it("does not speak of the relay where the invitation does not lead through it, and joins one's own computer whole", async () => {
  const { called } = await open(JOIN);
  type("Invitation code", inviteCode({ url: "https://notnode.egregorelabs.io.example", mode: "owner" }));
  await press("Look at it");
  expect(words()).not.toContain("Egregore relay");
  expect(words()).toContain("Join only if this one is yours.");
  await press("Join");
  expect(called("link_accept")[0]).not.toHaveProperty("visibility");
});

it("keeps the code when joining did not work, and never repeats it", async () => {
  let refuse = "refused";
  const { called } = await open(JOIN, { answers: { link_accept: (args) => { if (refuse) throw new Error(`${refuse} ${JSON.stringify(args)}`); return { ok: true }; } } });
  const pasted = inviteCode();
  type("Invitation code", pasted);
  await press("Look at it");
  await press("Join");
  expect(sheet().getByRole("alert").textContent).toContain("was not linked");
  expect(document.body.textContent).not.toContain(pasted.slice(9, 40));
  // A Nexus that cannot limit it is never made to show everybody in silence.
  refuse = "Unrecognized key(s) in object: 'visibility'";
  await press("Join");
  expect(sheet().getByRole("alert").textContent).toContain("cannot limit who is seen yet");
  refuse = "";
  await press("Join");
  expect(called("link_accept")).toHaveLength(3);
  expect(screen.queryByTestId("reach-sheet")).toBeNull();
});

it("says what a broken or expired code is before a press can link it", async () => {
  await open(JOIN);
  type("Invitation code", "nxinvite_broken");
  await press("Look at it");
  expect(sheet().getByRole("alert").textContent).toContain("not a complete invite");
  type("Invitation code", inviteCode({ expiresAt: Date.now() - 1 }));
  await press("Look at it");
  expect(sheet().getByRole("alert").textContent).toContain("has expired");
});

it("says before the press that a direct token shows all agents, and never repeats the token", async () => {
  await open(JOIN, { answers: { link_upsert: (args) => { throw new Error(`refused: ${JSON.stringify(args)}`); } } });
  await press("Direct token");
  expect(words()).toContain("the other computer sees all your agents by name and can message them");
  type("Computer name", "mill");
  type("Address", "https://mill.example");
  type("Token", "plain-secret-one");
  expect(words()).not.toContain("Egregore relay");
  type("Address", "wss://harbour.node.egregorelabs.io/peer");
  expect(words()).toContain("This goes through the Egregore relay");
  expect(words()).toContain("We do not read your data");
  await press("Link computer");
  expect(screen.getByTestId("reach-notice").textContent).toContain("was not linked");
  expect(document.body.textContent).not.toContain("secret-one");
});

const linked = (agentIds: string[]) => ({
  node: "pilot-boat", direction: "inbound", mode: "talk", generation: 1, status: "connected", rosterSynced: true, rosterRevision: 1, remoteAgentCount: 0,
  createdAt: 1, updatedAt: 1, visibility: { mode: "selected", agentIds },
});
const detailOf = async (options: Parameters<typeof open>[1]) => {
  const page = await open(null, options);
  await press("Cards");
  await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: /pilot-boat/ })[0]!); });
  return { ...page, detail: within(screen.getByTestId("reach-detail-machine")) };
};

it("never gives back what was just taken away, however quick the presses are", async () => {
  // Every answer waits, and the page still shows what Nexus said at first.
  const waiting: Array<() => void> = [];
  const { called, detail } = await detailOf({ links: [linked([KEEPER, "a_miller"])], answers: {
    link_visibility_set: () => new Promise((done) => waiting.push(() => done({ ok: true }))),
  } });
  fireEvent.click(detail.getByLabelText("miller"));
  fireEvent.click(detail.getByLabelText("keeper"));
  const answer = () => act(async () => { waiting.shift()?.(); for (let i = 0; i < 10; i += 1) await Promise.resolve(); });
  await answer();
  await answer();
  expect(called("link_visibility_set").map((args) => args!.visibility)).toEqual([KEEPER, "none"]);
  expect((detail.getByLabelText("keeper") as HTMLInputElement).checked).toBe(false);
  expect((detail.getByLabelText("miller") as HTMLInputElement).checked).toBe(false);
});

it("shows again what Nexus has when a choice could not be saved", async () => {
  const { detail } = await detailOf({ links: [linked([KEEPER])], answers: { link_visibility_set: () => { throw new Error("offline"); } } });
  await act(async () => { fireEvent.click(detail.getByLabelText("keeper")); });
  expect((detail.getByLabelText("keeper") as HTMLInputElement).checked).toBe(true);
  expect(screen.getByTestId("reach-notice").getAttribute("data-tone")).toBe("error");
});

it("changes later who a linked computer sees, narrows it at once, and asks before the link is removed", async () => {
  const { called, detail } = await detailOf({ links: [linked([KEEPER])] });
  expect((detail.getByLabelText("keeper") as HTMLInputElement).checked).toBe(true);
  await act(async () => { fireEvent.click(detail.getByLabelText("miller")); });
  await act(async () => { fireEvent.click(detail.getByLabelText("keeper")); });
  expect(called("link_visibility_set").map((args) => args!.visibility)).toEqual([`${KEEPER},a_miller`, "a_miller"]);
  await act(async () => { fireEvent.click(detail.getByRole("button", { name: "Remove link" })); });
  expect(called("link_remove")).toEqual([]);
  await act(async () => { fireEvent.click(detail.getByRole("button", { name: "Yes, remove the link" })); });
  expect(called("link_remove")).toHaveLength(1);
});

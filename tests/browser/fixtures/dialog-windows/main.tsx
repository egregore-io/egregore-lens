// Real windows of Lens over a made-up conversation, one at a time. No application, backend or network.
// `?open=<name>` chooses the window, `?mode=light` and `?theme=void` the look.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/app/mobile.css";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import "@/ui/extensions/projects-dashboard/threadCollections.css";
import "@/ui/extensions/projects-dashboard/roles/roles.css";
import "@/ui/features/app-pages/frame/pageFrame.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import "../../../../plugins/lens.nexus/ui/loops.css";
import "../../../../plugins/lens.nexus/ui/jobs.css";
import { useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ConfirmDialog, PromptDialog } from "@/ui/design/patterns";
import { SettingsLookContext } from "@/ui/design/patterns/settingRows/settingsLook";
import { CommitPreview } from "@/ui/extensions/project-wiki/CommitPreview";
import { DocumentContents } from "@/ui/extensions/project-wiki/DocumentContents";
import { NerveSectionDialog } from "@/ui/extensions/project-wiki/NerveSectionDialog";
import { ProjectPageCreateDialog } from "@/ui/extensions/project-wiki/ProjectPageCreateDialog";
import "@/ui/extensions/project-wiki/nerve-home.css";
import "@/ui/extensions/project-wiki/ProjectCommits.css";
import { SwitchDialog } from "@/ui/extensions/projects-dashboard/roles/RolesAgents";
import { ThreadCollections } from "@/ui/extensions/projects-dashboard/ThreadCollections";
import { TicketCloseDialog } from "@/ui/features/tickets/TicketCloseControls";
import { AgentAccountSwitch } from "../../../../plugins/lens.nexus/ui/AgentAccountSwitch";
import { IdentityConfirm } from "../../../../plugins/lens.nexus/ui/ScriptIdentity";
import { NewChannelModal } from "../../../../plugins/lens.nexus/ui/components/NewChannelModal";
import { Wizard } from "../../../../plugins/lens.nexus/ui/components/Wizard";
import { ConfirmDialog as ProfileConfirm } from "../../../../plugins/lens.nexus/ui/components/profile/ProfileParts";
import { WhoGroup } from "../../../../plugins/lens.nexus/ui/toolShelf/ShelfParts";
import decoTheme from "../../../../src-tauri/src-python/lens/domains/themes/bundled/obsidian-deco/theme.css?raw";

const query = new URLSearchParams(location.search);
const root = document.documentElement;
root.dataset.theme = query.get("mode") ?? "dark";
root.dataset.surface = "matte";
if (query.get("theme") !== "void") {
  root.dataset.lensTheme = "obsidian-deco";
  document.head.append(Object.assign(document.createElement("style"), { textContent: `@layer lens-theme {${decoTheme}}` }));
}
if (innerWidth < 600) {
  root.dataset.lensPhone = "";
  root.dataset.lensMobile = "";
}

const note = (text: string) => { document.body.dataset.said = text; };
const usage = (percentLeft: number) => ({ windows: [{ label: "Week", weekly: true, percentLeft, resetsAt: "2030-01-01T00:00:00Z" }], observedAt: "2029-12-30T00:00:00Z", stale: false });
const account = (id: string, label: string, left: number, identities: string[]) => ({
  id, harness: "claude", label, profileMode: "host_default", status: "active", configVersion: 1, configDrifted: false, authRevision: 1, attachedIdentities: identities.map((agentId) => ({ agentId, name: "Harbor", generation: 1 })), usage: usage(left),
});
const member = { agentId: "a_harbor", name: "Harbor", agent: "claude", sessionId: "s_harbor" };
const snapshot = { status: { gatewayUrl: "http://nowhere.invalid" }, members: [member] };
const ui = {
  ctx: {
    backend: { invoke: async (command: string) => { note(command); return { providerAvailable: true, accounts: [account("one", "you@example.com", 10, ["a_harbor"]), account("two", "work@example.com", 64, [])] }; } },
    nav: { openSurface() {} }, fail() {},
  },
  store: { getSnapshot: () => snapshot, subscribe: () => () => {}, replacingPublishedAuthority: false },
  suggestedIdentityName: () => "Rowan", completeFirstBoot: async () => null, createThread: async () => {},
} as never;
const place = (kind: string, name: string) => ({ id: `${kind}-${name}`, place: { kind, name, says: "" }, add: async () => note(name) });
const role = (id: string, label: string) => ({ id, label, color: "blue", icon: "user", purpose: "" }) as never;

/** A window with the key that opens it. */
function Opened({ children }: { children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(true);
  return <><button type="button" data-opener="" onClick={() => setOpen(true)}>Open the window again</button>{open ? children(() => { note("closed"); setOpen(false); }) : null}</>;
}

const chapters = ["What it is for", "Who uses it", "What comes next"].map((title, n) => ({ id: `c${n}`, number: String(n + 1), title, label: title, start: n, end: n + 1, parentId: null })) as never as Parameters<typeof DocumentContents>[0]["entries"];

const windows: Record<string, (close: () => void) => ReactNode> = {
  "switch-account": (close) => <AgentAccountSwitch ui={ui} member={member as never} onChanged={() => {}} onClose={close} />,
  "detach-account": (close) => <ProfileConfirm title="Detach account?" body="Harbor uses the sign-in of its program from its next start." confirm="Detach" takesAway onConfirm={() => note("detach")} onClose={close} />,
  "delete-track": (close) => <ConfirmDialog open destructive title="Delete track Release?" description="Its 4 tickets stay in Atlas without a track. The track itself cannot be restored." confirmLabel="Delete track" onConfirm={() => note("delete")} onCancel={close} />,
  "rename": (close) => <PromptDialog open title="Rename session" label="Session title" initialValue="Release notes" onSubmit={note} onCancel={close} />,
  "bring-in-theme": (close) => <SettingsLookContext.Provider value={{ rows: {} }}>
    <PromptDialog open multiline title="Bring in a theme" description="Paste a theme that somebody copied from Lens." confirmLabel="Bring in" onSubmit={note} onCancel={close} /></SettingsLookContext.Provider>,
  "new-channel": (close) => <NewChannelModal ui={ui} open onClose={close} members={["Ada", "Bruno", "Cleo"].map((name) => ({ name, agent: "claude", kind: "agent" })) as never} />,
  "revoke-script": (close) => <IdentityConfirm scheduled busy={false} error="" keep={close} confirm={() => note("revoke")}
    identity={{ agentId: "a_watch", name: "stuck-watch", owner: "Rowan", state: "active", fingerprint: null, lastSeenAt: null, createdAt: null }} />,
  "sign-in": (close) => <Wizard ui={ui} onDismiss={close} />,
  "close-ticket": (close) => <TicketCloseDialog ticket={{ id: "t1", ref: "T-104", title: "Words stand under the picture" } as never} owner={{ status: "none" }} busy={false} retryingNotify={false}
    error={null} notice={null} onSubmit={async () => ({ ok: true }) as never} onRetryNotify={async () => true} onClose={close} />,
  "role-switch": (close) => <SwitchDialog projectId="p1" ownJobs={["Morning digest"]} catalogue={[]} driver={{} as never} by="you" onClose={close} state={{ baseSkills: [], roles: {}, jobs: [] } as never}
    ask={{ returnTo: null, from: role("builder", "Builder"), to: role("reviewer", "Reviewer"), agent: { agentId: "a_harbor", name: "Harbor", gatewayUrl: "http://nowhere.invalid", jobRole: "builder", activity: "idle", online: true } }} />,
  "who-has-it": () => <div className="lens-set"><WhoGroup title="Who has it" busy={false} change={() => {}} onAgent={() => {}}
    who={{ all: true, only: [], counts: "", others: [place("project", "Atlas"), place("project", "Beacon"), place("role", "Reviewer"), place("agent", "Harbor"), place("agent", "Ada")], has: [] } as never} /></div>,
  "commits": (close) => <CommitPreview projectId="p1" trigger={document.body} onClose={close} rows={["Words stand under the picture", "The list scrolls under its head", "One value for the edge"].map((subject, n) => ({ oid: `${n}a4be17c`, prefix: `${n}a4be`, subject, repo: "atlas", resource_id: "r1", date: "2 Jan" })) as never} />,
  "contents": () => <div style={{ width: "100%", containerType: "inline-size" }}><DocumentContents entries={chapters} selected={chapters[1]} onSelect={(entry) => note(entry.id)} /></div>,
  "section-list": (close) => <NerveSectionDialog visit={{ id: "specs", trigger: null, top: 0 }} label="Specs" onClose={close} onRead={() => note("read")} onTemplate={() => {}}
    pages={["How windows look", "Where the keys stand", "What a phone shows"].map((title, n) => ({ path: `${n}.md`, slug: `${n}`, kind: "spec", title, updated_at: 0, date: "2030-01-02", metadata: { author: "Rowan" } })) as never} />,
  "create-page": (close) => <ProjectPageCreateDialog projectId="p1" projectName="Atlas" onCreated={() => {}} onClose={close} sections={[{ id: "specs", label: "Specs", template: "spec", madeBy: null, storage: { kind: "nerve-center" }, icon: null }] as never}
    templates={["Spec", "Decision", "Report"].map((label) => ({ id: label.toLowerCase(), label, description: `A page for a ${label.toLowerCase()}`, section: "specs", origin: "lens" })) as never} />,
  "thread-sources": () => <div className="pc-discussions"><ThreadCollections source={null} onSource={(value) => note(String(value))}
    groups={(["task", "decision", "page", "file"] as const).map((kind, n) => ({ kind, activityAt: 9 - n, total: 40 - 9 * n, open: n }))} /></div>,
  "two-windows": (close) => <><PromptDialog open title="Rename session" initialValue="Release notes" onSubmit={note} onCancel={close} />
    <Second /></>,
};
function Second() {
  const [open, setOpen] = useState(true);
  return open ? <ConfirmDialog open title="Throw the name away?" confirmLabel="Throw away" onConfirm={() => {}} onCancel={() => { note("second closed"); setOpen(false); }} /> : null;
}
const name = query.get("open") ?? "switch-account";
createRoot(document.getElementById("root")!).render(<div style={{ position: "fixed", inset: 0, overflow: "auto", background: "var(--lens-plate-center)", color: "var(--lens-text-secondary)" }}>
  <div style={{ maxWidth: 720, margin: "0 auto", padding: "46px 24px", display: "grid", gap: 18, justifyItems: "start" }}>
    <p>That is Harbor's work: Lens says when a computer cannot be reached.</p>
    <h3>Why it is not going in yet</h3>
    <p>If you pick another computer there, the page takes you back to the first one as soon as anything in the list changes.</p>
    <p>From one place, Settings could open without showing that computer.</p>
    <p>I am checking the real state of both before I answer.</p>
    <Opened>{windows[name]}</Opened>
  </div>
</div>);

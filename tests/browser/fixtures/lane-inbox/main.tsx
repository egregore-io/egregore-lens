// An agent's session lane with its inbox, mounted alone with the app's
// shipped stylesheets for the Chromium layout check (tests/browser/lane-inbox.mjs):
// the real chat panel and composer over a Nexus session contract whose rows
// mix the agent's text, tool calls and Nexus deliveries (DMs, a channel
// post, notifications and a failed delivery), as wide as the page.
// `?width=` sets the lane's width in pixels.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { buildNexusChatContract, type NexusConversationRow } from "../../../../plugins/lens.nexus/ui/chatContract";
import { inboxItemsFromRows, type InboxReads } from "../../../../plugins/lens.nexus/ui/laneInbox";
import { LaneInbox, useLaneInboxState } from "../../../../plugins/lens.nexus/ui/LaneInbox";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND } from "../../../../plugins/lens.nexus/ui/harnessNotice";
import { QUEUED_AGENT_MESSAGE_TURN } from "../../../../plugins/lens.nexus/ui/pastedContentFixtures";

registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, HarnessNoticeTurn);

const query = new URLSearchParams(window.location.search);
const width = Number(query.get("width")) || 900;
const ME = "s_01234567000362983e6b3eff47989095";
const T0 = new Date(2026, 10, 25, 14, 0).getTime();
const at = (minutes: number) => T0 + minutes * 60_000;

const bus = (attrs: Record<string, string>, body: string) =>
  `<nexus ${Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(" ")}>${body}</nexus>`;
const batch = (...blocks: string[]) => `<nexus-batch total="${blocks.length}" receiver="${ME}">\n${blocks.join("\n")}\n</nexus-batch>`;
const dm = (from: string, id: string, body: string) => bus({ from, kind: "agent", scope: "dm", id, target: `dm:${ME}` }, body);
const LONG = "Official b1c2d3e4 HELD on three points, sent to the builder with the full list of checks: a typed draft is lost on reload; an unsafe retry after a partial clear drops the first owner; two screens that disagree are read as empty. Receipt in the review folder, notes/example-review-of-the-draft-check-b1c2d3e4.md, SHA256 012345670090f32f0d78b58e1f070c2a012345670090f32f0d78b58e1f070c2a; the related list is still open.";

let n = 0;
const input = (when: number, body: string): NexusConversationRow =>
  ({ key: `in${n++}`, author: "Operator One", authorKind: "human", sessionId: ME, mine: true, when, body, projection: "live-aggregate" });
const said = (when: number, body: string): NexusConversationRow =>
  ({ key: `out${n++}`, author: "translator", authorKind: "claude", sessionId: ME, mine: false, when, body, projection: "live-aggregate" });
const tool = (when: number, command: string): NexusConversationRow =>
  ({ key: `tool${n++}`, author: "translator", authorKind: "claude", sessionId: ME, mine: false, when, body: "",
    tool: { id: `t${n}`, name: "Bash", status: "done", args: JSON.stringify({ command }), result: "ok" } });

const PARAGRAPH = "The builder is working and has found the real cause of the refused deliveries (T-101), with a fix being written now for the reviewer. The reader skips faded text before it looks for a draft, so it missed the empty prompt on the screen.";

const rows: NexusConversationRow[] = [
  said(at(1), PARAGRAPH),
  tool(at(2), "git log --oneline -3"),
  input(at(30), batch(bus({ from: "Operator One", kind: "agent", scope: "thread", id: "m_director", target: "thread:Nexus", thread: "Nexus" }, "any way can I restart"))),
  said(at(31), PARAGRAPH),
  input(at(39), batch(dm("moderator", "m_moderator1", "T-101 / T-102 (empty composer read as a saved draft) is BUILT"), dm("quartermaster", "m_quartermaster", "Compared a1b2c3d4 with d4c3b2a1 and rebased example/editor-read-edit-branch"), dm("moderator", "m_moderator2", "Update on T-101 / T-102"))),
  tool(at(40), "nexus inbox"),
  said(at(41), PARAGRAPH),
  input(at(48), bus({ from: "nexus", kind: "notification", scope: "dm", id: "m_fail" }, "Delivery to builder (s_00000000000000000000000000000001) failed (contract_error): the terminal did not show the pasted turn in its composer within 5s; refusing to send Enter.")),
  input(at(51), batch(dm("Clerk", "m_clerk", "Early finding on the installer: the example install script restarts the gateway service for both install and rollback"), dm("moderator", "m_moderator3", "Never received the review request for example/pasted-text-wrapper-branch"), dm("proctor", "m_proctor", LONG))),
  input(at(58), bus({ from: "pr-watch", kind: "notification", scope: "dm", id: "m_pr" }, "PR #12 Approvals: verify passed. 14 checks green on b2d")),
  input(at(59), bus({ from: "stale-check-reminder", kind: "notification", scope: "dm", id: "m_rem" }, "Hourly reminder (set by the operator): have a helper check for stale branches and folders")),
  // A builder's (subagent's) report: a quiet folded row, never the user's.
  input(at(59.5), QUEUED_AGENT_MESSAGE_TURN),
  said(at(60), PARAGRAPH),
  said(at(61), "The planner needs you: its hand check hit a 60s command-approval timeout on the `example-run` command that starts the review app."),
];

const READS: InboxReads = { since: at(45), read: new Set(), dismissed: new Set() };

function Lane() {
  // Dated as the Gateway would date them (here: the fixture rows' times).
  const items = useMemo(() => inboxItemsFromRows(rows).map((item) => ({ ...item, created: item.when })), []);
  const inbox = useLaneInboxState();
  const [reads, setReads] = useState(READS);
  const landings = useMemo(() => new Map<string, string>(), []);
  const contract = useMemo(() => buildNexusChatContract({
    chatPlane: createChatPlaneContract(), mode: "session", target: "translator", operatorName: "Operator One",
    rows, inFlight: false, onSubmit: async () => {}, landings,
  }), [landings]);
  return (
    <div className="nx-main" data-testid="lane" style={{ width, height: 780, position: "relative", border: "1px solid #222" }}>
        <ChatPanel
          contract={contract}
          surfaceId="lane-inbox-fixture"
          className="nx-chat-plane"
          overlays={
            <LaneInbox
              owner="translator"
              items={items}
              reads={reads}
              state={inbox.state}
              setState={inbox.setState}
              onRead={(ids) => setReads((previous) => ({ ...previous, read: new Set([...previous.read, ...ids]) }))}
              onDismiss={(id) => setReads((previous) => ({ ...previous, dismissed: new Set([...previous.dismissed, id]) }))}
              onReply={() => undefined}
              onOpen={() => undefined}
              onOpenLane={() => undefined}
              now={() => at(62)}
              landings={landings}
            />
          }
          composer={<Composer />}
        />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Lane />);

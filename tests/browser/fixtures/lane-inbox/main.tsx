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
import { InboxTraceTurn, LaneInboxContext, NEXUS_INBOX_TRACE_KIND } from "../../../../plugins/lens.nexus/ui/laneInboxTrace";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND } from "../../../../plugins/lens.nexus/ui/harnessNotice";
import { QUEUED_AGENT_MESSAGE_TURN } from "../../../../plugins/lens.nexus/ui/pastedContentFixtures";

registerChatRowRenderer(NEXUS_INBOX_TRACE_KIND, InboxTraceTurn);
registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, HarnessNoticeTurn);

const query = new URLSearchParams(window.location.search);
const width = Number(query.get("width")) || 900;
const ME = "s_436c4b27e16f4767ab3ae8e5a93310e1";
const T0 = new Date(2026, 10, 25, 14, 0).getTime();
const at = (minutes: number) => T0 + minutes * 60_000;

const bus = (attrs: Record<string, string>, body: string) =>
  `<nexus ${Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(" ")}>${body}</nexus>`;
const batch = (...blocks: string[]) => `<nexus-batch total="${blocks.length}" receiver="${ME}">\n${blocks.join("\n")}\n</nexus-batch>`;
const dm = (from: string, id: string, body: string) => bus({ from, kind: "agent", scope: "dm", id, target: `dm:${ME}` }, body);
const LONG = "Official c41b7476 HELD on three P1s, sent to neon with full independent controls: literal block draft loss; unsafe retry after partial clear drops original ownership; incoherent screen pairs classified Empty. Receipt private docs 6588896c, reviews/2026-11-25-t242-c41b7476-paul.md, SHA256 a8f5042831a87c58ca57a9fc4cfd00650fa2c2852dd4c9143aa43da10cf863e9; sibling unresolved R1-R3 Crit.";

let n = 0;
const input = (when: number, body: string): NexusConversationRow =>
  ({ key: `in${n++}`, author: "Earl Tan", authorKind: "human", sessionId: ME, mine: true, when, body, projection: "live-aggregate" });
const said = (when: number, body: string): NexusConversationRow =>
  ({ key: `out${n++}`, author: "trisha", authorKind: "claude", sessionId: ME, mine: false, when, body, projection: "live-aggregate" });
const tool = (when: number, command: string): NexusConversationRow =>
  ({ key: `tool${n++}`, author: "trisha", authorKind: "claude", sessionId: ME, mine: false, when, body: "",
    tool: { id: `t${n}`, name: "Bash", status: "done", args: JSON.stringify({ command }), result: "ok" } });

const PARAGRAPH = "neon is working and has found the real cause of the refused deliveries (T-242), with a fix being built now for paul's review. The daemon filters out dimmed text before checking for a draft, so it missed the live empty prompt.";

const rows: NexusConversationRow[] = [
  said(at(1), PARAGRAPH),
  tool(at(2), "git log --oneline -3"),
  input(at(30), batch(bus({ from: "Earl Tan", kind: "agent", scope: "thread", id: "m_earl", target: "thread:Nexus", thread: "Nexus" }, "any way can I restart"))),
  said(at(31), PARAGRAPH),
  input(at(39), batch(dm("neon", "m_neon1", "T-242 / T-243 (agy empty composer false-positive draft) is BUILT"), dm("quill", "m_quill", "Reconciled eca09384 vs 16b90f86 and rebased quill/editor-read-edit-20261125"), dm("neon", "m_neon2", "Update on T-242 / T-243"))),
  tool(at(40), "nexus inbox"),
  said(at(41), PARAGRAPH),
  input(at(48), bus({ from: "nexus", kind: "notification", scope: "dm", id: "m_fail" }, "Delivery to neon (s_6e6d256d53534e7c84828bb227833b22) failed (contract_error): headed raw PTY did not show the pasted turn in its composer within 5s; refusing to send Enter.")),
  input(at(51), batch(dm("Bob", "m_bob", "Early install-scope finding: the existing s1d install.sh explicitly restarts nexus-gateway.service for install and rollback"), dm("neon", "m_neon3", "Never received the review request for fix/session-lane-pasted-wrapper-20261125"), dm("paul", "m_paul", LONG))),
  input(at(58), bus({ from: "pr-watch", kind: "notification", scope: "dm", id: "m_pr" }, "PR #32 Approvals: verify passed. 14 checks green on a1c")),
  input(at(59), bus({ from: "stale-check-reminder", kind: "notification", scope: "dm", id: "m_rem" }, "Hourly reminder (set by Earl 2026-11-22): have a subagent check for stale branches and worktrees")),
  // A builder's (subagent's) report: a quiet folded row, never the user's.
  input(at(59.5), QUEUED_AGENT_MESSAGE_TURN),
  said(at(60), PARAGRAPH),
  said(at(61), "quill needs you: its hand check hit a 60s command-approval timeout on the `systemd-run` command that starts lens-lane-review."),
];

const READS: InboxReads = { since: at(45), read: new Set(), dismissed: new Set() };

function Lane() {
  // Dated as the Gateway would date them (here: the fixture rows' times).
  const items = useMemo(() => inboxItemsFromRows(rows).map((item) => ({ ...item, created: item.when })), []);
  const inbox = useLaneInboxState(items);
  const [reads, setReads] = useState(READS);
  const contract = useMemo(() => buildNexusChatContract({
    chatPlane: createChatPlaneContract(), mode: "session", target: "trisha", operatorName: "Earl Tan",
    rows, inFlight: false, onSubmit: async () => {},
  }), []);
  return (
    <div className="nx-main" data-testid="lane" style={{ width, height: 780, position: "relative", border: "1px solid #222" }}>
      <LaneInboxContext.Provider value={inbox.controller}>
        <ChatPanel
          contract={contract}
          surfaceId="lane-inbox-fixture"
          className="nx-chat-plane"
          overlays={
            <LaneInbox
              owner="trisha"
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
            />
          }
          composer={<Composer />}
        />
      </LaneInboxContext.Provider>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Lane />);

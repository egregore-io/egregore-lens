// One chat that shows every kind of row, with the message box under it.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/chat/lens-copilot/styles/lens-copilot.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import { createRoot } from "react-dom/client";
import * as Appearance from "@/lib/appearance";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { InteractiveElementDock, InteractiveElementsProvider, InteractiveElementReferenceTurn, InteractiveElementTurn } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import { registerInteractiveElementType } from "@/ui/features/chat/interactive/interactiveElementRegistry";
import { ASK_USER_ELEMENT_TYPE, askUserElementType } from "@/ui/features/chat/askUser/AskUserElement";
import { formatAnswersMessage } from "@/ui/features/chat/askUser/askUserModel";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { buildNexusChatContract } from "../../../../plugins/lens.nexus/ui/chatContract";
import * as events from "../../../../plugins/lens.nexus/ui/chatRowEvents";
import { CompactionTranscriptMarker, NEXUS_COMPACTION_KIND } from "../../../../plugins/lens.nexus/ui/components/CompactionTranscriptMarker";
import { NEXUS_SLASH_COMMAND_KIND, SlashCommandMarker } from "../../../../plugins/lens.nexus/ui/components/SlashCommandMarker";
import { SETUP_STEP } from "../../../../plugins/lens.nexus/ui/firstMessage";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND, SystemNoticeTurn } from "../../../../plugins/lens.nexus/ui/harnessNotice";
import { AGENT_SHAPE_A, reminder, taskNotification } from "../../../../plugins/lens.nexus/ui/harnessNoticeFixtures";
import { NEXUS_SYSTEM_NOTICE_KIND } from "../../../../plugins/lens.nexus/ui/injectedSystemNotice";
import { NEXUS_INTERACTIVE_ELEMENT_KIND, NEXUS_INTERACTIVE_REFERENCE_KIND, projectNexusInteractive } from "../../../../plugins/lens.nexus/ui/interactiveElements";
import { HistoryGapDivider, NEXUS_HISTORY_GAP_KIND } from "../../../../plugins/lens.nexus/ui/recordingEvidence";
import { makeNexusSignalTurn, NEXUS_SIGNAL_KIND } from "../../../../plugins/lens.nexus/ui/signalTile";
import deco from "../../../../src-tauri/src-python/lens/domains/themes/bundled/obsidian-deco/theme.css?raw";

const asked = new URLSearchParams(location.search);
const no = () => {};
const none = async () => undefined;
Appearance.applyAppearanceSettings({
  ...Appearance.DEFAULT_APPEARANCE, themeMode: asked.get("mode") ?? "dark", chatDetail: asked.get("detail") ?? "sleek",
  ...(asked.get("width") ? { chatWidth: Number(asked.get("width")) } : {}),
} as never);
if (asked.get("theme") !== "void") {
  const style = document.createElement("style");
  style.textContent = deco;
  document.head.append(style);
  document.documentElement.dataset.lensTheme = "obsidian-deco";
}
const runtime = createTestRuntime();
installLensRuntime(runtime);

registerInteractiveElementType(ASK_USER_ELEMENT_TYPE, askUserElementType);
registerChatRowRenderer(NEXUS_INTERACTIVE_ELEMENT_KIND, InteractiveElementTurn);
registerChatRowRenderer(NEXUS_INTERACTIVE_REFERENCE_KIND, InteractiveElementReferenceTurn);
registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, HarnessNoticeTurn, "noted", events.describeHarnessNotice);
registerChatRowRenderer(NEXUS_SYSTEM_NOTICE_KIND, SystemNoticeTurn, "noted", events.describeSystemNotice);
registerChatRowRenderer(NEXUS_COMPACTION_KIND, CompactionTranscriptMarker, "noted", events.describeCompaction);
registerChatRowRenderer(NEXUS_SLASH_COMMAND_KIND, SlashCommandMarker, "noted", events.describeSlashCommand);
registerChatRowRenderer(NEXUS_HISTORY_GAP_KIND, HistoryGapDivider, "noted", events.describeHistoryGap);
registerChatRowRenderer(NEXUS_SIGNAL_KIND, makeNexusSignalTurn(no, no, no, no), "noted", events.makeDescribeSignal({ chat: no, task: no, decision: no, file: no }));

let clock = new Date(2026, 5, 24, 14, 0).getTime();
let count = 0;
const row = (body: string, more = {}) => ({
  author: "Builder", authorKind: "claude", sessionId: "s", mine: false, summary: "", presence: "online", currentWork: null, model: null, markdownSettled: true,
  key: `r${++count}`, when: (clock += 40_000), body, ...more,
});
const mine = (body: string, more = {}) => row(body, { mine: true, author: "Principal", authorKind: "human", ...more });
const typed = (body: string, more = {}) => mine(body, { clientMessageId: `c${count}`, ...more });
const ran = (name: string, args: object, result = "ok", status = "done") => row("", { tool: { id: `t${count}`, name, args: JSON.stringify(args), result, status } });
const task = (summary: string, status = "completed", result = "All three pages hold at 340 px.\n\n- The list wraps.\n- The bar folds.") => taskNotification(`a66${count}`, summary, status, result);
const comment = (source: string, payload: object, author: string) => mine(JSON.stringify({ type: "message-thread", source, payload: { seq: 1, ...payload } }), { author });
const ask = (id: string) => row(JSON.stringify({ type: "ask-user", source: "Builder", payload: { id, questions: [{
  id: "place", header: "Place", question: "Where should the picker stand?", multiSelect: false,
  options: [{ label: "In the rail", description: "Always in sight" }, { label: "In Settings", description: "Out of the way" }],
}] } }), { messageId: id });
const answered = ask("ask_00000000000a");
const answeredSet = projectNexusInteractive([answered] as never, { mode: "session" }).elements[0]!.set;
const WIDE = "Eleven columns and one long line:\n\n| " + Array.from({ length: 11 }, (_, i) => `a_column_${i}`).join(" | ") + " |\n|" + " --- |".repeat(11) + "\n| " + Array.from({ length: 11 }, () => "unbroken_value").join(" | ") + " |\n\n```ts\nconst line = \"" + "one long line of code ".repeat(12) + "\";\n```\n\nA word without an end: " + "abcdefghij".repeat(18) + "\n\n1. A list, with `inline code`\n2. and a second point\n\n> and a quote";

const rows = [
  typed("Background work that ends while the agent is at it"),
  ran("Bash", { command: "systemctl status vm" }),
  mine(task('Agent "Build the key screens" is waiting on its own background work')),
  ran("Bash", { command: "ls -la /a/long/way/down/to/a/folder/that/does/not/fit/in/any/line/of/a/chat/however/wide/it/is" }),
  mine(task('Background command "Save the data and read how it is started" completed (exit code 0)')),
  mine(reminder(task('Agent "Show who works from Send" was stopped by the person', "killed"))),
  mine(task('Background command "Build the new version" failed with exit code 1', "failed", "ld: out of memory")),
  row("Everything is told in one line of work."),
  typed("Background work that ends after the answer"),
  row("They run in the background."),
  mine(task('Agent "Build the text written in place" finished')),
  mine(task('Agent "Check the small screens" finished')),
  mine(task('Background command "Pack it" completed (exit code 0)')),
  mine(task('Background command "Build the new version and put it where the old one was, then start it again" failed with exit code 1', "failed", "ld: out of memory")),
  mine(task('Agent "Look at the old pages" was stopped by the person', "killed")),
  row("One is still at it."),
  mine(task('Agent "Build the key screens" is waiting on its own background work')),
  typed("Messages from other agents, and comments"),
  row("I read them."),
  mine(AGENT_SHAPE_A),
  row("The helper is through."),
  comment("action-board", { id: "T-12/TH-1", type: "task", content: "Can the rail keep its **distance** on a small screen too?" }, "Reviewer"),
  row("Yes, I add it."),
  comment("action-board", { id: "D-4/TH-2", type: "decision", content: "Taken. The rail stays where it is. ".repeat(12) }, "Principal"),
  comment("file-reader", { id: "TH-3", type: "file", at: "/work/pages/overview.md:42-48", content: "This line says the opposite." }, "Principal"),
  row("Both are in."),
  typed("Alerts, reminders and notices"),
  row("Nothing to do so far."),
  mine("[stuck-watch] the builder has said nothing for 20 minutes"),
  mine('[build-queue] {"job":"q-12","state":"done","minutes":4}'),
  mine("Hourly reminder (tickets): two tickets wait for a review"),
  row("Lens was started anew. The agent went on where it was.", { systemLine: true }),
  row(SETUP_STEP, { systemLine: true }),
  typed("What changed in the chat itself"),
  typed("/model large"),
  row("", { channel: "compaction", compaction: { operationId: "c1", phase: "ended", source: "x", trigger: "auto", endedAt: clock } }),
  row("I have read the summary."),
  row("", { channel: "command", slashCommand: { command: "model", args: "small", phase: "failed", detail: "Nexus does not know it" } }),
  typed("/clear"),
  row("After a gap in the history.", { gapBefore: true }),
  row("", { channel: "compaction", compaction: { operationId: "c2", phase: "started", source: "x", trigger: "manual" } }),
  typed("Questions, answered and open"),
  answered,
  typed(formatAnswersMessage(answeredSet, { place: "In the rail" })),
  row("Then the rail."),
  ask("ask_00000000000b"),
  typed("Wide things"),
  row("", { channel: "reasoning", body: "The table is wider than the text, so it has to scroll in its own place." }),
  row(WIDE),
  typed("A long text that was pasted\n\n" + Array.from({ length: 40 }, (_, i) => `line ${i + 1} of a long text that was pasted into the message`).join("\n")),
  row("<note>Something in a tag of its own.</note>\n\nRead."),
  typed("See the file.\n\nAttachments:\n- plan.pdf: /work/plan.pdf\n  type: application/pdf\n  size: 120 KB\n- view.png: /work/view.png\n  type: image/png\n  size: 40 KB"),
  row("Seen."),
  typed("A message that was not delivered", { interrupted: true, deliveryStatus: "not_delivered", deliveryReason: "The agent was stopped" }),
  typed("A message that could not be sent", { outgoingStatus: "failed", outgoingReason: "Lens cannot reach the agent", outgoingRetryable: true }),
];
const own = [
  { id: "u0", kind: "message", role: "user", content: "What Lens itself adds", timestamp: clock, metadata: {} },
  { id: "a1", kind: "auxiliary", auxKind: "overseer", name: "Overseer", phase: "x", status: "done", summary: "The plan holds. One step was left out.", detail: "looked at 12 steps", reason: null, timestamp: clock, branchSessionId: "s2" },
  { id: "a2", kind: "auxiliary", auxKind: "peer", name: "Second reader", phase: "x", status: "error", summary: "It could not read the file.", timestamp: clock },
  { id: "x1", kind: "message", role: "assistant", content: "<odd kind=\"new\">Something nobody has a form for.</odd>", renderKind: "unknown_xml", timestamp: clock, metadata: {} },
  { id: "x2", kind: "message", role: "user", content: "Read the plan first.", renderKind: "worker_context_copy", timestamp: clock, metadata: {} },
  { id: "x3", kind: "message", role: "assistant", content: "This answer broke off in the mid", timestamp: clock, metadata: { live_terminal_status: "error", live_terminal_error: "limit" } },
];
const live = [typed("Work that goes on"), ran("Read", { file_path: "/work/page.ts" }), ran("Bash", { command: "npm test" }, "", "running")];

const chatPlane = createChatPlaneContract();
const all = [...rows, ...live];
const interactive = projectNexusInteractive(all as never, { mode: "session" });
const contract = buildNexusChatContract({ chatPlane, mode: "session", target: "Builder", operatorName: "Principal", rows: all, interactive, inFlight: true, onSubmit: none } as never);
const { transcript } = contract.core;
const at = transcript.rows.findIndex((one) => one.kind === "message" && one.content === "Work that goes on");
const drawn = { ...contract, core: { ...contract.core, transcript: { ...transcript, rows: [...transcript.rows.slice(0, at), ...own, ...transcript.rows.slice(at)] } } };
const elements = interactive.elements.map((element) => ({
  id: element.set.setId, mode: "interactive", type: ASK_USER_ELEMENT_TYPE, ownerKey: "chat", rowId: element.rowKey,
  payload: { set: element.set, agentName: "Builder", resolution: element.resolution ?? null }, host: { ownerLabel: "Builder", sendPrompt: none },
}));

document.body.style.cssText = "margin:0;background:var(--lens-bg-primary);color:var(--lens-text-primary);font-family:var(--lens-font-ui)";
createRoot(document.getElementById("root")!).render(
  <LensRuntimeProvider runtime={runtime}>
    <InteractiveElementsProvider ownerKey="chat" elements={elements as never}>
      <ChatPanel contract={drawn as never} className="nx-chat-plane nx-session-chat" style={{ height: "100%" }} topChromeInsetPx={0}
        header={<div className="nx-conversation-banners"><div className="nx-banner"><span className="nx-banner-body">The connection is lost. Lens tries again.</span><button type="button">Try now</button></div></div>}
        composer={<Composer actionBand={<InteractiveElementDock embedded />} />} />
    </InteractiveElementsProvider>
  </LensRuntimeProvider>,
);

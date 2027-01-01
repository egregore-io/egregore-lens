// The one card for everything that waits for the person. Each kind of entry
// says its part here: who asks and since when, the question, why, what it is
// about, the answers, and the way back to the one who asked.
import { timeOfDay } from "@/ui/design/utils/dayClock";
import { useMemo, useState, type ReactNode } from "react";
import { PanelRightOpen } from "lucide-react";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import { openChatAtPlace, type WaitingQuestion } from "@/stores/workbench/chatPlace";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { NeedCard, type NeedAnswer, type NeedCardProps, type NeedResult, type NeedStatus } from "@/ui/design/patterns";
import { Button, EngravedFigure, IconButton, Identicon } from "@/ui/design/primitives";
import {
  CommentThreads, fireUserAction, MarkdownPathLink, ReferenceText, SubjectThread, useProjectCommentDelivery,
  useTaskDiscussionSummaryMap, useTicketOwnerDisplay, WaitingAgentAnswer, waitingRequestLabel,
  type CommentSubjectInput, type NeedsYouResolveResult, type useHeldControlPressGuard,
} from "@/ui/extensions/host";
import { AboutChange, linkedChangeOf } from "./AboutChange";
import { useDecisionCardSender, useTicketNoteSender } from "./DecisionDiscussSlot";
import { AskUserConversation, CopyCommand, SignInRow } from "./NeedsYouAnswers";
import { askUserSetOf, useNeedsYouAnswerDoor } from "./needsYouAskUser";
import { ANSWERED_IN_CHAT, answeredInWords, openAgentChat, openConversationAt, requestLink, resolveSignInSessionTarget, systemRequester, wroteToAsker, type AgentAddress } from "./needsYouRequest";
import { AboutTicket, ArchiveNeedButtons, OpenNeedTicket, TicketNeedButtons, TicketNeedDiscussion, TicketNeedText, useDecisionAnswer, type NeedBody } from "./ProjectNeedActions";
import type { AdmittedDecision, DecisionNoteSender } from "./projectDecisions";
import { NeedRefused, NeedUnconfirmed, recordNeed, type ProjectsHomeNeed, type useNeedReceipts } from "./ProjectsHomeNeedsModel";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import { counted, sentenceCase, waited } from "./projectsToday";
import "./ProjectNeedPresentation.css";
import "./NeedsYouCard.css";

export type NeedReceipt = ReturnType<typeof useNeedReceipts>[number];
export type NeedPlace = {
  now: number;
  /** On a project's own page its name is not said again. */
  inProject?: boolean;
  nameOf?(id: string): string;
  /** Opens the entry at the side. */
  side?(): void;
  receipt?: NeedReceipt;
  /** What stands there now, for taking a decision back. */
  decisions?: ProjectOpenDecisions;
  /** How the line is called when it folds. */
  label?: string;
  open?: boolean;
  toggle?(): void;
  /** For a small place, see `NeedCard`. */
  brief?: NeedCardProps["brief"];
};
type RowProps<Kind extends ProjectsHomeNeed["body"]["kind"]> = NeedPlace & { row: ProjectsHomeNeed; body: NeedBody<Kind> };
type Shared = Pick<NeedCardProps, "label" | "since" | "number" | "place" | "tools" | "question" | "result" | "open" | "toggle" | "brief">;

const HOUR = 3_600_000;
const NO_REASON = "No reason was given.";
const OWN_WORDS = "Answer or ask in your own words";
const clock = (ms: number) => timeOfDay(ms, { hour: "2-digit", minute: "2-digit" });

/** Since when it waits: the hour today, the days after that. */
export function waitsSince(since: number, now: number) {
  const days = Math.floor((now - since) / (24 * HOUR));
  if (days >= 1) return `open for ${days} ${days === 1 ? "day" : "days"}`;
  if (new Date(since).toDateString() !== new Date(now).toDateString()) return "open since yesterday";
  return now - since < HOUR ? `at ${clock(since)}` : `open since ${clock(since)}`;
}
/** Words that end in a question ask back. All others are the answer. */
export const asksBack = (words: string) => /[?？]["'”’)]*$/.test(words.trim());

const ASK_WHY = (question: string) => `What is this about, and why does it need me? "${question}"`;
const ASK_STILL = (question: string) => `Is this still needed? "${question}" If it is not, please take it away. If it is, please say why.`;

/** A card for any row of the list. */
export function NeedsYouCard({ row, ...place }: NeedPlace & { row: ProjectsHomeNeed }) {
  const { body } = row;
  if (body.kind === "decision") return <DecisionCard {...place} row={row} body={body} />;
  if (body.kind === "request") return <RequestedCard {...place} row={row} body={body} />;
  if (body.kind === "archive") return <ArchiveCard {...place} row={row} body={body} />;
  return <TicketCard {...place} row={row} body={body} />;
}

function shared({ row, now, inProject, side, receipt, decisions, label, open, toggle, brief }: NeedPlace & { row: ProjectsHomeNeed }): Shared {
  return {
    label, open, toggle, brief,
    since: waitsSince(row.since, now), question: row.title,
    // A number is never torn at the end of a line.
    number: row.ref?.replace("-", "\u2011"),
    place: !inProject && row.project.name || undefined,
    tools: side && <IconButton variant="ghost" size="icon-sm" aria-label={`Open ${row.title} at the side`} title="Open at the side" onClick={side}>
      <PanelRightOpen aria-hidden="true" />
    </IconButton>,
    result: receipt && resultOf(receipt, decisions, side),
  };
}

function resultOf({ row, label, saving, undo, told, retry, retryLabel, dismiss, changed }: NeedReceipt, decisions?: ProjectOpenDecisions, side?: () => void): NeedResult {
  if (saving) return { text: row.body.kind === "request" ? "Sending…" : "Saving…", saving };
  if (changed) {
    return {
      text: label,
      trouble: {
        text: changed,
        ...(side ? { retry: side, retryLabel: "Open ticket" } : {}),
        dismiss,
      },
    };
  }
  const trouble = told?.notification?.detail ?? told?.unsent;
  return {
    text: told?.to ? `${label.replace(/[.]$/, "")}. Sent to ${told.to}.` : label,
    undo: undo && (() => void undo(decisions)),
    trouble: trouble ? { text: `The agent was not told: ${trouble}`, retry, retryLabel, dismiss } : undefined,
  };
}

/** How the one who asks is called here. An id is never shown. */
export function useNameOf(nameOf?: (id: string) => string) {
  const owner = useTicketOwnerDisplay();
  return (id: string | null, projectId: string | null, agent?: AgentAddress | null) => {
    if (agent) return agent.name;
    if (!id || !isOpaqueAgentId(id)) return id;
    const known = nameOf?.(id);
    if (known && known !== "An agent") return known;
    const { name, unknown } = owner(projectId, id);
    return unknown || isOpaqueAgentId(name) ? "An agent" : name;
  };
}

function openChatWith(agent: AgentAddress | null | undefined, name: string | null, id: string | null | undefined, question: WaitingQuestion) {
  if (!name || name === "An agent") return undefined;
  return () => fireUserAction(() => {
    if (!openAgentChat(agent ?? { name, agentId: isOpaqueAgentId(id) ? id : null }, question)) throw new Error("The chat can't be opened in this window.");
  }, { area: "needs-you", action: "open-chat", message: "Could not open the chat." });
}

/** Sends words to the one who asked and says what became of them. True: they are kept somewhere, the field may be emptied. */
function useWordsTo(sender: Pick<DecisionNoteSender, "send"> | null, after: string) {
  const [status, setStatus] = useState<NeedStatus | null>(null);
  const say = async (text: string) => {
    if (!sender) {
      setStatus({ tone: "error", text: "There is no agent this can be sent to." });
      return false;
    }
    setStatus({ tone: "info", text: "Sending…" });
    try {
      const sent = await sender.send(text);
      if (!sent.ok) {
        setStatus({ tone: "error", text: sent.saved ? sent.message : `Not sent: ${sent.message}` });
        return sent.saved;
      }
      const missed = [...(sent.notSent ?? []).map(({ label, error }) => `Not sent to ${label}: ${error}`), ...(sent.unreachable ?? []).map(({ reason }) => reason)];
      const names = sent.sentTo ?? [];
      if (sent.pending?.length) {
        setStatus({ tone: missed.length ? "error" : "info", text: [
          names.length ? `Sent to ${names.join(", ")}.` : "Kept in the discussion.",
          `Delivery unconfirmed for ${sent.pending.join(", ")}.`, ...missed,
        ].join(" ") });
        return true;
      }
      setStatus(missed.length || !names.length
        ? { tone: "error", text: ["Kept in the discussion.", ...(missed.length ? missed : ["No agent was told."])].join(" ") }
        : { tone: "done", text: `Sent to ${names.join(", ")}. ${after}` });
      return true;
    } catch (error) {
      if (error instanceof NeedUnconfirmed) {
        setStatus({ tone: "info", text: error.message });
        return false;
      }
      setStatus({ tone: "error", text: `Not sent: ${error instanceof Error ? error.message : "The agent could not be reached."}` });
      return false;
    }
  };
  return { status, setStatus, say };
}

/** Without a reason one asks for it. With one that has stood for a while, whether it still holds. */
function askFor(name: string | null, why: unknown, waitedMs: number, question: string, say: (text: string) => Promise<unknown>): NeedCardProps["ask"] {
  if (!name) return null;
  if (!why) return { text: `Ask ${name === "An agent" ? "the agent" : name} what this is about`, main: true, send: () => say(ASK_WHY(question)) };
  return waitedMs < HOUR ? null : { text: "Is this still needed?", send: () => say(ASK_STILL(question)) };
}

function DecisionCard({ row, body, ...place }: RowProps<"decision">) {
  const { decision, about } = body;
  const sender = useDecisionCardSender(decision);
  const answer = useDecisionAnswer(row, body, sender);
  const words = useWordsTo(sender, "The answer comes in the discussion, and this stays open.");
  const threads = useTaskDiscussionSummaryMap();
  const who = useNameOf(place.nameOf)(row.askedBy, decision.projectId, sender?.agent);
  const give = async (given: Parameters<typeof answer>[0], label: string) => {
    words.setStatus(null);
    const recorded = await answer(given, `Your answer: ${label}`);
    if (!recorded.ok) words.setStatus({ tone: "error", text: `Not recorded: ${recorded.message}` });
    return recorded.ok;
  };
  const answers = decision.options.map((option): NeedAnswer => ({
    key: option.key, label: option.label,
    means: [option.description, option.recommended && decision.recommendation].filter(Boolean).join(" ") || undefined,
    pick: option.recommended ? (who ? `${who}’s pick` : "Suggested") : undefined,
    disabled: !body.source.answer,
    choose: () => void give({ kind: "option", key: option.key }, option.label),
  }));
  const loose = decision.recommendation && !decision.options.some(option => option.recommended);
  const linkedChange = useMemo(() => linkedChangeOf({ text: decision.context }), [decision.context]);
  const aboutContent = (about || linkedChange) && <>
    {about && <AboutTicket ticket={about} />}
    {linkedChange && <AboutChange target={linkedChange} />}
  </>;
  return <SubjectThread summary={threads.get(decision.id)} name={row.title} glimpse panel={<DecisionNeedDiscussion decision={decision} />}>
    {(button, thread) => <NeedCard {...shared({ row, ...place })}
      face={<Face name={who} project={row.project.id} />} who={who}
      openChat={openChatWith(sender?.agent, who, row.askerId, { key: decision.id, ref: decision.ref, askedAt: decision.createdAt, title: decision.title })}
      why={decision.context && <ReferenceText text={decision.context} projectId={decision.projectId} />} withoutWhy={NO_REASON}
      about={aboutContent}
      answers={answers}
      ask={askFor(who, decision.context, place.now - row.since, row.title, words.say)}
      own={{
        label: `Answer or ask ${who ?? "about it"}`, placeholder: OWN_WORDS,
        send: said => asksBack(said) ? words.say(said) : give({ kind: "text", text: said }, said),
      }}
      foot={button} below={thread} status={words.status}>
      {loose && <p>{decision.recommendation}</p>}
    </NeedCard>}
  </SubjectThread>;
}

function DecisionNeedDiscussion({ decision }: { decision: AdmittedDecision }) {
  const delivery = useProjectCommentDelivery({ projectId: decision.projectId, decisionAsker: decision.asker });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId: decision.id, alias: decision.ref, projectId: decision.projectId }),
    [decision.id, decision.ref, decision.projectId],
  );
  return <CommentThreads subject={subject} presentation="card" label={`Comments on ${decision.ref}`} delivery={delivery} />;
}

/** A ticket to look at, an install to allow, or a question asked in a ticket's discussion. */
function TicketCard({ row, body, ...place }: RowProps<"ticket" | "install" | "discussion">) {
  const { ticket } = body;
  const threadId = body.kind === "discussion" ? body.threadId : undefined;
  const sender = useTicketNoteSender(ticket, row.askerId, threadId);
  const words = useWordsTo(sender, threadId ? "It stands in the ticket’s discussion." : "It still waits for you here.");
  const threads = useTaskDiscussionSummaryMap();
  const who = useNameOf(place.nameOf)(row.askedBy, row.project.id || null, sender.agent);
  return <SubjectThread summary={threads.get(ticket.id)} name={row.title} glimpse panel={<TicketNeedDiscussion ticket={ticket} threadId={threadId} />}>
    {(button, thread) => <NeedCard {...shared({ row, ...place })}
      face={<Face name={who} project={row.project.id} />} who={who} openChat={openChatWith(sender.agent, who, row.askerId, { key: row.key, askedAt: row.since })}
      why={row.why} withoutWhy={NO_REASON}
      actions={body.kind === "discussion" ? <OpenNeedTicket ticket={ticket} threadId={threadId} /> : <TicketNeedButtons row={row} body={body} asker={who} />}
      ask={askFor(who, row.why, place.now - row.since, row.title, words.say)}
      own={who ? { label: `Write to ${who === "An agent" ? "the agent" : who}`, placeholder: OWN_WORDS, send: words.say } : null}
      foot={button} below={thread} status={words.status}>
      {body.kind !== "discussion" && <TicketNeedText body={body} />}
    </NeedCard>}
  </SubjectThread>;
}

function ArchiveCard({ row, body, ...place }: RowProps<"archive">) {
  return <NeedCard {...shared({ row, ...place })} place={undefined} face={<Face project={row.project.id} />}
    why={<p>Nothing has happened there for {body.prompt.quietDays} days.</p>}
    actions={<ArchiveNeedButtons row={row} prompt={body.prompt} />} />;
}

function resolvedWords(result: NeedsYouResolveResult) {
  const verified = result.verification?.status === "verified";
  return {
    label: verified ? `Checked and done${result.verification?.detail ? `: ${result.verification.detail.trim()}` : ""}` : "Done, not checked",
    unsent: !result.agent_notified && result.agent_notify_error ? result.agent_notify_error : undefined,
  };
}

/** A page or a file by its name, letter for letter; a web address as it is. */
const linkWords = (link: string) => /^https?:/.test(link) ? link.replace(/^https?:\/\//, "")
  : (link.startsWith("lens:") ? link.split("#")[0]! : link).split(/[/\\]/).filter(Boolean).at(-1) ?? link;

/** What an agent asked for outside the board: a command to run, a sign-in, an answer in its chat. */
function RequestedCard({ row, body, ...place }: RowProps<"request">) {
  const { item, queue } = body;
  const [refused, setRefused] = useState<string | null>(null);
  const door = useNeedsYouAnswerDoor(item);
  const system = systemRequester(item);
  const who = system ? "System" : agentName(item.agent_name, item.agent_id);
  const asks = answeredInWords(item);
  const sender = useMemo<Pick<DecisionNoteSender, "send">>(() => ({
    send: async text => {
      if (!door.send) return { ok: false, message: door.reason, saved: false };
      await door.send(text);
      queue.refetch();
      return { ok: true, threadRef: "", sentTo: [who] };
    },
  }), [door.reason, door.send, queue, who]);
  const words = useWordsTo(sender, "The answer comes in the chat.");
  const set = useMemo(() => askUserSetOf(item.conversation?.ask_user), [item.conversation?.ask_user]);
  const command = item.action?.command?.trim() || null;
  const cwd = item.action?.cwd?.trim() || null;
  const signIn = item.action?.action_kind === "sign_in";
  const linkedChange = useMemo(() => linkedChangeOf({ item }), [item]);
  const shown = linkedChange ? null : requestLink(item);
  const { resolve } = queue;

  const finish = async (force: boolean) => {
    if (!resolve) return;
    setRefused(null);
    await recordNeed(row, "Done", async () => {
      const result = await resolve({ id: item.id, resolution_reason: "done", ...(force ? { force } : {}) });
      if (!result.cleared) {
        const failed = result.verification?.status === "failed";
        const reason = failed ? result.verification?.detail?.trim() || "The check did not pass." : "It was cleared or changed in the meantime.";
        setRefused(reason);
        throw new NeedRefused(reason);
      }
      const { label, unsent } = resolvedWords(result);
      return { label, ...(unsent && { told: { tone: "done", text: label, unsent } }) };
    });
  };
  /** Own words settle it: the agent gets them, and the entry leaves the list. */
  const inReply = (said: string) => `In reply to "${item.reason}" (${item.id})\n\n${said}`;
  const settle = async (said: string) => {
    if (!door.send) {
      words.setStatus({ tone: "error", text: `Not sent: ${door.reason}` });
      return false;
    }
    words.setStatus(null);
    const recorded = await recordNeed(row, `Your answer: ${said}`, async () => {
      await door.send!(inReply(said));
      if (!resolve) {
        queue.refetch();
        return { label: `Sent to ${who}` };
      }
      try {
        await resolve({ id: item.id, resolution_reason: "answered in own words", ...(asks ? {} : { dismiss: true }) });
      } catch {
        return { label: `Sent to ${who}, but it could not be taken off the list` };
      }
      return { told: { tone: "done", text: "", to: who } };
    });
    if (!recorded.ok) words.setStatus(recorded.unconfirmed
      ? { tone: "info", text: recorded.message }
      : { tone: "error", text: `Not sent: ${recorded.message}` });
    return recorded.ok;
  };

  const wrote = wroteToAsker(item, who, place.now);
  const answered = () => recordNeed(row, "Answered", async () => {
    await resolve!({ id: item.id, resolution_reason: ANSWERED_IN_CHAT });
    return undefined;
  });

  const nothing = () => {};
  return <NeedCard {...shared({ row, ...place })}
    face={<Face name={who} project={row.project.id} />} who={who}
    openChat={resolveSignInSessionTarget(item) ? () => fireUserAction(() => {
      if (!openConversationAt(item)) throw new Error("The chat can't be opened in this window.");
    }, { area: "needs-you", action: "open-chat", message: "Could not open the chat." }) : undefined}
    why={row.why} withoutWhy={NO_REASON}
    about={linkedChange && <AboutChange target={linkedChange} />}
    actions={wrote && resolve ? <>
      <span>{wrote}</span>
      <Button variant="outline" size="sm" title="That was the answer. It leaves the list." onClick={() => void answered()}>Answered</Button>
    </> : !signIn && !asks && resolve && <>
      <Button variant="primary" size="sm" title="It is checked and marked done, and the agent is told" onClick={() => void finish(false)}>
        {refused ? "Check again" : "Done"}
      </Button>
      {refused && <Button variant="outline" size="sm" title="Clears it without the check. The agent is still told." onClick={() => void finish(true)}>Mark done anyway</Button>}
    </>}
    ask={system ? null : askFor(who, row.why, place.now - row.since, row.title, words.say)}
    own={system ? null : { label: `Answer or ask ${who}`, placeholder: OWN_WORDS, send: said => asksBack(said) ? words.say(inReply(said)) : settle(said) }}
    status={refused ? { tone: "error", text: `Not done yet: ${refused}` } : words.status}>
    {(command || cwd || signIn || set || shown) && <>
      {command && !signIn && <CopyCommand command={command} />}
      {cwd && !signIn && <span className="lens-waiting-parent-chip" title="Working folder"><span>{cwd}</span></span>}
      {shown && <MarkdownPathLink href={shown}>{linkWords(shown)}</MarkdownPathLink>}
      {signIn && <SignInRow item={item} queue={queue} onOpened={nothing} embedded />}
      {set && <AskUserConversation item={item} set={set} queue={queue} onOpened={nothing} embedded />}
    </>}
  </NeedCard>;
}

const agentName = (name: string, id: string) => name || (isOpaqueAgentId(id) || !id ? "An agent" : id);

/** Requests that take more than one press. */
const FIELDS_TO_FILL = new Set<WaitingAgentRequest["kind"]>(["question", "form", "sign-in"]);

const asClause = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** An agent that has stopped until its request is answered. */
export function AgentRequestCard({ request, now, inProject, open, toggle, brief, pressGuard }: Pick<NeedPlace, "now" | "inProject" | "open" | "toggle" | "brief"> & {
  request: WaitingAgentRequest;
  /** One for the whole list: a press held on one request never answers the next. */
  pressGuard: ReturnType<typeof useHeldControlPressGuard>;
}) {
  const { agent, openLane, control } = request;
  const title = control.presentation?.details?.command ?? request.title;
  const why = control.instructions && control.instructions !== title && control.instructions !== request.title ? control.instructions : undefined;
  const answer = <div className="needs-you-agent-request" data-kind={request.kind}><WaitingAgentAnswer embedded request={request} pressGuard={pressGuard} /></div>;
  return <NeedCard open={open} toggle={toggle} brief={brief} actions={brief && !FIELDS_TO_FILL.has(request.kind) && answer} face={<Identicon seed={agent.seed ?? agent.name} />} who={agent.name}
    since={waitsSince(request.openedAtMs, now)} question={title} why={why}
    place={[!inProject && request.project?.name, asClause(waitingRequestLabel(request))].filter(Boolean).join(" · ")}
    openChat={openLane && (() => void openChatAtPlace({ name: agent.name }, null, () => { openLane(); return true; }))}>
    {answer}
  </NeedCard>;
}

/** Agents that take no messages are one matter, however many they are. */
export function AgentsWithoutInputCard({ alerts, now, open, toggle }: Pick<NeedPlace, "now" | "open" | "toggle"> & { alerts: readonly AgentHealthAlert[] }) {
  const ordered = [...alerts].sort((a, b) => a.sinceMs - b.sinceMs || a.key.localeCompare(b.key));
  const [first] = ordered;
  const alone = ordered.length === 1;
  return <NeedCard open={open} toggle={toggle} face={<Identicon seed={first.agent.seed ?? first.agent.name} />} since={waited(now - first.sinceMs)}
    question={alone ? `${first.agent.name} does not take messages` : `${sentenceCase(counted(ordered.length, "agent", "agents"))} do not take messages`}
    why={`${alone ? "It needs" : "They need"} a sign-in or a restart. ${alone ? "Open it" : "Open one"} to see what it waits for.`}>
    <div className="needs-you-agents" data-testid="needs-you-health">
      {ordered.map(alert => {
        const { name, seed } = alert.agent;
        const state = alert.kind === "setup" ? "needs setup or a sign-in" : "takes no input";
        return <button key={alert.key} type="button" disabled={!alert.open} title={alert.detail ?? alert.title}
          aria-label={`Open the chat with ${name}: ${state}`} onClick={() => alert.open?.()}>
          <Identicon seed={seed ?? name} />{name}<small>{state}</small>
        </button>;
      })}
    </div>
  </NeedCard>;
}

function Face({ name, project }: { name?: string | null; project: string }): ReactNode {
  return name ? <Identicon seed={name} /> : <EngravedFigure seed={project} />;
}

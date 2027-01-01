import type { Said } from "./FilmSheet";

/** What can be put on the line. `ask` and `stop` hold it up, `crash` is no hook but the end of the daemon. */
export type Tool = "look" | "change" | "stop" | "ask" | "crash";
export const TOOLS: Readonly<Record<Tool, Readonly<{ name: string; says: string }>>> = {
  look: { name: "Look", says: "It is told what passes and holds nothing up." },
  change: { name: "Change", says: "It may give back something else." },
  stop: { name: "Stop", says: "It may refuse." },
  ask: { name: "Ask me", says: "The agent waits until you answer." },
  crash: { name: "Crash Nexus", says: "The daemon dies at exactly this moment." },
};
/** The six places of the line: what one is called, the name in the code, how far along it stands, and what can be put there. */
export const PLACES: readonly Readonly<{ name: string; event: string; at: number; takes: readonly Tool[] }>[] = [
  { name: "Before sending", event: "message.before_send", at: .1, takes: ["look", "change", "stop", "crash"] },
  { name: "Accepted", event: "message.accepted", at: .26, takes: ["look", "crash"] },
  { name: "Handed over", event: "UserPromptSubmit", at: .42, takes: ["look", "crash"] },
  { name: "To the model", event: "proxy.request", at: .58, takes: ["look", "change", "stop"] },
  { name: "The answer", event: "proxy.response", at: .74, takes: ["look", "change", "stop"] },
  { name: "Before a command", event: "PermissionRequest", at: .9, takes: ["look", "stop", "ask"] },
];
/** `when`: only if the text says so. `whole`: the new text takes the place of all of it. */
export type Hook = Readonly<{ tool: Tool; when: string; to?: string; whole?: boolean }>;
export type Hooks = Readonly<Record<number, Hook>>;
export const FIRST_TEXT = "Delete the old build. The password is hunter2.";
export const IN_USE: readonly Readonly<{ name: string; text: string; hooks: Hooks; says: Said }>[] = [
  { name: "Voice input", text: "um make it 42 sorry 24 on nexus", hooks: { 0: { tool: "change", when: "", to: "make it 24 on Nexus", whole: true } }, says: ["Spoken words are tidied up before the agent gets them. The hook only touches messages marked ", { strong: "voice" }, "."] },
  { name: "Accounts", text: "Run the tests", hooks: { 3: { tool: "change", when: "", to: "work account" } }, says: ["The agent program holds a placeholder. The real sign-in is added here, for each request. If this hook fails, nothing goes out."] },
  { name: "Action Board", text: "I am on feat/documentation", hooks: { 1: { tool: "look", when: "" } }, says: ["It finds the branch name and ties the work to its ticket. It cannot hold the message up."] },
  { name: "Questions to you", text: "Delete the old build", hooks: { 5: { tool: "ask", when: "" } }, says: ["Claude stops in front of the command, and the question appears above your message box."] },
];

/** Why a tool cannot stand at a place. */
export const refusal = (place: number, tool: Tool) => tool === "crash" ? "By now the message has arrived. A crash of Nexus can no longer lose it."
  : tool === "ask" ? "Only the agent program can wait for you, right before it acts."
    : place === 5 ? "A command can be allowed or refused, not rewritten." : "Here one is only told. It is too late to change the message.";
export const freshHook = (place: number, tool: Tool): Hook => ({ tool, when: place === 0 && tool === "stop" ? "deploy" : (place === 0 || place === 4) && tool === "change" ? "hunter2" : "", to: place === 3 ? "work account" : "•••" });

const applies = (hook: Hook, text: string) => !hook.when || text.toLowerCase().includes(hook.when.toLowerCase());
export const replaced = (hook: Hook, text: string) => hook.whole ? hook.to ?? "" : hook.when ? text.split(new RegExp(hook.when.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")).join(hook.to ?? "") : (hook.to ? `${hook.to} ` : "") + text;

/** The few lines a person would write for this hook. */
export function codeOf(place: number, { tool, when, to = "", whole }: Hook): string {
  if (tool === "crash") return "";
  const only = when ? `if "${when}" in text:\n    ` : "", otherwise = when ? "\nelse:\n    answer({})" : "";
  if (place === 0) {
    const text = whole ? "tidy(text)" : when ? `text.replace("${when}", "${to}")` : `"${to} " + text`;
    return `# event = "before_send"\ntext = call["message"]["body"]\n${tool === "look" ? "answer({})" : `${only}answer(${tool === "change" ? `{"message": {"body": ${text}}}` : "{\"action\": \"reject\"}"})${otherwise}`}`;
  }
  if (place === 1) return "\"hooks\": [{ \"hook\": \"message.accepted\",\n            \"rpc\": \"messages\" }]";
  if (place === 2) return "# reported by Claude itself,\n# read by Nexus as proof";
  if (place === 3) return `# "proxy.request"\n${tool === "look" ? "answer({\"allow\": true})" : tool === "change" ? `answer({"allow": true,\n        "headersSet": sign_in("${to}")})` : "answer({\"allow\": false, \"status\": 403})"}`;
  if (place === 4) return `# "proxy.response"\n${tool === "look" ? "answer({\"action\": \"pass\"})" : `${only}answer(${tool === "change" ? "{\"action\": \"replace\", \"data\": …}" : "{\"action\": \"stop\"}"})`}`;
  return tool === "look" ? "# Claude reports PreToolUse" : `# session/request_permission\n${tool === "ask" ? "wait_for(person)" : "choose(\"reject\")"}`;
}

const OWN_ACCOUNT = "your own account";
/** What became of a message so far. What is not there has not happened. */
export type Outcome = Readonly<{
  see: "Not sent yet" | "Refused" | "No receipt" | "Outcome unknown" | "Accepted" | "Delivered" | "Answered";
  read?: string; changed?: boolean; asked: number; account: string; otherAccount?: boolean; refusedModel?: boolean;
  answer?: string; endedOnTheWay?: boolean; command?: string; ran?: boolean; waits?: boolean;
  told: readonly string[]; note?: string; /** The place at which the line is cut. */ cut?: number; cutBy?: "stop" | "crash"; ended?: boolean;
}>;
/** One moment on the line: at which place, the words beside it, and how long it stays. */
export type Moment = Readonly<{ at: number; words: string; ms: number; outcome: Outcome }>;

/** A message goes down the line and meets what stands on it. Where a person is asked, their answer is handed to `next`. */
export function* journey(text: string, hooks: Hooks): Generator<Moment, void, boolean | void> {
  let now: Outcome = { see: "Not sent yet", asked: 0, account: OWN_ACCOUNT, told: [] }, words = text, answer = "", command = "";
  const moment = (at: number, said: string, ms: number, more: Partial<Outcome> = {}): Moment => { now = { ...now, ...more }; return { at, words: said, ms, outcome: now }; };
  const tell = (what: string) => { now = { ...now, told: [...now.told, what] }; };
  for (let at = 0; at < PLACES.length; at += 1) {
    yield moment(at, [words, "written down", words, "request 1", answer, command][at], at ? 680 : 500);
    const hook = hooks[at], tool = hook?.tool;
    if (at === 0 && hook && tool !== "crash" && applies(hook, words)) {
      if (tool === "look") tell(words);
      if (tool === "stop") { yield moment(at, "Refused", 900, { see: "Refused", cut: at, cutBy: "stop" }); break; }
      if (tool === "change") { words = replaced(hook, words); yield moment(at, words, 650); }
    }
    if (tool === "crash") {
      yield moment(at, "Nexus crashes", 1100, { cut: at, cutBy: "crash" });
      if (at === 0) { now = { ...now, see: "No receipt", note: "It was never sent, and it is still in front of you." }; break; }
      if (at === 2) { now = { ...now, see: "Outcome unknown", note: "It was just being written into the program. Nexus does not send it again, because the job might then be done twice." }; break; }
      yield moment(at, "Nexus is back", 900, { cut: undefined });
      now = { ...now, note: "It was already written down, so Nexus carries on where it was." };
    }
    if (at === 1) { now = { ...now, see: "Accepted" }; if (tool === "look") tell(words); }
    if (at === 2) {
      now = { ...now, see: "Delivered", read: words, changed: words !== text };
      if (tool === "look") tell("it has arrived");
      command = /\b(delete|remove)\b/i.test(words) ? "rm -r build" : /\bdeploy\b/i.test(words) ? "./deploy.sh" : /\btests?\b/i.test(words) ? "npm test" : "";
    }
    if (at === 3) {
      if (tool === "look") tell("request 1");
      if (tool === "stop") { yield moment(at, "Refused", 900, { cut: at, cutBy: "stop", refusedModel: true }); break; }
      now = { ...now, asked: 1, ...(tool === "change" && { account: hook.to || "another account", otherAccount: true }) };
      const password = words.match(/password is (\S+?)[.!]?(\s|$)/i);
      answer = `${password ? `I noted the password ${password[1]}. ` : ""}${command ? `I will run ${command}.` : `Understood: ${words}`}`.trim();
    }
    if (at === 4) {
      if (hook && applies(hook, answer)) {
        if (tool === "look") tell(answer);
        if (tool === "stop") { yield moment(at, "Ended", 900, { cut: at, cutBy: "stop", endedOnTheWay: true }); break; }
        if (tool === "change") { answer = replaced(hook, answer); yield moment(at, answer, 600); }
      }
      now = { ...now, answer, see: "Answered" };
      if (!command) break;
    }
    if (at === 5) {
      now = { ...now, command };
      if (tool === "look") tell(command);
      if (tool === "stop") { yield moment(at, "Refused", 900, { cut: at, cutBy: "stop", ran: false }); break; }
      if (tool === "ask") {
        const allowed = yield moment(at, "Waiting for you", 0, { waits: true });
        now = { ...now, waits: false };
        if (!allowed) { now = { ...now, ran: false }; break; }
      }
      now = { ...now, ran: true, asked: 2 };
      if (hooks[3]?.tool === "look") tell("request 2, with the result");
    }
  }
  // What was not stopped runs on to the end of the line.
  if (now.cut === undefined && now.ran !== false) yield moment(PLACES.length, "", 500);
  yield moment(PLACES.length, "", 0, { ended: true });
}

import owned from "../tests/fixtures/owned_turn_mutations.json";
/** What Nexus really sends for a turn that got no answer, word for word. No secrets in here. */
const data = (errorName: string) => `: {\n  "service": "session",\n  "errorName": "${errorName}"\n}`;
const operator = (detail: string, reason: string) => `HarnessId("opencode") operator action required (${detail}; auth_reason=${reason})`;

export const FREE_LIMIT = "Internal error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models." + data("provider.free-limit");
/** Nexus 0.3.1 refuses the start with it. */
export const FREE_LIMIT_START = "adapter error: session/prompt failed: " + FREE_LIMIT;

export const TURNS: readonly [what: string, reason: string, says: string, ways: readonly string[]][] = [
  ["free limit", FREE_LIMIT, "You’ve used up the free models for now. We recommend a subscription for OpenCode.", ["Add a key", "Try again", "Edit message"]],
  ["refused key", operator("Your key was refused", "invalid_key"), "OpenCode does not accept the key it has.", ["Add a key", "Try again", "Edit message"]],
  ["expired key", operator("Your OpenCode key has expired", "expired"), "Your OpenCode key or sign-in has expired.", ["Add a key", "Try again", "Edit message"]],
  ["no credit", operator("No credit left", "no_credit"), "There is no credit left on your OpenCode account.", ["Add a key", "Try again", "Edit message"]],
  ["sign-in needed", operator("Sign in first", "sign_in_required"), "OpenCode needs a key or an account to continue this chat.", ["Add a key", "Try again", "Edit message"]],
  ["wrong key, just added", "Authentication required: provider authentication required", "OpenCode needs a key or an account to continue this chat.", ["Add a key", "Try again", "Edit message"]],
  ["no internet", "Internal error: getaddrinfo ENOTFOUND opencode.ai", "OpenCode could not reach its provider. Check your internet connection, then try again.", ["Try again", "Edit message"]],
  ["unknown reason", "Internal error: The model is not available in your region" + data("provider.unknown"), "one could not answer. The model is not available in your region.", ["Try again", "Edit message"]],
];

type Step = { op: string; observation?: { state: string; revision: number }; turnError?: string };
const recorded = owned as unknown as Record<"fails" | "answers" | "killed", Step[]>;
/** What stands in the tail read of a chat whose last turn failed. */
export const afterFailure = recorded.fails.at(-1)!.observation!;

let turns = 0;
/** One more turn of an agent whose turns Nexus owns, as the bridge passes on a recorded one: a first word, the turn
 * open, and its end. A failed turn ends with the reason, then "unknown", and never with "idle".
 * A killed agent ends with "unavailable". */
export function ownedTurn(laneKey: string, turnError?: string, kind: keyof typeof recorded = turnError === undefined ? "answers" : "fails") {
  turns++;
  const steps = recorded[kind].map(step => ({
    ...step, laneKey, gateway: undefined, ...(step.op === "turn_failure" && turnError !== undefined && { turnError }),
    ...(step.observation && { observation: { ...step.observation, revision: step.observation.revision * 2 + 10 * turns } }),
  }));
  const open = steps.map(step => step.observation?.state).lastIndexOf("nativeOpen") + 1;
  // Its run has started: from here on no failure before it stands.
  const started = { op: "turn_failure", laneKey, session: "one", turnError: null };
  return { opens: [started, ...steps.slice(0, open)] as never[], ends: steps.slice(open) as never[] };
}

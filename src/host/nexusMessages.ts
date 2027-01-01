// What Lens's comments ask of the local Nexus itself: to take a message, whether it has one, what has come, and who an
// agent is. Over the local socket, as the person at this computer. Nothing here passes through Python or the Gateway.
import { randomUUID } from "node:crypto";
import { LensStoreError } from "@/threads/storage/transport";
import { askNexus, nexusEndpoint, object } from "./nexusSocket";

/** `not_reached`: Nexus never saw it. `unknown`: it may have it. */
export type Taken =
  | { state: "sent"; messageId: string }
  | { state: "refused"; reason: string }
  | { state: "not_reached" | "unknown" };
export type Outgoing = {
  expectedBoot?: string;
  agentId: string; text: string;
  /** The number of this message for good. Nexus and Lens find it by this one. */
  number: string;
  /** One try is done once by Nexus. A refused one stays refused, so another try has another value. */
  tried: number;
  /** What the person is called in Nexus. */
  from: string | null;
  metadata?: Record<string, unknown>;
};
export type Incoming = {
  messageId: string; fromAgentId: string | null; from: string | null; toAgentId: string | null; body: string; at: number;
  /** The messages it answers, by ID, where Nexus passes that on. */
  answers: readonly string[];
  /** Lens's own number, on a message that Lens sent. */
  number: string | null;
};
export type Position = { at: number; messageId?: string };

export type Messages = {
  roster?(expectedBoot: string): Promise<readonly import("../lib/nexusIdentity").AgentLocation[]>;
  send(message: Outgoing): Promise<Taken>;
  /** The message with this number that went to this agent, or null when Nexus has none. */
  find(message: { agentId: string; number: string; since: number }): Promise<string | null>;
  /** The direct messages of this person after a position, oldest first. */
  after(person: string, position: Position): Promise<{ messages: Incoming[]; more: boolean }>;
  /** The agent's name now. Null when Nexus does not know it; it throws when Nexus does not answer. */
  name(agentId: string): Promise<string | null>;
};

const SEND = "message.post.send";
/** Under this name the number stands in the message's own data. */
export const NUMBER = "commentDelivery";
const PAGE = 200;
const word = (value: unknown) => typeof value === "string" && value ? value : null;

export function incoming(row: Record<string, unknown>): Incoming | null {
  const { messageId, body, createdAt } = row;
  if (typeof messageId !== "string" || !messageId || typeof body !== "string" || typeof createdAt !== "number") return null;
  let metadata: unknown = row.metadata;
  if (typeof row.metadataJson === "string") { try { metadata = JSON.parse(row.metadataJson); } catch { /* No number then. */ } }
  return { messageId, body, at: createdAt, fromAgentId: word(row.fromAgentId), from: word(row.fromName), toAgentId: word(row.toAgentId),
    answers: Array.isArray(row.answers) ? row.answers.filter((id): id is string => typeof id === "string" && !!id) : [],
    number: object(metadata) ? word(metadata[NUMBER]) : null };
}

export function nexusMessages(home: string): Messages {
  async function query(method: string, params: object) {
    const { result, error } = await askNexus(await nexusEndpoint(home), { mode: "query", method, params });
    if (error) throw new LensStoreError("unavailable", "Nexus did not answer: " + error.message);
    return object(result) ? result : {};
  }
  async function page(params: object) {
    const { items } = await query("local.messages.page", { kind: "dm", ascending: true, limit: PAGE, ...params });
    if (!Array.isArray(items)) throw new LensStoreError("invalid_response", "Unexpected answer of the local Nexus");
    return { messages: items.flatMap(row => object(row) ? incoming(row) ?? [] : []), more: items.length >= PAGE };
  }
  return {
    async send({ agentId, text, number, tried, from, metadata, expectedBoot }) {
      let answer;
      try {
        const endpoint = await nexusEndpoint(home);
        if (expectedBoot && endpoint.daemonBootId !== expectedBoot) return { state: "not_reached" };
        answer = await askNexus(endpoint, { mode: "command", commandId: randomUUID(), kind: SEND, idempotencyKey: number + ":" + tried,
          params: { to: { verb: "dm", agentId }, body: text, mention: [], metadata: { ...metadata, [NUMBER]: number }, idempotencyKey: number } }, from ?? undefined);
      } catch (error) {
        return { state: error instanceof LensStoreError && error.kind === "not_sent" ? "not_reached" : "unknown" };
      }
      if (answer.error) return { state: "refused", reason: answer.error.message || "Nexus did not take it." };
      const messageId = object(answer.result) ? word(answer.result.messageId) : null;
      return messageId ? { state: "sent", messageId } : { state: "unknown" };
    },
    async find({ agentId, number, since }) {
      for (let position: Position = { at: since - 1 };;) {
        const { messages, more } = await page({ participant: agentId, afterCreatedAt: position.at, ...(position.messageId ? { afterMessageId: position.messageId } : {}) });
        const found = messages.find(message => message.number === number && message.toAgentId === agentId);
        if (found) return found.messageId;
        const last = messages.at(-1);
        if (!more || !last) return null;
        position = { at: last.at, messageId: last.messageId };
      }
    },
    after: (person, { at, messageId }) => page({ participant: person, afterCreatedAt: at, ...(messageId ? { afterMessageId: messageId } : {}) }),
    async roster(expectedBoot) {
      const endpoint = await nexusEndpoint(home);
      // The signed IPC visit uses the daemon epoch. The roster reports the
      // event stream UUID in both daemonBootId and livePosition.bootId.
      if (!expectedBoot || endpoint.daemonBootId !== expectedBoot ||
          typeof endpoint.nodeId !== "string" || !endpoint.nodeId.trim()) {
        throw new LensStoreError("unavailable", "Could not confirm local Nexus endpoint");
      }
      const { result, error } = await askNexus(endpoint, { mode: "query", method: "agents.roster", params: {} });
      if (error || !object(result) || result.nodeId !== endpoint.nodeId ||
          typeof result.daemonBootId !== "string" || !result.daemonBootId.trim() ||
          !object(result.livePosition) || result.livePosition.bootId !== result.daemonBootId ||
          !Array.isArray(result.agents)) {
        throw new LensStoreError("unavailable", "Could not confirm local Nexus agents");
      }
      return result.agents.flatMap(row => object(row) && typeof row.agentId === "string" ? [{
        agentId: row.agentId, local: row.kind === "agent" && row.computer === "local" &&
          row.node == null && row.computerName == null,
      }] : []);
    },
    async name(agentId) {
      const { result } = await askNexus(await nexusEndpoint(home), { mode: "query", method: "agent.show", params: { agentId } });
      const agent = object(result) && object(result.agent) ? result.agent : null;
      return typeof agent?.name === "string" && agent.name.trim() ? agent.name.trim() : null;
    },
  };
}

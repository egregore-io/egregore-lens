import {
  isPactMessageTurnNode,
  pactElementName,
  pactTurnDepth,
} from "./pactFormatting";
import {
  arrayValue,
  estimateTokenCountFromChars,
  objectValue,
  stringValue,
  truncateDebugText,
  type ComparableContextMessage,
} from "../helpers";
import { requestMessagePayload, requestMessageRole } from "./tokenAccounting";

export function extractPactComparableMessages(
  value: unknown,
): ComparableContextMessage[] {
  const root = objectValue(value);
  if (!root) return [];
  const turns: Record<string, unknown>[] = [];

  const visit = (node: unknown) => {
    const record = objectValue(node);
    if (!record) return;
    if (isPactMessageTurnNode(record)) turns.push(record);
    for (const child of arrayValue(record.children)) visit(child);
    const content = record.content;
    if (Array.isArray(content)) {
      for (const child of content) visit(child);
    }
  };

  visit(root);

  const chronologicalTurns = [...turns].sort((left, right) => {
    const leftDepth = pactTurnDepth(left);
    const rightDepth = pactTurnDepth(right);
    if (leftDepth == null || rightDepth == null) return 0;
    // PACT depth 0 is the present message. Chronological transcript order is
    // oldest history first, then newer history, then d0 last.
    return rightDepth - leftDepth;
  });

  return chronologicalTurns
    .map((turn) => {
      const text = collectPactMessageText(turn);
      if (!text) return null;
      const role =
        stringValue(turn.role) ?? stringValue(turn.author) ?? "message";
      const id = stringValue(turn.id);
      return {
        turn,
        role,
        id,
        text,
      };
    })
    .filter(
      (
        message,
      ): message is {
        turn: Record<string, unknown>;
        role: string;
        id: string | null;
        text: string;
      } => message != null,
    )
    .map((message, index) => ({
      index,
      label: `${index + 1}. ${pactElementName(message.turn, false)}`,
      role: message.role,
      id: message.id,
      text: message.text,
      chars: message.text.length,
      tokens: estimateTokenCountFromChars(message.text.length),
      source: "pact",
    }));
}

export function extractRequestComparableMessages(
  value: unknown,
): ComparableContextMessage[] {
  const root = objectValue(value);
  if (!root) return [];
  const messages: ComparableContextMessage[] = [];

  const pushMessage = (label: string, role: string, payload: unknown) => {
    const text = requestComparableText(payload);
    messages.push({
      index: messages.length,
      label,
      role,
      id: null,
      text,
      chars: text.length,
      tokens: estimateTokenCountFromChars(text.length),
      source: "request",
    });
  };

  const system =
    root.system ?? root.system_instruction ?? root.systemInstruction;
  if (system != null) {
    pushMessage("system", "system", system);
  }

  const requestMessages = arrayValue(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      pushMessage(
        `#${index}`,
        requestMessageRole(message),
        requestMessagePayload(message),
      );
    });
    return messages;
  }

  const contents = arrayValue(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      pushMessage(
        `content ${index}`,
        requestMessageRole(content),
        requestMessagePayload(content),
      );
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  const nestedMessages = arrayValue(nestedRequest?.messages);
  if (nestedMessages.length > 0) {
    nestedMessages.forEach((message, index) => {
      pushMessage(
        `request #${index}`,
        requestMessageRole(message),
        requestMessagePayload(message),
      );
    });
  }

  const nestedContents = arrayValue(nestedRequest?.contents);
  nestedContents.forEach((content, index) => {
    pushMessage(
      `request content ${index}`,
      requestMessageRole(content),
      requestMessagePayload(content),
    );
  });

  return messages;
}

export function isPactComparableSkipNode(
  node: Record<string, unknown>,
): boolean {
  const nodeType = stringValue(node.componentType) ?? stringValue(node.nodeType) ?? stringValue(node.type) ?? "";
  if (
    [
      "tool_call",
      "ToolCall",
      "scaffold_call",
      "tool_result",
      "ToolResult",
      "scaffold_result",
    ].includes(nodeType)
  ) {
    return true;
  }
  const scaffold = stringValue(node.scaffold);
  if (scaffold) return true;
  const metadata = objectValue(node.metadata);
  const aux = objectValue(metadata?.aux);
  return aux?.scaffold === "true";
}

export function collectPactMessageText(turn: Record<string, unknown>): string {
  const parts: string[] = [];
  const visit = (node: unknown) => {
    const record = objectValue(node);
    if (!record || isPactComparableSkipNode(record)) return;

    const content = record.content;
    if (typeof content === "string") {
      parts.push(content);
      return;
    }

    const org = record.org;
    if (typeof org === "string") {
      parts.push(org);
    } else {
      const orgObject = objectValue(org);
      const orgText = orgObject?.text;
      if (typeof orgText === "string") parts.push(orgText);
    }

    for (const child of arrayValue(record.children)) visit(child);
    if (Array.isArray(content)) {
      for (const child of content) visit(child);
    }
  };

  visit(turn);
  return parts.join("").trim();
}

export function requestComparableText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) {
    return value.map(requestComparableText).filter(Boolean).join("\n");
  }

  const record = objectValue(value);
  if (!record) return "";

  const textLike = record.text ?? record.input ?? record.output;
  if (typeof textLike === "string") return textLike;

  const content = record.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return requestComparableText(content);

  const parts = record.parts ?? record.contents;
  if (Array.isArray(parts)) return requestComparableText(parts);

  try {
    return JSON.stringify(record, null, 2);
  } catch {
    return String(record);
  }
}

export function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function formatComparisonDebugValue(
  pactMessages: ComparableContextMessage[],
  requestMessages: ComparableContextMessage[],
  maxChars: number,
): string {
  const rowCount = Math.max(pactMessages.length, requestMessages.length);
  if (rowCount === 0) return "";
  const lines: string[] = [];
  lines.push("PACT TEXT VS PROVIDER REQUEST");
  lines.push(`PACT messages: ${pactMessages.length}`);
  lines.push(`Request messages: ${requestMessages.length}`);
  lines.push("");
  for (let index = 0; index < rowCount; index += 1) {
    const pact = pactMessages[index];
    const request = requestMessages[index];
    lines.push(`--- Pair ${index + 1} ---`);
    lines.push(
      `[PACT] ${pact ? `${pact.role} ${pact.id ?? ""}`.trim() : "(missing)"}`,
    );
    lines.push(pact?.text ?? "");
    lines.push(`[REQUEST] ${request ? request.role : "(missing)"}`);
    lines.push(request?.text ?? "");
    lines.push("");
  }
  return truncateDebugText(lines.join("\n"), maxChars);
}

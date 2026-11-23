// Lens commands over Nexus: one envelope for every structured message (see
// lensCommands.md beside this file). A message body that is ONE JSON object
//
//   {"type": "<command type>", "source": "<origin>", "payload": {"id": "...", ...}}
//
// is a Lens command when its type is registered (lensCommandRegistry.ts) and
// its payload passes that type's reader. Anything else, including an
// unknown type or an invalid payload, stays an ordinary message.

/** A command body is bounded (C34's 64 KiB of UTF-8); a longer message is never read as one. */
export const MAX_COMMAND_BYTES = 65_536;

function tooLong(body: string): boolean {
  if (body.length > MAX_COMMAND_BYTES) return true;
  return body.length * 3 > MAX_COMMAND_BYTES && new TextEncoder().encode(body).length > MAX_COMMAND_BYTES;
}

const TYPE_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MAX_TYPE_CHARS = 32;
const MAX_SOURCE_CHARS = 64;
const MAX_ID_CHARS = 128;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const ID_RE = /^\S+$/;

export type LensCommandEnvelope = {
  type: string;
  source: string;
  payload: Record<string, unknown>;
  /** payload.id: what the command is about. */
  id: string;
  /** Plain text after a first-line object, for types that allow it; else null. */
  trailingText: string | null;
};

/** What a reader may need from the message that carried the command. */
export type LensCommandContext = {
  /** The message's time (epoch ms). */
  when: number;
};

export type LensCommandDefinition<T> = {
  /** Kebab-case name, unique in the registry. */
  type: string;
  /** One line: what the command does (the registry table in lensCommands.md). */
  description: string;
  /** The object may be the first line, followed by plain text (message-thread replies). */
  allowsTrailingText?: boolean;
  /** The type's payload rules: its value, or null to leave the message plain. */
  read(envelope: LensCommandEnvelope, context: LensCommandContext): T | null;
};

export function defineLensCommand<T>(definition: LensCommandDefinition<T>): LensCommandDefinition<T> {
  if (!TYPE_RE.test(definition.type) || definition.type.length > MAX_TYPE_CHARS) {
    throw new Error(`Invalid Lens command type: ${definition.type}`);
  }
  return definition;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The envelope a message body carries, by the rules every type shares, or
 * null. The body is one JSON object with exactly type, source and payload;
 * the object may also be the first line with plain text after it (whether
 * that is allowed is the type's choice).
 */
export function parseLensCommandEnvelope(body: string): LensCommandEnvelope | null {
  if (typeof body !== "string" || tooLong(body)) return null;
  const text = body.trimStart();
  if (!text.startsWith("{")) return null;
  let value: unknown;
  let trailingText: string | null = null;
  try {
    value = JSON.parse(text.trimEnd());
  } catch {
    const newline = text.indexOf("\n");
    if (newline < 0) return null;
    try {
      value = JSON.parse(text.slice(0, newline));
    } catch {
      return null;
    }
    trailingText = text.slice(newline + 1);
  }
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !("type" in value) || !("source" in value) || !("payload" in value)) return null;
  const { type, source, payload } = value;
  if (typeof type !== "string" || type.length > MAX_TYPE_CHARS || !TYPE_RE.test(type)) return null;
  if (typeof source !== "string" || !source.trim() || source.length > MAX_SOURCE_CHARS || CONTROL_RE.test(source)) {
    return null;
  }
  if (!isRecord(payload)) return null;
  const id = payload.id;
  if (typeof id !== "string" || id.length > MAX_ID_CHARS || !ID_RE.test(id) || CONTROL_RE.test(id)) return null;
  return { type, source, payload, id, trailingText };
}

/** One type's value from a message body, or null (wrong type, invalid, or plain). */
export function readLensCommandOfType<T>(
  definition: LensCommandDefinition<T>,
  body: string,
  context: LensCommandContext,
): T | null {
  const envelope = parseLensCommandEnvelope(body);
  if (!envelope || envelope.type !== definition.type) return null;
  if (envelope.trailingText !== null && !definition.allowsTrailingText) return null;
  try {
    return definition.read(envelope, context);
  } catch {
    return null;
  }
}

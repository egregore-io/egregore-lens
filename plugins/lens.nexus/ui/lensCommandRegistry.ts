// The Lens command registry: every command type the Nexus plugin reads from a
// message. Adding a type is one entry here plus where it is drawn (see
// lensCommands.md). The order is the order of the table in that note.
import { ASK_USER_COMMAND } from "./askUserCommand";
import {
  parseLensCommandEnvelope,
  readLensCommandOfType,
  type LensCommandContext,
  type LensCommandDefinition,
} from "./lensCommands";
import { MESSAGE_THREAD_COMMAND } from "./messageThread";

export const LENS_COMMAND_TYPES: readonly LensCommandDefinition<unknown>[] = [
  MESSAGE_THREAD_COMMAND,
  ASK_USER_COMMAND,
];

const REGISTRY = new Map(LENS_COMMAND_TYPES.map((definition) => [definition.type, definition]));
if (REGISTRY.size !== LENS_COMMAND_TYPES.length) throw new Error("Duplicate Lens command type");

/** The registered command a message carries, or null (unknown type or invalid: a plain message). */
export function readLensCommand(
  body: string,
  context: LensCommandContext,
): { type: string; value: unknown } | null {
  const envelope = parseLensCommandEnvelope(body);
  const definition = envelope ? REGISTRY.get(envelope.type) : undefined;
  if (!definition) return null;
  const value = readLensCommandOfType(definition, body, context);
  return value === null ? null : { type: definition.type, value };
}

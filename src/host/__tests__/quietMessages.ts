import type { Messages } from "../nexusMessages";

/** A Nexus that takes nothing and has nothing, where a test is about something else. */
export const quietMessages: Messages = {
  send: async () => ({ state: "not_reached" }), find: async () => null, after: async () => ({ messages: [], more: false }), name: async () => null,
};

export const NEEDS_YOU_SCHEMA_SUBJECT = "needs_you.schema";
export const NEEDS_YOU_SCHEMA_MUTATION_ID = "needs_you.schema.v2";
export const NEEDS_YOU_SUBJECT = "needs_you.items";

export const needsYouTables = [
  {
    name: "needs_you_items",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "type", type: "TEXT", notNull: true },
      { name: "status", type: "TEXT", notNull: true, default: "open" },
      { name: "project_id", type: "TEXT" },
      { name: "agent_id", type: "TEXT", notNull: true },
      { name: "agent_name", type: "TEXT", notNull: true, default: "" },
      { name: "reason", type: "TEXT", notNull: true },
      { name: "detail", type: "TEXT", notNull: true, default: "" },
      { name: "link", type: "TEXT", notNull: true, default: "" },
      { name: "dedupe_key", type: "TEXT", notNull: true },
      { name: "version_key", type: "TEXT", notNull: true, default: "" },
      { name: "action_kind", type: "TEXT", notNull: true, default: "" },
      { name: "command", type: "TEXT" },
      { name: "cwd", type: "TEXT" },
      { name: "sign_in_url", type: "TEXT" },
      { name: "session_id", type: "TEXT" },
      { name: "message_id", type: "TEXT" },
      { name: "gateway_url", type: "TEXT" },
      { name: "ask_user_json", type: "TEXT" },
      { name: "metadata_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "revision", type: "INTEGER", notNull: true, default: 1 },
      { name: "request_count", type: "INTEGER", notNull: true, default: 1 },
      { name: "created_at", type: "REAL", notNull: true },
      { name: "updated_at", type: "REAL", notNull: true },
      { name: "last_notified_at", type: "REAL" },
      { name: "resolved_at", type: "REAL" },
      { name: "resolved_by", type: "TEXT" },
      { name: "resolution_reason", type: "TEXT", notNull: true, default: "" },
    ],
    unique: [["id"]],
  },
] as const;

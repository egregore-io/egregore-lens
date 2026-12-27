// Host table declarations for the core plugin registry and cross-plugin grants in lens.db.
export const PLUGIN_SCHEMA_SUBJECT = "plugins.schema";
export const PLUGIN_SCHEMA_MUTATION_ID = "plugins.schema.v2";
export const PLUGIN_REGISTRY_SUBJECT = "plugins.registry";

export const pluginTables = [
  {
    name: "plugin_registry",
    columns: [
      { name: "plugin_id", type: "TEXT", notNull: true },
      { name: "name", type: "TEXT", notNull: true },
      { name: "version", type: "TEXT", notNull: true },
      { name: "description", type: "TEXT" },
      { name: "namespace", type: "TEXT", notNull: true },
      { name: "folder", type: "TEXT", notNull: true },
      { name: "is_core", type: "INTEGER", notNull: true, default: 0 },
      { name: "enabled", type: "INTEGER", notNull: true, default: 1 },
      { name: "manifest_json", type: "TEXT", notNull: true },
      { name: "requires_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "provides_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "error", type: "TEXT" },
      { name: "installed_at", type: "REAL", notNull: true },
      { name: "updated_at", type: "REAL", notNull: true },
    ],
    unique: [["plugin_id"], ["namespace"]],
  },
  {
    name: "plugin_grants",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "grantee_plugin_id", type: "TEXT", notNull: true },
      { name: "owner_plugin_id", type: "TEXT", notNull: true },
      { name: "export_name", type: "TEXT", notNull: true },
      { name: "scope", type: "TEXT", notNull: true, default: "read" },
      { name: "granted_at", type: "REAL", notNull: true },
      { name: "revoked_at", type: "REAL" },
    ],
    unique: [["id"], ["grantee_plugin_id", "owner_plugin_id", "export_name"]],
  },
] as const;

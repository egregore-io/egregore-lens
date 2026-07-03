/**
 * Plugin storage — scoped, persistent, sync-read KV. Capability: `"storage"`.
 * Source: contract §2 (`ctx.storage: PluginStorage`). The scope is private to
 * the plugin id and created by the kernel; a plugin cannot address another
 * plugin's storage. Shaped here as the minimal KV surface; the kernel backs it
 * with the per-plugin storage dir (see backend `BackendHost.storage_dir`).
 */

/** Scoped persistent KV. Reads are synchronous; writes return a promise. */
export interface PluginStorage {
  has(key: string): boolean;
  get<T = unknown>(key: string): T | undefined;
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** All keys in this plugin's scope. */
  keys(): readonly string[];
  /** Clear every key in this plugin's scope. */
  clear(): Promise<void>;
}

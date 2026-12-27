import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isRemoteLensClient } from "./accountSignIn";
import type { NexusUi } from "./runtime";

/**
 * API keys for OpenCode. Nexus asks the maker and keeps the key in OpenCode; Lens passes it on
 * once and remembers only which makers have one. A key is never part of anything exported here.
 */
export type KeyMaker = "opencode" | "openai" | "anthropic" | "google" | "openrouter";
export type KeyVerdict = "works" | "refused" | "expired" | "no_credit" | "not_reached";
export type SavedKey = { maker: KeyMaker; id: string };

export const KEY_MAKERS: readonly { id: KeyMaker; name: string; page: string }[] = [
  { id: "opencode", name: "OpenCode", page: "https://opencode.ai/auth" },
  { id: "openai", name: "OpenAI", page: "https://platform.openai.com/api-keys" },
  { id: "anthropic", name: "Anthropic", page: "https://console.anthropic.com/settings/keys" },
  { id: "google", name: "Google", page: "https://aistudio.google.com/apikey" },
  { id: "openrouter", name: "OpenRouter", page: "https://openrouter.ai/settings/keys" },
];
export const makerName = (maker: KeyMaker) => KEY_MAKERS.find(({ id }) => id === maker)!.name;

/** Only beginnings that belong to one maker. A plain "sk-" is used by several. */
export function makerOfKey(typed: string): KeyMaker | null {
  if (/^sk-ant-/.test(typed)) return "anthropic";
  if (/^sk-or-/.test(typed)) return "openrouter";
  if (/^AIza/.test(typed)) return "google";
  return /^sk-(?:proj|svcacct)-/.test(typed) ? "openai" : null;
}

export function refusedKeyText(verdict: Exclude<KeyVerdict, "works">, maker: KeyMaker): string {
  const name = makerName(maker);
  switch (verdict) {
    case "refused": return `${name} does not accept this key. Copy it again, whole.`;
    case "expired": return `This key has expired. Get a new one from ${name}.`;
    case "no_credit": return `The key is right, but there is no credit left at ${name}. It is not saved yet.`;
    case "not_reached": return `Lens could not reach ${name}. The key is not saved yet.`;
  }
}

/** The bridge says these itself. Anything else could be somebody else's words. */
const OWN_WORDS = /^(?:OpenCode is not installed on this computer|Nexus lets only its owner do this, on the computer it runs on|This does not look like a whole key\. Copy it again|The connection to Nexus changed\. Try again)\.$/;
export function keyErrorText(error: unknown, fallback: string): string {
  const said = error instanceof Error ? error.message : "";
  return OWN_WORDS.test(said) ? said : fallback;
}

/** Set while somebody who had OpenCode installed by Lens has not said how to use it. */
const OWED = "lens.first-chat.opencode-connect";
export function connectOwed(): string | null {
  try { return localStorage.getItem(OWED); } catch { return null; }
}
/** `gateway` is where it was installed; null when the question is answered. */
export function oweConnect(gateway: string | null) {
  try {
    if (gateway) localStorage.setItem(OWED, gateway);
    else localStorage.removeItem(OWED);
  } catch { /* This visit only. */ }
}

type Change = { count: number; maker: KeyMaker | null };
let change: Change = { count: 0, maker: null };
const listeners = new Set<() => void>();
/** OpenCode has other models now. `maker` is the one that was connected, if one was. */
export function announceKeyChange(maker: KeyMaker | null) {
  change = { count: change.count + 1, maker };
  for (const next of [...listeners]) next();
}
const subscribe = (next: () => void) => { listeners.add(next); return () => { listeners.delete(next); }; };
export const useKeyChange = () => useSyncExternalStore(subscribe, () => change, () => change);

type Listing = {
  sourceGeneration: string;
  installed: boolean;
  providers: { providerId: KeyMaker; credentials: { id: string; kind: "api_key" | "oauth" | "other" }[] }[];
};
export type OpenCodeKeys = {
  /** `absent`: this Nexus takes no keys, and nothing of this is shown. `missing`: OpenCode is not installed there. */
  state: "reading" | "absent" | "missing" | "ready" | "refused";
  /** The refusal, when the list may not be read here. */
  problem: string | null;
  saved: readonly SavedKey[];
  /** OpenCode has a key or a sign-in from somewhere already. */
  connected: boolean;
  save(maker: KeyMaker, key: string): Promise<KeyVerdict>;
  remove(key: SavedKey): Promise<void>;
};

const ASK_AGAIN_MS = 1000;
/**
 * `patience` is how many more times to ask while no keys can be saved: right after an
 * installation Nexus can still be looking for the program.
 */
export function useOpenCodeKeys(backend: NexusUi["ctx"]["backend"], source: string, enabled: boolean, patience = 0): OpenCodeKeys {
  const [read, setRead] = useState<{ source: string; list: Listing | null; problem: string | null } | null>(null);
  const [again, reload] = useState(0);
  const { count } = useKeyChange();
  const on = enabled && !isRemoteLensClient();
  const left = useRef(patience);
  left.current = patience;
  useEffect(() => {
    if (!on) return;
    let stopped = false;
    let timer = 0;
    let tries = 0;
    async function ask() {
      let list: Listing | null = null;
      let problem: string | null = null;
      try {
        list = await backend.invoke<Listing | null>("opencode_keys", {}, { read: true });
        if (list && !Array.isArray(list.providers)) throw new Error();
      } catch (error) {
        list = null;
        problem = keyErrorText(error, "Lens could not read the OpenCode keys.");
      }
      if (stopped) return;
      if (!list?.installed && tries++ < left.current) timer = window.setTimeout(ask, ASK_AGAIN_MS);
      // A failed read says nothing about the keys that were there.
      else setRead(old => problem && old?.source === source && old.list ? old : { source, list, problem });
    }
    void ask();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [backend, source, on, count, again]);

  const known = on && read?.source === source ? read : null;
  const list = known?.list ?? null;
  const save = useCallback(async (maker: KeyMaker, key: string) => {
    if (!list) throw new Error();
    try {
      const { saved, verdict } = await backend.invoke<{ saved: boolean; verdict: KeyVerdict }>("opencode_key_save",
        { providerId: maker, apiKey: key, expectedSourceGeneration: list.sourceGeneration });
      if (saved) announceKeyChange(maker);
      return verdict;
    } catch (error) {
      reload(n => n + 1);
      throw error;
    }
  }, [backend, list]);
  const remove = useCallback(async ({ maker, id }: SavedKey) => {
    if (!list) throw new Error();
    try {
      await backend.invoke("opencode_key_remove",
        { providerId: maker, credentialId: id, expectedSourceGeneration: list.sourceGeneration });
      announceKeyChange(null);
    } catch (error) {
      reload(n => n + 1);
      throw error;
    }
  }, [backend, list]);
  return useMemo(() => ({
    state: !on ? "absent" : !known ? "reading" : list ? list.installed ? "ready" : "missing" : known.problem ? "refused" : "absent",
    problem: known?.problem ?? null,
    saved: (list?.providers ?? []).flatMap(row => row.credentials.flatMap(({ id, kind }) =>
      kind === "api_key" ? [{ maker: row.providerId, id }] : [])),
    connected: !!list?.providers.some(row => row.credentials.length),
    save, remove,
  }), [on, known, list, save, remove]);
}

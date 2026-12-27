// Editable comment reply command and instruction line stored in Lens settings.
// Changes apply from the next comment sent.
import { useSyncExternalStore } from "react";
import {
  DEFAULT_REPLY_COMMAND,
  DEFAULT_REPLY_LINE,
  type ReplyInstructionConfig,
} from "./commentMessage";

export const REPLY_INSTRUCTION_STORAGE_KEY = "lens.comments.replyInstruction";

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedValue: ReplyInstructionConfig = {
  command: DEFAULT_REPLY_COMMAND,
  line: DEFAULT_REPLY_LINE,
};

function defaultStorage(): Storage | null {
  return typeof localStorage !== "undefined" ? localStorage : null;
}

function parseConfig(raw: string | null): ReplyInstructionConfig {
  if (!raw) {
    return { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ReplyInstructionConfig> | null;
    if (!parsed || typeof parsed !== "object") {
      return { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE };
    }
    return {
      command: typeof parsed.command === "string" ? parsed.command : DEFAULT_REPLY_COMMAND,
      line: typeof parsed.line === "string" ? parsed.line : DEFAULT_REPLY_LINE,
    };
  } catch {
    return { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE };
  }
}

export function readReplyInstruction(storage?: Storage | null): ReplyInstructionConfig {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE };
  let raw: string | null = null;
  try {
    raw = store.getItem(REPLY_INSTRUCTION_STORAGE_KEY);
  } catch {
    return { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE };
  }
  if (storage === undefined) {
    if (raw === cachedRaw) return cachedValue;
    cachedRaw = raw;
    cachedValue = parseConfig(raw);
    return cachedValue;
  }
  return parseConfig(raw);
}

export function isStandardReplyInstruction(config: ReplyInstructionConfig): boolean {
  return config.command === DEFAULT_REPLY_COMMAND && config.line === DEFAULT_REPLY_LINE;
}

function notify() {
  for (const listener of [...listeners]) {
    try { listener(); } catch {}
  }
}

export function writeReplyInstruction(
  next: ReplyInstructionConfig,
  storage?: Storage | null,
): ReplyInstructionConfig {
  const store = storage === undefined ? defaultStorage() : storage;
  const value: ReplyInstructionConfig = {
    command: next.command,
    line: next.line,
  };
  if (store) {
    try {
      if (isStandardReplyInstruction(value)) {
        store.removeItem(REPLY_INSTRUCTION_STORAGE_KEY);
        if (storage === undefined) {
          cachedRaw = null;
          cachedValue = { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE };
        }
      } else {
        const serialized = JSON.stringify(value);
        store.setItem(REPLY_INSTRUCTION_STORAGE_KEY, serialized);
        if (storage === undefined) {
          cachedRaw = serialized;
          cachedValue = value;
        }
      }
    } catch {
      // Ignore quota / privacy mode storage errors.
    }
  }
  if (typeof window !== "undefined") {
    try {
      window.lensElectron?.discussions?.setReplyInstruction?.(
        isStandardReplyInstruction(value) ? null : value,
      );
    } catch {
      // Ignore IPC errors when running outside Electron.
    }
  }
  notify();
  return value;
}

export function resetReplyInstruction(storage?: Storage | null): ReplyInstructionConfig {
  return writeReplyInstruction(
    { command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE },
    storage,
  );
}

export function subscribeReplyInstruction(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === REPLY_INSTRUCTION_STORAGE_KEY) {
      cachedRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useReplyInstruction(): ReplyInstructionConfig {
  return useSyncExternalStore(
    subscribeReplyInstruction,
    () => readReplyInstruction(),
    () => ({ command: DEFAULT_REPLY_COMMAND, line: DEFAULT_REPLY_LINE }),
  );
}

import type { LoadedPluginManifest } from "@/plugin/loadManifests";

export interface ReviewedBridge {
  request(action: "list"): Promise<{ id: string; name: string; versions: { version: string; size: number }[] }[]>;
  request(action: "status", id: string): Promise<{ enabled: boolean; version: string; pending?: string } | null>;
  request(action: "load", id: string): Promise<{ item: LoadedPluginManifest; entry: string; logo: string } | null>;
  request(action: "activity", id: string, busy: boolean): Promise<void>;
  request(action: "failed" | "install", id: string, version: string): Promise<void>;
  request(action: "enable" | "disable" | "remove", id: string): Promise<void>;
  watch(listener: (id: string) => void): () => void;
}

export const reviewedUI = () => typeof window === "undefined" ? undefined : window.lensElectron?.reviewedUI;

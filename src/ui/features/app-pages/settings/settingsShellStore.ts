import { useSyncExternalStore } from "react";

/**
 * Settings shell state shared by the rail and content surfaces: the last
 * section per page (per project for project-scoped pages), the selected
 * project, and a one-shot request to reveal a row.
 */
export type SettingsFocusRequest = Readonly<{
  seq: number;
  pageId: string;
  section?: string;
  row?: string;
}>;

type ShellState = Readonly<{
  sections: Readonly<Record<string, string>>;
  projectId: string | null;
  focus: SettingsFocusRequest | null;
  /** On the phone the list of all pages is a page of its own. */
  atList: boolean;
}>;

const STORAGE_KEY = "lens.settings.shell.v1";
const listeners = new Set<() => void>();
let seq = 0;
let state: ShellState = readPersisted();

function readPersisted(): ShellState {
  const empty: ShellState = { sections: {}, projectId: null, focus: null, atList: true };
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<ShellState>;
    const sections: Record<string, string> = {};
    if (parsed.sections && typeof parsed.sections === "object") {
      for (const [key, value] of Object.entries(parsed.sections)) {
        if (typeof value === "string") sections[key] = value;
      }
    }
    return {
      sections,
      projectId: typeof parsed.projectId === "string" ? parsed.projectId : null,
      focus: null,
      atList: true,
    };
  } catch {
    return empty;
  }
}

function update(next: ShellState, persist: boolean): void {
  state = next;
  if (persist) {
    try {
      globalThis.localStorage?.setItem(
        STORAGE_KEY,
        JSON.stringify({ sections: state.sections, projectId: state.projectId }),
      );
    } catch {
      // Storage is best effort; the in-memory state still applies.
    }
  }
  for (const listener of listeners) listener();
}

function sectionKey(pageId: string, projectId?: string | null): string {
  return projectId ? `${pageId}@${projectId}` : pageId;
}

export function rememberedSettingsSection(
  pageId: string,
  projectId?: string | null,
): string | undefined {
  return state.sections[sectionKey(pageId, projectId)];
}

export function rememberSettingsSection(
  pageId: string,
  section: string,
  projectId?: string | null,
): void {
  const key = sectionKey(pageId, projectId);
  if (state.sections[key] === section) return;
  update({ ...state, sections: { ...state.sections, [key]: section } }, true);
}

export function setSettingsProjectId(projectId: string | null): void {
  if (state.projectId === projectId) return;
  update({ ...state, projectId }, true);
}

export function requestSettingsFocus(
  request: Omit<SettingsFocusRequest, "seq">,
): SettingsFocusRequest {
  seq += 1;
  const focus = { ...request, seq };
  update({ ...state, focus, atList: false }, false);
  return focus;
}

export function showSettingsList(atList = true): void {
  if (state.atList !== atList) update({ ...state, atList }, false);
}

export function clearSettingsFocus(request: SettingsFocusRequest): void {
  if (state.focus?.seq !== request.seq) return;
  update({ ...state, focus: null }, false);
}

export function subscribeSettingsShellState(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The project picked for project-scoped pages (the last one used). */
export function readSettingsProjectId(): string | null {
  return state.projectId;
}

export function useSettingsShellState(): ShellState {
  return useSyncExternalStore(subscribeSettingsShellState, () => state, () => state);
}

export function resetSettingsShellStoreForTest(): void {
  seq = 0;
  update({ sections: {}, projectId: null, focus: null, atList: true }, true);
}

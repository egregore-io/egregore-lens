import { useEffect, useState } from "react";
import { useLensRuntimeOptional } from "@/runtime";

export type ParsedMockupVersion = Readonly<{
  stem: string;
  tag: string;
  order: number;
  suffix: string;
  /** T-1773: `<stem>-vN-edit-M.html` is edit M of version N (0: not an edit). */
  edit: number;
}>;

export type MockupSiblingVersion = Readonly<{
  path: string;
  label: string;
  tag: string;
  isCurrent: boolean;
}>;

// stem, a -vN (or _vN, with a letter: v2b), then an optional -edit-N: the edit sorts after its version
// (as the folder derivation reads it, lens/domains/design_runs/folder.py).
const VERSION_STEM_RE = /^(?<stem>.+?)[-_]v(?<num>\d+)(?<suffix>[a-z]?)(?:[-_]edit[-_]?(?<edit>\d+))?\.html?$/i;

function basenameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

function parentDirectoryOf(filePath: string): string | null {
  const match = /^(.*)[\\/][^\\/]+$/.exec(filePath);
  if (!match) return null;
  if (match[1]) return match[1];
  return filePath.startsWith("/") ? "/" : null;
}

export function parseMockupVersionStem(fileName: string): ParsedMockupVersion | null {
  const match = VERSION_STEM_RE.exec(fileName);
  if (!match?.groups) return null;
  const stem = match.groups.stem.toLowerCase();
  const num = match.groups.num;
  const suffix = (match.groups.suffix ?? "").toLowerCase();
  const edit = Number(match.groups.edit ?? 0);
  return {
    stem,
    tag: edit ? `v${num}${suffix} edit ${edit}` : `v${num}${suffix}`,
    order: Number(num),
    suffix,
    edit,
  };
}

export function findSiblingVersions(
  currentPath: string,
  entries: readonly { name: string; path: string; is_dir?: boolean }[],
): readonly MockupSiblingVersion[] {
  const currentName = basenameOf(currentPath);
  const current = parseMockupVersionStem(currentName);
  if (!current) return [];

  const matches: { name: string; path: string; parsed: ParsedMockupVersion }[] = [];
  for (const entry of entries) {
    if (entry.is_dir) continue;
    const parsed = parseMockupVersionStem(entry.name);
    if (!parsed || parsed.stem !== current.stem) continue;
    matches.push({ name: entry.name, path: entry.path, parsed });
  }

  if (!matches.some((item) => item.path === currentPath)) {
    matches.push({ name: currentName, path: currentPath, parsed: current });
  }

  if (matches.length < 2) return [];

  matches.sort(
    (a, b) =>
      a.parsed.order - b.parsed.order ||
      a.parsed.suffix.localeCompare(b.parsed.suffix) ||
      a.parsed.edit - b.parsed.edit ||
      a.name.localeCompare(b.name),
  );

  return matches.map(({ name, path, parsed }) => ({
    path,
    label: name.replace(/\.html?$/i, ""),
    tag: parsed.tag,
    isCurrent: path === currentPath,
  }));
}

export function countChangedTextRuns(
  leftTexts: Record<string, string> | undefined,
  rightTexts: Record<string, string> | undefined,
): number {
  if (!leftTexts || !rightTexts) return 0;
  const keys = new Set([...Object.keys(leftTexts), ...Object.keys(rightTexts)]);
  let count = 0;
  for (const key of keys) {
    if (leftTexts[key] !== rightTexts[key]) count += 1;
  }
  return count;
}

export function useSiblingMockupVersions(path: string): readonly MockupSiblingVersion[] {
  const readTree = useLensRuntimeOptional()?.workspace?.readTree;
  const [siblings, setSiblings] = useState<readonly MockupSiblingVersion[]>([]);

  useEffect(() => {
    const currentName = basenameOf(path);
    const parentDir = parentDirectoryOf(path);
    if (!readTree || !parentDir || !parseMockupVersionStem(currentName)) {
      setSiblings([]);
      return;
    }

    let cancelled = false;
    setSiblings([]);
    void readTree(parentDir, { maxDepth: 1 })
      .then((result) => {
        if (cancelled) return;
        const children = result.root?.children ?? [];
        setSiblings(findSiblingVersions(path, children));
      })
      .catch(() => {
        if (!cancelled) setSiblings([]);
      });

    return () => {
      cancelled = true;
    };
  }, [path, readTree]);

  return siblings;
}

/**
 * Pure outline extraction for Markdown documents and source code files.
 * No DOM access: returns ordered headings or top-level/member symbols with
 * 1-based line numbers so the whole-screen Outline rail tab can jump directly
 * to any section or symbol.
 */

export type FileOutlineItem = Readonly<{
  id: string;
  label: string;
  /** 0 for top-level entries, 1+ for nested headings or class members. */
  depth: number;
  /** 1-based source line number. */
  line: number;
  kind: "heading" | "symbol";
  /** Optional grouping header (e.g. enclosing class name for methods). */
  group?: string;
}>;

export type FileOutlineKind = "markdown" | "code";

export type FileOutlineResult = Readonly<{
  kind: FileOutlineKind;
  heading: string;
  searchPlaceholder: string;
  items: readonly FileOutlineItem[];
}>;

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
]);

const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown", ".mdx"]);

function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  return name.slice(dot).toLowerCase();
}

function cleanMarkdownHeading(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]+/g, "")
    .trim();
}

export function extractMarkdownOutline(contents: string): readonly FileOutlineItem[] {
  const lines = contents.split(/\r?\n/);
  const raw: { label: string; level: number; line: number }[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence) continue;
    const match = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/);
    if (!match) continue;
    const label = cleanMarkdownHeading(match[2]!);
    if (!label) continue;
    raw.push({ label, level: match[1]!.length, line: i + 1 });
  }
  if (raw.length === 0) return [];
  const minLevel = Math.min(...raw.map((item) => item.level));
  return raw.map((item, index) => ({
    id: `h-${item.line}-${index}`,
    label: item.label,
    depth: Math.min(3, item.level - minLevel),
    line: item.line,
    kind: "heading",
  }));
}

export function extractCodeOutline(
  contents: string,
  ext: string,
): readonly FileOutlineItem[] {
  const lines = contents.split(/\r?\n/);
  const items: FileOutlineItem[] = [];

  if (ext === ".py") {
    let currentClass: string | null = null;
    let classIndent = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
      if (currentClass !== null && indent <= classIndent) {
        currentClass = null;
        classIndent = -1;
      }
      const cls = line.match(/^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/);
      if (cls) {
        currentClass = cls[2]!;
        classIndent = indent;
        items.push({
          id: `s-${i + 1}-${cls[2]}`,
          label: cls[2]!,
          depth: 0,
          line: i + 1,
          kind: "symbol",
        });
        continue;
      }
      const fn = line.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (fn && (indent === 0 || (currentClass !== null && indent > classIndent))) {
        items.push({
          id: `s-${i + 1}-${fn[2]}`,
          label: fn[2]!,
          depth: currentClass !== null && indent > classIndent ? 1 : 0,
          line: i + 1,
          kind: "symbol",
          ...(currentClass !== null && indent > classIndent ? { group: currentClass } : {}),
        });
      }
    }
    return items;
  }

  if (ext === ".rs") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const match = line.match(
        /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(fn|struct|enum|trait|mod|type|impl(?:<[^>]*>)?)\s+([A-Za-z_][A-Za-z0-9_:]*)/,
      );
      if (!match) continue;
      const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
      items.push({
        id: `s-${i + 1}-${match[2]}`,
        label: match[2]!,
        depth: indent > 0 ? 1 : 0,
        line: i + 1,
        kind: "symbol",
      });
    }
    return items;
  }

  if (ext === ".go") {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const fn = line.match(/^func\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (fn) {
        items.push({
          id: `s-${i + 1}-${fn[1]}`,
          label: fn[1]!,
          depth: 0,
          line: i + 1,
          kind: "symbol",
        });
        continue;
      }
      const ty = line.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+/);
      if (ty) {
        items.push({
          id: `s-${i + 1}-${ty[1]}`,
          label: ty[1]!,
          depth: 0,
          line: i + 1,
          kind: "symbol",
        });
      }
    }
    return items;
  }

  // TypeScript / JavaScript and C-family fallback.
  let currentClass: string | null = null;
  let braceDepth = 0;
  let classBraceDepth = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) {
      continue;
    }

    if (braceDepth === 0) {
      const decl = line.match(
        /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|type|enum|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
      );
      if (decl) {
        const keyword = decl[1]!;
        const name = decl[2]!;
        items.push({
          id: `s-${i + 1}-${name}`,
          label: name,
          depth: 0,
          line: i + 1,
          kind: "symbol",
        });
        if (keyword === "class") {
          currentClass = name;
          classBraceDepth = braceDepth + 1;
        }
      } else {
        const arrow = line.match(
          /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/,
        );
        const fnExpr = line.match(
          /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?function\b/,
        );
        const named = arrow?.[1] ?? fnExpr?.[1] ?? null;
        if (named) {
          items.push({
            id: `s-${i + 1}-${named}`,
            label: named,
            depth: 0,
            line: i + 1,
            kind: "symbol",
          });
        }
      }
    } else if (currentClass !== null && braceDepth === classBraceDepth) {
      const method = line.match(
        /^\s+(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/,
      );
      const name = method?.[1];
      if (
        name &&
        name !== "if" &&
        name !== "for" &&
        name !== "while" &&
        name !== "switch" &&
        name !== "catch" &&
        name !== "constructor"
      ) {
        items.push({
          id: `s-${i + 1}-${name}`,
          label: name,
          depth: 1,
          line: i + 1,
          kind: "symbol",
          group: currentClass,
        });
      }
    }

    for (const ch of line) {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (currentClass !== null && braceDepth < classBraceDepth) {
          currentClass = null;
          classBraceDepth = -1;
        }
      }
    }
  }

  return items;
}

export function extractFileOutline(
  path: string | null | undefined,
  contents: string | null | undefined,
): FileOutlineResult | null {
  if (!path || !contents) return null;
  const ext = extensionOf(path);
  if (MARKDOWN_EXTENSIONS.has(ext)) {
    const items = extractMarkdownOutline(contents);
    if (items.length === 0) return null;
    return {
      kind: "markdown",
      heading: "Contents",
      searchPlaceholder: "Find in the text",
      items,
    };
  }
  if (CODE_EXTENSIONS.has(ext)) {
    const items = extractCodeOutline(contents, ext);
    if (items.length === 0) return null;
    return {
      kind: "code",
      heading: "Symbols",
      searchPlaceholder: "Find a name",
      items,
    };
  }
  return null;
}

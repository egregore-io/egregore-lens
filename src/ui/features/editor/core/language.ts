import type { Extension } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";

export type EditorLanguage = "markdown" | "typescript" | "javascript" | "python" | "plain";

export function languageForPath(path: string): EditorLanguage {
  if (/\.(md|markdown|mdx)$/i.test(path)) return "markdown";
  if (/\.(ts|tsx)$/i.test(path)) return "typescript";
  if (/\.(js|jsx|mjs|cjs)$/i.test(path)) return "javascript";
  if (/\.py$/i.test(path)) return "python";
  return "plain";
}

export function languageSupport(language: EditorLanguage): Extension {
  switch (language) {
    case "markdown":
      return markdown();
    case "javascript":
      return javascript({ jsx: true, typescript: false });
    case "typescript":
      return javascript({ jsx: true, typescript: true });
    case "python":
      return python();
    case "plain":
      return [];
  }
}

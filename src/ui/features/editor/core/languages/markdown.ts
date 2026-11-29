import type { Extension } from "@codemirror/state";
import { markdown } from "@codemirror/lang-markdown";

export function markdownLanguage(): Extension {
  return markdown();
}

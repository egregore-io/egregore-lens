import type { Extension } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";

export function javascriptLanguage(): Extension {
  return javascript({ jsx: true, typescript: false });
}

export function typescriptLanguage(): Extension {
  return javascript({ jsx: true, typescript: true });
}

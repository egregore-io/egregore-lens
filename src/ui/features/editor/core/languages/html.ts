import type { Extension } from "@codemirror/state";
import { html } from "@codemirror/lang-html";

export function htmlLanguage(): Extension {
  return html({
    selfClosingTags: true,
    matchClosingTags: false,
    autoCloseTags: false,
  });
}

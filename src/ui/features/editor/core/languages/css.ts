import type { Extension } from "@codemirror/state";
import { css } from "@codemirror/lang-css";

export function cssLanguage(): Extension {
  return css();
}

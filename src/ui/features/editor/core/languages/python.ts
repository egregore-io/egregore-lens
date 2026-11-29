import type { Extension } from "@codemirror/state";
import { python } from "@codemirror/lang-python";

export function pythonLanguage(): Extension {
  return python();
}

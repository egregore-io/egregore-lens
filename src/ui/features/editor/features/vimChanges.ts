import { isolateHistory } from "@codemirror/commands";
import { EditorState, type Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { VimModule } from "../vim";

/** Installed after the Vim adapter, for this editable view only. */
export function vimChanges(module: VimModule): Extension {
  let cm: ReturnType<VimModule["getCM"]> = null;
  let changingText = false;
  return [
    ViewPlugin.define((view) => {
      cm = module.getCM(view);
      const modeChanged = ({ mode }: { mode: string }) => {
        // c and o change the document in the same operation that enters Insert.
        changingText = mode === "insert" && Boolean(cm?.curOp?.change);
      };
      const dialogChanged = () => {
        const message = cm?.state.dialog?.querySelector(".cm-vim-message");
        if (message?.textContent?.startsWith("1 lines yanked")) {
          message.textContent = message.textContent.replace(/^1 lines yanked\b/, "1 line yanked");
        }
      };
      cm?.on("vim-mode-change", modeChanged);
      cm?.on("dialog", dialogChanged);
      return {
        destroy() {
          cm?.off("vim-mode-change", modeChanged);
          cm?.off("dialog", dialogChanged);
          cm = null;
        },
      };
    }),
    EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged) return tr;
      if (changingText && (tr.isUserEvent("input") || tr.isUserEvent("delete"))) {
        // The adapter uses this history event for changes within one Vim
        // operation. Browser input, including paste, belongs to that change until Escape.
        return [{ userEvent: "input.type.compose" }, tr];
      }
      if (cm?.curOp?.isVimOp && !cm.curOp.change) {
        return [{ annotations: isolateHistory.of("before") }, tr];
      }
      return tr;
    }),
  ];
}

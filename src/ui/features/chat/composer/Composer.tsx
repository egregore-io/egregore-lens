import type { ReactNode } from "react";
import type { ComposerDraft } from "./ComposerDraft";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import "./composer.css";

// Docked composer shape: AuxiliaryChatBar wraps the composer card so it owns
// the full frame — top aux content (action cards, notices, quote/item replies,
// queued messages, working / terminal / files state), the composer input, and
// the bottom scope chip.
//
// Layout (inside AuxiliaryChatBar):
//   TOP    — conditional: action cards / notices / quotes / queued / live activity
//   MIDDLE — lens-docked-composer: the textarea + model/send chrome row
//   BOTTOM — ProjectScopeBar / WorkingDirectoryScopeBar: quiet scope chip row

export function Composer({
  defaultValue,
  onChange,
  draftStore,
  actionBand,
  noticeBand,
}: {
  defaultValue?: string;
  onChange?: (value: string) => void;
  draftStore?: ComposerDraft;
  actionBand?: ReactNode;
  noticeBand?: ReactNode;
} = {}) {
  return (
    <div className="lens-composer-root u-min-w-0">
      <div className="lens-chat-bar-column lens-composer-column u-stack">
        <AuxiliaryChatBar actionBand={actionBand} noticeBand={noticeBand} showWorkingState>
          <div className="lens-docked-composer lens-composer-shell u-stack u-relative">
            <ComposerInput defaultValue={defaultValue} onChange={onChange} draftStore={draftStore} />
          </div>
        </AuxiliaryChatBar>
      </div>
    </div>
  );
}

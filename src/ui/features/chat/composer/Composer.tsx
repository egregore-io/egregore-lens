import type { ComposerDraft } from "./ComposerDraft";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import "./composer.css";

// Docked composer shape: AuxiliaryChatBar wraps the composer card so it owns
// the full frame — top aux content (control-requests, queued messages, working
// / terminal / files state), the composer input, and the bottom scope chip.
//
// Layout (inside AuxiliaryChatBar):
//   TOP    — conditional: control-requests / queued / primary-state / details
//   MIDDLE — lens-docked-composer: the textarea + model/send chrome row
//   BOTTOM — ProjectScopeBar: quiet project-scope chip row (always rendered)

export function Composer({ defaultValue, onChange, draftStore }: { defaultValue?: string; onChange?: (value: string) => void; draftStore?: ComposerDraft } = {}) {
  return (
    <div className="lens-composer-root u-min-w-0">
      <div className="lens-chat-bar-column lens-composer-column u-stack">
        <AuxiliaryChatBar>
          <div className="lens-docked-composer lens-composer-shell u-stack u-relative">
            <ComposerInput defaultValue={defaultValue} onChange={onChange} draftStore={draftStore} />
          </div>
        </AuxiliaryChatBar>
      </div>
    </div>
  );
}

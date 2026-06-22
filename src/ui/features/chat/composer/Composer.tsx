import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import { ProjectScopeBar } from "./ProjectScopeBar";
import "./composer.css";

// Docked composer shape: Codex-style auxiliary bar above the composer card.
// The auxiliary bar is only for queue/tool sidecars; ordinary chat stays in
// the composer itself, with Stop replacing Send while the turn runs.
//
// Layout:
//   TOP    — AuxiliaryChatBar: running-task / steering items (control-requests,
//             queued messages, working / terminal / files state)
//   MIDDLE — lens-docked-composer: the textarea + model/send chrome row
//   BOTTOM — ProjectScopeBar: quiet project-scope chip row below the input

export function Composer() {
  return (
    <div className="lens-composer-root u-min-w-0">
      <div className="lens-chat-bar-column lens-composer-column u-stack">
        <AuxiliaryChatBar />
        <div className="lens-docked-composer lens-composer-shell u-stack u-relative">
          <ComposerInput />
          <ProjectScopeBar />
        </div>
      </div>
    </div>
  );
}

import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import "./composer.css";

// Docked composer shape: Codex-style auxiliary bar above the composer card.
// The auxiliary bar is only for queue/tool sidecars; ordinary chat stays in
// the composer itself, with Stop replacing Send while the turn runs.

export function Composer() {
  return (
    <div className="lens-composer-root u-min-w-0">
      <div className="lens-chat-bar-column lens-composer-column u-stack">
        <AuxiliaryChatBar />
        <div className="lens-docked-composer lens-composer-shell u-stack u-relative">
          <ComposerInput />
        </div>
      </div>
    </div>
  );
}

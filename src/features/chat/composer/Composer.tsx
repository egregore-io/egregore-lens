import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import { StepSimulatorChatBar } from "./StepSimulatorChatBar";

// Docked composer shape: Codex-style auxiliary bar above a rounded composer.
// The auxiliary bar is only for queue/tool sidecars; ordinary chat stays in
// the composer itself, with Stop replacing Send while the turn runs.

export function Composer() {
  return (
    <div className="min-w-0 px-6 pb-4 pt-2">
      <div className="lens-chat-bar-column mx-auto flex w-full min-w-0 flex-col items-stretch">
        <StepSimulatorChatBar />
        <AuxiliaryChatBar />
        <div className="lens-docked-composer relative z-10 flex flex-col gap-0.5 rounded-[22px] border border-transparent bg-card/90 px-3 pb-1.5 pt-3 shadow-[0_18px_50px_-36px_rgba(0,0,0,0.9)] transition-colors focus-within:border-border/80 focus-within:bg-card">
          <ComposerInput />
        </div>
      </div>
    </div>
  );
}

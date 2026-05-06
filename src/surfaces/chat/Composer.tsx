import { ChatDock } from "./ChatDock";
import { ComposerInput } from "./ComposerInput";

// Docked composer shape: rounded card with ChatDock on top of the textarea.
// FloatingComposer reuses ComposerInput in a different shell (status row +
// optional history drawer) — see shell/FloatingComposer.tsx.

export function Composer() {
  return (
    <div className="px-6 pb-4 pt-2">
      <div className="mx-auto flex max-w-3xl flex-col">
        <div className="flex flex-col gap-0.5 rounded-xl border border-transparent bg-card/85 px-3 pt-3 pb-1.5 transition-colors focus-within:border-border focus-within:bg-card">
          <ChatDock />
          <ComposerInput />
        </div>
      </div>
    </div>
  );
}

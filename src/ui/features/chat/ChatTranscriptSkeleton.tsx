import type { CSSProperties } from "react";
import { usePhoneLoading } from "@/lib/phoneLoading";
import { useOnScreen } from "@/ui/design/utils/useOnScreen";

export type ChatTranscriptSkeletonProps = {
  className?: string;
  topOcclusionPx?: number;
  bottomOcclusionPx?: number;
  exiting?: boolean;
  /** Seen only when the chat is not ready right away. */
  late?: boolean;
};

type SkeletonTurn =
  | { kind: "user"; width: string; secondLineWidth?: string }
  | { kind: "assistant"; lines: readonly string[] };

const SKELETON_TURNS: readonly SkeletonTurn[] = [
  { kind: "user", width: "44%" },
  { kind: "assistant", lines: ["88%", "94%", "68%"] },
  { kind: "user", width: "56%" },
  { kind: "assistant", lines: ["92%", "82%", "86%", "54%"] },
  { kind: "user", width: "38%" },
  { kind: "assistant", lines: ["84%", "62%"] },
];

/**
 * Obsidian Void message-row skeleton shown while an uncached or evicted chat
 * hydrates online. Mirrors `.lens-copilot` + `.lens-copilot__messages` +
 * `.lens-copilot__column` geometry so replacing it with real rows causes zero
 * layout shift on both desktop and phone.
 */
export function ChatTranscriptSkeleton({
  className,
  topOcclusionPx,
  bottomOcclusionPx,
  exiting = false,
  late = false,
}: ChatTranscriptSkeletonProps) {
  // A chat behind another page can stand there unloaded. Nobody waits for that one.
  const { ref, onScreen } = useOnScreen();
  usePhoneLoading(!exiting && onScreen);
  const style: CSSProperties = {};
  if (typeof topOcclusionPx === "number" && Number.isFinite(topOcclusionPx)) {
    (style as Record<string, string>)["--lens-copilot-top-occlusion"] = `${Math.max(0, Math.ceil(topOcclusionPx))}px`;
  }
  if (typeof bottomOcclusionPx === "number" && Number.isFinite(bottomOcclusionPx)) {
    (style as Record<string, string>)["--lens-copilot-bottom-occlusion"] = `${Math.max(0, Math.ceil(bottomOcclusionPx))}px`;
  }
  return (
    <section
      ref={ref}
      className={["lens-copilot", "lens-chat-skeleton-shell", className].filter(Boolean).join(" ")}
      aria-busy={exiting ? undefined : "true"}
      aria-hidden={exiting ? "true" : undefined}
      aria-label={exiting ? undefined : "Loading conversation"}
      data-testid={exiting ? "chat-transcript-skeleton-exit" : "chat-transcript-skeleton"}
      data-exiting={exiting ? "true" : undefined}
      data-late={late && !exiting ? "true" : undefined}
      style={style}
    >
      <div className="lens-copilot__messages lens-chat-skeleton-scroller" data-phone-scroll="">
        <div className="lens-copilot__column lens-chat-skeleton-column">
          {SKELETON_TURNS.map((turn, idx) =>
            turn.kind === "user" ? (
              <div key={idx} className="lens-copilot__turn lens-chat-skeleton-turn-user">
                <div
                  className="lens-chat-skeleton-bubble"
                  style={{ width: turn.width }}
                >
                  <span className="lens-chat-skeleton-bar lens-chat-skeleton-bar--bubble" />
                </div>
              </div>
            ) : (
              <div key={idx} className="lens-copilot__turn lens-chat-skeleton-turn-assistant">
                {turn.lines.map((lineWidth, lineIdx) => (
                  <span
                    key={lineIdx}
                    className="lens-chat-skeleton-bar"
                    style={{ width: lineWidth }}
                  />
                ))}
              </div>
            ),
          )}
        </div>
      </div>
    </section>
  );
}

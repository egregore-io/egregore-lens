export function ThinkingDots() {
  return (
    <div className="lens-history-thinking u-row u-gap-1" aria-label="thinking">
      <Dot delay="0ms" />
      <Dot delay="150ms" />
      <Dot delay="300ms" />
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="lens-history-thinking-dot"
      style={{ animationDelay: delay }}
    />
  );
}

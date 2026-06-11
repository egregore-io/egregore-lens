export function ThinkingDots() {
  return (
    <div className="flex items-center gap-1 text-muted-foreground" aria-label="thinking">
      <Dot delay="0ms" />
      <Dot delay="150ms" />
      <Dot delay="300ms" />
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="size-1.5 animate-pulse rounded-full bg-current [animation-duration:1.1s]"
      style={{ animationDelay: delay }}
    />
  );
}

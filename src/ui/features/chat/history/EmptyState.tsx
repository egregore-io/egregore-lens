export function EmptyState({ booting }: { booting: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center select-none">
      <p className="text-sm text-muted-foreground">
        {booting ? "Initializing session runner…" : "Start a conversation."}
      </p>
    </div>
  );
}

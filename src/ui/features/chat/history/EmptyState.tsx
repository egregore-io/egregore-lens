export function EmptyState({ booting }: { booting: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center select-none">
      <p className="max-w-[42ch] text-sm leading-6 text-muted-foreground">
        {booting
          ? "Initializing session runner..."
          : "Start with an instruction. Shell, files, notes, and tasks are mounted around this session."}
      </p>
    </div>
  );
}

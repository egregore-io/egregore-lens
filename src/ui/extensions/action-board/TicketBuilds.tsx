import { useEmbeddedSurface } from "@/ui/extensions/host";

/** The slot owns no queue state and has no dependency on a specific provider. */
export function useTicketBuilds(ticket?: string | null) {
  const Render = useEmbeddedSurface("ticket-builds");
  return Render && ticket && /^T-[1-9]\d{0,15}$/.test(ticket) ? { Render, ticket } : null;
}

export function TicketBuilds({ builds }: { builds: ReturnType<typeof useTicketBuilds> }) {
  if (!builds) return null;
  const { Render, ticket } = builds;
  return <Render key={ticket} params={{ ticket }} />;
}

export function TicketBuildLink({ builds, open }: {
  builds: NonNullable<ReturnType<typeof useTicketBuilds>>;
  open: () => void;
}) {
  const { Render, ticket } = builds;
  return <button className="ticket-build-link" type="button" onClick={open} title="Show builds">
    <Render key={ticket} params={{ ticket, compact: true }} />
  </button>;
}

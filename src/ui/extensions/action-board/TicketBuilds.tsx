import { useEmbeddedSurface } from "@/ui/extensions/host";

/** The slot owns no queue state and has no dependency on a specific provider. */
export function useTicketBuilds(ticket?: string | null) {
  const Render = useEmbeddedSurface("ticket-builds");
  return Render && ticket && /^T-[1-9]\d*$/.test(ticket) ? { Render, ticket } : null;
}

export function TicketBuilds({ builds }: { builds: ReturnType<typeof useTicketBuilds> }) {
  if (!builds) return null;
  const { Render, ticket } = builds;
  return <Render key={ticket} params={{ ticket }} />;
}

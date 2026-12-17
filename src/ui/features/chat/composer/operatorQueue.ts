import type { PendingMessage } from "@/ports";
import type { ChatQueueAddOnCapability } from "@/ui/workbench/contracts/types";

/**
 * T-974 (Owner): bus deliveries from other agents never appear in the composer
 * queue bar. They are still delivered to the agent and still show in the
 * transcript (as their signal tiles); the queue bar shows only what the
 * operator queued (own messages, steering, and TUI-typed input).
 *
 * Display only: the runtime projection, delivery and Send now are untouched.
 */
export function isBusQueueMessage(message: PendingMessage): boolean {
  return message.queueOrigin === "bus";
}

export function withoutBusQueueMessages(
  messages: PendingMessage[],
): PendingMessage[] {
  return messages.some(isBusQueueMessage)
    ? messages.filter((message) => !isBusQueueMessage(message))
    : messages;
}

type QueueView = Pick<
  ChatQueueAddOnCapability,
  "pendingMessages" | "nativeQueueSummary"
>;

/** The queue as the operator sees it: bus rows removed, and the Nexus tray /
 * overflow counts reduced by exactly the bus rows that were removed, so
 * "Sending N to agent" and "N waiting in Nexus" never count bus deliveries. */
export function selectOperatorQueue<Q extends QueueView>(queue: Q): Q {
  const pendingMessages = withoutBusQueueMessages(queue.pendingMessages);
  if (pendingMessages === queue.pendingMessages) return queue;
  const summary = queue.nativeQueueSummary;
  if (!summary) return { ...queue, pendingMessages };
  let busTrayItems = 0;
  let busTrayMessages = 0;
  let busOverflow = 0;
  for (const message of queue.pendingMessages) {
    if (!isBusQueueMessage(message)) continue;
    if (
      message.queueLocation === "nexus_overflow" ||
      message.deliveryEvidence === "nexus_overflow"
    ) {
      busOverflow += 1;
    } else if (message.queueLocation === "agent_tray") {
      busTrayItems += 1;
      busTrayMessages += message.queueMessageCount ?? 1;
    }
  }
  const trayCount = Math.max(0, summary.trayCount - busTrayItems);
  const trayMessageCount = Math.max(
    0,
    summary.trayMessageCount - busTrayMessages,
  );
  const overflowCount = Math.max(0, summary.overflowCount - busOverflow);
  // A tray flush that only carries bus deliveries is not the operator's send.
  const sending =
    summary.sending && (trayCount > 0 || pendingMessages.length > 0);
  return {
    ...queue,
    pendingMessages,
    nativeQueueSummary: {
      ...summary,
      trayCount,
      trayMessageCount,
      overflowCount,
      sending,
    },
  };
}

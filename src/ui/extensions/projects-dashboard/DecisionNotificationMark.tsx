import { useId, useRef, useState } from "react";
import { RotateCw, TriangleAlert } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { DecisionNotice } from "./projectDecisions";

export function DecisionNotificationMark({ notification, onRetried }: {
  notification: NonNullable<DecisionNotice["notification"]>;
  onRetried: (notice: DecisionNotice) => void;
}) {
  const detailsId = useId();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  return <>
    <span id={detailsId} hidden>{notification.detail}</span>
    <span role="img" aria-label="Decision notification needs attention" title={notification.detail}><TriangleAlert aria-hidden="true" /></span>
    <Button variant="quiet" size="icon-xs" aria-label="Retry decision notification" title={notification.detail} aria-describedby={detailsId} disabled={busy}
      onClick={async () => {
        if (running.current) return;
        running.current = true; setBusy(true);
        try { onRetried(await notification.retry()); } finally { running.current = false; setBusy(false); }
      }}><RotateCw aria-hidden="true" /></Button>
  </>;
}

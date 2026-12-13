// The comment composer with an owner (T-1, owner coordinator), mounted alone with the app's shipped
// stylesheets, for the Chromium geometry check (tests/browser/mention-composer-indent.mjs):
// the owner's leading chip and the field's first-line indent (T-981 r3, real-app bug A).
import "@/app/layer-order.css";
import "@/app/styles.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { CommentComposer } from "@/ui/features/comments/CommentThreadParts";
import type { CommentMentionControl, MentionCandidate } from "@/ui/features/comments/CommentMentions";

const coordinator: MentionCandidate = { key: "link-t", label: "coordinator", seed: "a_triage", pm: false, projectId: "p1" };
const worker: MentionCandidate = { key: "link-b", label: "bravo", seed: "a_bravo", pm: false, projectId: "p1" };
const mentions: CommentMentionControl = {
  candidates: [coordinator, worker],
  owner: coordinator,
  reachOf: () => ({ notified: true, reason: null }),
};

function Fixture() {
  const [value, setValue] = useState("");
  return (
    <div style={{ width: 420, padding: 16 }}>
      <CommentComposer
        label="Comment on T-1"
        sendLabel="Send to coordinator"
        value={value}
        busy={false}
        acknowledgement={null}
        onChange={setValue}
        onSend={() => undefined}
        mentions={mentions}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);

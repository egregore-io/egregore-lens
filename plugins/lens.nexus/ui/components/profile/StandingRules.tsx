// What an agent keeps in mind in every chat: written when it was made, changed here.
import { useState } from "react";
import { useQuietLayout } from "@/lib/lensTheme";
import { Button, Textarea } from "@/ui/design/primitives/controls";
import type { AgentGrants } from "../agentShared";
import { Heading, LinkButton, Note, ProfileDialog } from "./ProfileParts";

export function StandingRules({ agentId, name, grants }: { agentId: string; name: string; grants: AgentGrants }) {
  const scope = `agent:${agentId}`;
  const rules = grants.config?.scopes?.[scope]?.instructions?.trim() ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  // The setup that writes them belongs to one design; what was written is shown in all.
  const offered = useQuietLayout();
  if (!grants.config || (!rules && !offered)) return null;
  const text = draft?.trim() ?? "";
  return <section data-testid="nexus-profile-rules">
    <Heading extra={grants.readOnly ? null : <LinkButton onClick={() => setDraft(rules)}>{rules ? "Change" : "Add"}</LinkButton>}>
      Always keep in mind
    </Heading>
    <p className="nx-pf-body" style={{ whiteSpace: "pre-wrap" }}>{rules || "No rules of its own."}</p>
    {draft !== null && <ProfileDialog title="Always keep in mind" onClose={() => setDraft(null)} testId="nexus-profile-rules-edit"
      footer={<>
        <Button variant="outline" onClick={() => setDraft(null)}>Cancel</Button>
        <Button variant="primary" disabled={text === rules} onClick={() => {
          grants.write({ scope, ...(text ? { instructions: text } : { clearInstructions: true }) });
          setDraft(null);
        }}>Save</Button>
      </>}>
      <Note>{name} follows these in every chat, from its next start.</Note>
      <Textarea autoFocus aria-label="Always keep in mind" rows={6} style={{ width: "100%" }} value={draft} onChange={event => setDraft(event.currentTarget.value)} />
    </ProfileDialog>}
  </section>;
}

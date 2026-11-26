import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../transports/nativeBackend", () => ({invokeBackend:vi.fn(),invokeBackendWithDevFallback:vi.fn(),withTimeout:vi.fn()}));
import {invokeBackend} from "../transports/nativeBackend";
import {createActionDecision, updateActionDecisionMetadata, prepareDecisionOutcome, recordDecisionOutcome} from "./tauriDomains";
const row={id:"d",ref:"D-1",state:"open",revision:1,options:[]};
beforeEach(()=>vi.mocked(invokeBackend).mockReset());
it("carries descriptive kind-qualified identity and links through create and revision-checked metadata correction",async()=>{
  vi.mocked(invokeBackend).mockResolvedValueOnce(row).mockResolvedValueOnce({status:"ok",decision:{...row,revision:2}});
  const asker={kind:"agent" as const,id:"a-stable"};
  await createActionDecision({title:"Pick",asker,linked_ticket_id:"ticket"});
  expect(invokeBackend).toHaveBeenLastCalledWith("projects.action_decision_create",{title:"Pick",asker,linked_ticket_id:"ticket"});
  await updateActionDecisionMetadata("d",1,{asker:null});
  expect(invokeBackend).toHaveBeenLastCalledWith("projects.action_decision_metadata_update",{id:"d",expected_revision:1,asker:null});
});
it("uses decision outcome commands without a comment thread dependency",async()=>{
  const recipient={project_id:"p",kind:"nexus-agent",source:"gateway",target_id:"a-stable"};
  vi.mocked(invokeBackend).mockResolvedValue({id:"out",decision_id:"d",answer_id:"answer",recipient,body:"Decided D-1: Yes",delivery_key:"key",status:"pending"});
  await prepareDecisionOutcome("d",2,recipient);
  expect(invokeBackend).toHaveBeenLastCalledWith("projects.action_decision_outcome_prepare",{id:"d",expected_revision:2,recipient});
  await recordDecisionOutcome("out",{status:"accepted_by_bus",provider_id:"lens.nexus",message_id:"m1"});
  expect(invokeBackend).toHaveBeenLastCalledWith("projects.action_decision_outcome_receipt",{id:"out",status:"accepted_by_bus",provider_id:"lens.nexus",message_id:"m1"});
});

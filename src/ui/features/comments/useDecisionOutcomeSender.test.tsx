// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDecisionOutcomeSender } from "./useDecisionOutcomeSender";
const state = vi.hoisted(() => ({ runtime: { actionItems: { prepareDecisionOutcome: vi.fn(), recordDecisionOutcome: vi.fn() } } }));
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => state.runtime }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
it("delivers a recorded outcome directly even after its discussion has closed, and retries the same message", async () => {
  const target = { linkId:"trisha",label:"trisha",state:"online" as const,recipient:{projectId:"p",kind:"nexus-agent",source:"s",targetId:"trisha"} };
  const message = { id:"out", status:"pending", recipient:{project_id:"p",kind:"nexus-agent",source:"s",target_id:"trisha"}, body:"Decided D-1: Yes", delivery_key:"out-key" };
  const api = state.runtime.actionItems;
  api.prepareDecisionOutcome.mockResolvedValue(message); api.recordDecisionOutcome.mockImplementation(async (_id, receipt) => ({...message,...receipt}));
  const delivery = {targets:[target],projectManagerLinkId:"other",assigneeLinkId:null,unavailableReason:null,
    send:vi.fn().mockResolvedValueOnce({status:"refused",reason:"offline"}).mockResolvedValue({status:"accepted",providerId:"lens.nexus",messageId:"m1"})};
  const view = renderHook(() => useDecisionOutcomeSender({id:"decision",projectId:"p",asker:{kind:"agent",id:"trisha"}}, delivery));
  expect(view.result.current.recipientLabel).toBe("trisha");
  const first = await view.result.current.notify(2);
  expect(first.ok).toBe(false);
  expect(api.recordDecisionOutcome).toHaveBeenLastCalledWith("out",expect.objectContaining({status:"failed"}));
  expect((await view.result.current.notify(2)).ok).toBe(true);
  expect(delivery.send.mock.calls.map(call => call[1])).toEqual([{text:message.body,key:message.delivery_key},{text:message.body,key:message.delivery_key}]);
});

it("keeps the click's original asker when metadata changes before the recorded callback runs", async () => {
  const alpha={linkId:"alpha",label:"alpha",state:"online" as const,recipient:{projectId:"p",kind:"nexus-agent",source:"s",targetId:"alpha"}};
  const beta={...alpha,linkId:"beta",label:"beta",recipient:{...alpha.recipient,targetId:"beta"}};
  const message={id:"original",answer_id:"answer",recipient:{project_id:"p",kind:"nexus-agent",source:"s",target_id:"alpha"},body:"Original answer",delivery_key:"original-key",status:"pending"};
  const api=state.runtime.actionItems;
  api.prepareDecisionOutcome.mockResolvedValue(message);api.recordDecisionOutcome.mockResolvedValue({...message,status:"accepted_by_bus"});
  const delivery={targets:[alpha,beta],projectManagerLinkId:"alpha",assigneeLinkId:null,unavailableReason:null,send:vi.fn().mockResolvedValue({status:"accepted",providerId:"fake",messageId:"m1"})};
  const hook=renderHook(({asker})=>useDecisionOutcomeSender({id:"decision",projectId:"p",asker:{kind:"agent",id:asker}},delivery),{initialProps:{asker:"alpha"}});
  const clicked=hook.result.current;
  hook.rerender({asker:"beta"});
  expect((await clicked.notify(2,{recipientKey:clicked.recipientKey})).ok).toBe(true);
  expect(delivery.send).toHaveBeenCalledWith(alpha,{text:message.body,key:message.delivery_key});
});

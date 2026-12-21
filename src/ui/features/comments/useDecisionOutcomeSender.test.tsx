// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useDecisionOutcomeSender } from "./useDecisionOutcomeSender";
const state = vi.hoisted(() => ({ runtime: { actionItems: { prepareDecisionOutcome: vi.fn(), recordDecisionOutcome: vi.fn() } } }));
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => state.runtime }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
it("delivers a recorded outcome directly even after its discussion has closed, and retries the same message", async () => {
  const target = { linkId:"triage",label:"triage",state:"online" as const,recipient:{projectId:"p",kind:"nexus-agent",source:"s",targetId:"triage"} };
  const message = { id:"out", status:"pending", recipient:{project_id:"p",kind:"nexus-agent",source:"s",target_id:"triage"}, body:"Decided D-1: Yes", delivery_key:"out-key" };
  const api = state.runtime.actionItems;
  api.prepareDecisionOutcome.mockResolvedValue(message); api.recordDecisionOutcome.mockImplementation(async (_id, receipt) => ({...message,...receipt}));
  const delivery = {targets:[target],projectManagerLinkId:"other",ownerLinkId:null,unavailableReason:null,
    send:vi.fn().mockResolvedValueOnce({status:"refused",reason:"offline"}).mockResolvedValue({status:"accepted",providerId:"lens.nexus",messageId:"m1"})};
  const view = renderHook(() => useDecisionOutcomeSender({id:"decision",projectId:"p",asker:{kind:"agent",id:"triage"}}, delivery));
  expect(view.result.current.recipientLabel).toBe("triage");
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
  const delivery={targets:[alpha,beta],projectManagerLinkId:"alpha",ownerLinkId:"alpha",unavailableReason:null,send:vi.fn().mockResolvedValue({status:"accepted",providerId:"fake",messageId:"m1"})};
  const hook=renderHook(({asker})=>useDecisionOutcomeSender({id:"decision",projectId:"p",asker:{kind:"agent",id:asker}},delivery),{initialProps:{asker:"alpha"}});
  const clicked=hook.result.current;
  hook.rerender({asker:"beta"});
  expect((await clicked.notify(2,{recipientKey:clicked.recipientKey})).ok).toBe(true);
  expect(delivery.send).toHaveBeenCalledWith(alpha,{text:message.body,key:message.delivery_key});
});

it("delivers outcome to an unlinked live headed agent in rosterTargets and reports unreachable askers", async () => {
  const reviewerDirect = {
    linkId: '["direct-agent:lens.nexus","http://127.0.0.1:4100","[\\"agt_scout\\",null]"]',
    label: "scout",
    state: "online" as const,
    unlinked: true,
    direct: { providerId: "lens.nexus", gatewayUrl: "http://127.0.0.1:4100", agentId: "agt_scout", node: null },
    recipient: { projectId: "", kind: "direct-agent:lens.nexus", source: "http://127.0.0.1:4100", targetId: '["agt_scout",null]' },
  };
  const message = {
    id: "out-direct",
    status: "pending",
    recipient: { project_id: "", kind: "direct-agent:lens.nexus", source: "http://127.0.0.1:4100", target_id: '["agt_scout",null]' },
    body: "Decided D-81: Yes",
    delivery_key: "out-direct-key",
  };
  const api = state.runtime.actionItems;
  api.prepareDecisionOutcome.mockResolvedValue(message);
  api.recordDecisionOutcome.mockResolvedValue({ ...message, status: "accepted_by_bus" });
  const delivery = {
    targets: [],
    rosterTargets: [reviewerDirect],
    projectManagerLinkId: null,
    ownerLinkId: reviewerDirect.linkId,
    unavailableReason: null,
    send: vi.fn().mockResolvedValue({ status: "accepted", providerId: "lens.nexus", messageId: "m_direct" }),
  };

  // Legacy name-only asker "reviewer" resolves to live unlinked headed roster target.
  const liveView = renderHook(() =>
    useDecisionOutcomeSender({ id: "d81", projectId: "p1", asker: { kind: "agent", id: "scout" } }, delivery),
  );
  expect(liveView.result.current.recipientLabel).toBe("scout");
  expect(liveView.result.current.unreachableReason).toBeNull();
  expect((await liveView.result.current.notify(2)).ok).toBe(true);
  expect(delivery.send).toHaveBeenCalledWith(reviewerDirect, { text: message.body, key: message.delivery_key });

  // Missing asker surfaces explicit unreachableReason instead of silent drop.
  const missingView = renderHook(() =>
    useDecisionOutcomeSender({ id: "d82", projectId: "p1", asker: { kind: "agent", id: "ghost" } }, delivery),
  );
  expect(missingView.result.current.recipientLabel).toBeNull();
  expect(missingView.result.current.unreachableReason).toContain("The owner ghost isn't a live agent");
});

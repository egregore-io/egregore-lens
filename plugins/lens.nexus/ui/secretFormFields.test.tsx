// @vitest-environment jsdom
// T-465: secret form fields are masked and submitted exactly (Bravo HOLD 3930d0e controls).
import {cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import {createChatPlaneContract} from "@/plugin/chat-plane";
import {ChatContractProvider} from "@/ui/features/chat/chatContractContext";
import {AuxiliaryChatBar} from "@/ui/features/chat/composer/AuxiliaryChatBar";
import {usePermissionControls} from "./permissionControls";
import type {LaneHookRequest} from "./hookRequests";

afterEach(cleanup);
for (const [name, secret, other] of [["plain",false,false],["secret",true,false],["secret-other",true,true],["secret-other-without-options",true,true],["explicit-secret-other",false,true]] as const) {
  it(name, async () => {
    const lane={gatewayUrl:"http://example.invalid",sessionId:"s",agentId:"a"};
    const prop={type:"string",title:"Answer",description:"Enter answer",
      ...(secret ? {_meta:{isSecret:true}}:{}),
      ...(other && name !== "secret-other-without-options" ? {oneOf:[{const:"x",title:"x"}],default:"x"}:{})};
    const row: LaneHookRequest={...lane,runtimeId:"s",harness:"codex",streamIncarnation:"inc",offerSeq:1,
      requestId:"codex-q:test",method:"elicitation/create",mode:"form",message:"Questions",
      state:"pending",submitting:false,createdAtMs:Date.now(),deadlineMs:60000,deadlineAtMs:Date.now()+60000,
      requestedSchema:{type:"object",properties:{question_0:prop,...(other ? {question_0_other:{type:"string",title:"Answer (Other)",...(name === "explicit-secret-other" ? {_meta:{isSecret:true}} : {})}}:{})}}};
    const rows=[row], reply=vi.fn().mockResolvedValue(undefined);
    const store={forLane:()=>rows,watchLane:()=>()=>{},subscribe:()=>()=>{},reply,alwaysAllow:vi.fn()};
    function Bar(){
      const controls=usePermissionControls(store,lane,"Agent",true);
      const contract=createChatPlaneContract().buildConversation({identity:{chatId:"test",scope:"primary",sessionId:"s"},
        transcript:{messages:[],rows:[]},composer:{submit:vi.fn()},addOns:{controlRequests:{requests:controls?.requests??[]}}});
      return <ChatContractProvider contract={contract}><AuxiliaryChatBar/></ChatContractProvider>;
    }
    render(<Bar/>);
    const box=screen.getByLabelText(other ? "Answer (Other)" : "Answer") as HTMLInputElement;
    const sensitive = secret || name === "explicit-secret-other";
    expect.soft(box.type).toBe(sensitive ? "password":"text");
    if (sensitive) expect.soft(box.autocomplete).toBe("off");
    const typed=sensitive ? "  synthetic sample  " : "sample";
    fireEvent.change(box,{target:{value:typed}});
    fireEvent.click(screen.getByRole("button",{name:"Accept"}));
    await waitFor(()=>expect(reply).toHaveBeenCalledTimes(1));
    expect(reply.mock.calls[0][1]).toEqual({action:"accept",content:{[other?"question_0_other":"question_0"]:typed}});
  });
}

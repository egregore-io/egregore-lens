// @vitest-environment jsdom
import {cleanup,fireEvent,render,screen,waitFor} from "@testing-library/react";
import{afterEach,beforeEach,expect,it,vi}from"vitest";
import{createChatPlaneContract}from"@/plugin/chat-plane";
import{installLensRuntime,createTestRuntime}from"@/runtime";
import{ChatPanel}from"./ChatPanel";
const doors=vi.hoisted(()=>({rail:vi.fn(),board:vi.fn(()=>"fallback"),overlay:vi.fn(()=>true),layout:{state:{}}}));
vi.mock("@/stores/workbench/layout",()=>({useLayoutPortOptional:()=>doors.layout}));
vi.mock("@/plugin/taskDiscussionSideOpen",()=>({openTaskTab:doors.rail}));
vi.mock("@/plugin/ticketOpenDoor",()=>({openTicketAnywhere:doors.board}));
vi.mock("@/ui/features/references/chips/referenceOverlay",()=>({openReferenceOverlay:doors.overlay}));
vi.mock("./lens-copilot",async()=>{const{default:Markdown}=await import("./rendering/StreamdownMarkdown");return{LensChatHistory:()=> <Markdown content="Ticket links: T-301 T-156 T-399."/>};});
beforeEach(()=>{vi.clearAllMocks();vi.stubGlobal("ResizeObserver",class{observe(){}disconnect(){}});installLensRuntime(createTestRuntime({projects:{lookupRef:async(ref:string)=>({ref,kind:"task",task:{id:"id-"+ref,ref,title:ref,status:"todo",egregoreProjectId:ref==="T-399"?"lens":"nexus",updatedAt:1,createdAt:1}})}}as never));});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
function panel(){const contract=createChatPlaneContract().buildConversation({identity:{chatId:"trisha",scope:"primary"},transcript:{rows:[],messages:[]},composer:{inFlight:false,submit(){}}});return render(<ChatPanel contract={contract}/>);}
it.each(["T-301","T-156","T-399"])("opens %s from chat in this layout's rail without a mounted Board",async alias=>{
 panel();const chip=await screen.findByRole("button",{name:alias});fireEvent.click(chip);
 await waitFor(()=>expect(doors.rail).toHaveBeenCalledWith(doors.layout,alias));
 expect(doors.board).toHaveBeenCalledWith(alias,"rail",chip);expect(doors.overlay).not.toHaveBeenCalled();
});
it("retains explicit alternate popup activation from chat",async()=>{panel();fireEvent.click(await screen.findByRole("button",{name:"T-301"}),{ctrlKey:true});expect(doors.overlay).toHaveBeenCalledWith({kind:"ticket",alias:"T-301"});expect(doors.rail).not.toHaveBeenCalled();});

// @vitest-environment jsdom
import{cleanup,fireEvent,render,screen,waitFor,within}from"@testing-library/react";
import{afterEach,beforeEach,expect,it,vi}from"vitest";
import type{NexusSnapshot}from"./store";
import type{NexusUi}from"./runtime";
import type{ProjectNexusUi}from"./ProjectNexusIntegration";
import{makeDashboard}from"./components/Dashboard";
import{ProjectNexusIntegrationView}from"./ProjectNexusIntegration";
const evidence=vi.hoisted(()=>({snapshot:null as unknown as NexusSnapshot}));
vi.mock("./hooks",async original=>({...await original<object>(),useNexusSnapshot:()=>evidence.snapshot,useIdentityVersion:()=>0}));
const gateway="http://127.0.0.1:7777";
const localLoop={id:"local-schedule",name:"Local schedule",kind:"reminder",command:"Check locally",target:"Alpha",delivery:"quiet",schedule:"hourly",project:"p",made_by:"operator",origin:"managed",scheduler:"systemd",unit:"local.timer",enabled:true,last_run:null,next_run:null,result:null,attention:null,changed_at:null};
const invoke=vi.fn(async(_verb:string,_args?:unknown)=>({loops:[localLoop],candidates:[],scheduler:"systemd",companion_ready:false}));
const ui={ctx:{backend:{invoke}},store:{getSnapshot:()=>evidence.snapshot,subscribe:()=>()=>{},refresh:async()=>{}}};
const Dashboard=makeDashboard(ui as unknown as NexusUi);
const links=[{id:"alpha",project_id:"p",kind:"nexus-agent",source:gateway,target_id:"a_alpha",created_at:1},{id:"ops",project_id:"p",kind:"nexus-thread",source:gateway,target_id:"ops",created_at:1}].map(link=>({...link,role:"related",updated_at:1,metadata:{},provider_id:null,integration_id:null}));
beforeEach(()=>{invoke.mockClear();evidence.snapshot={status:{configured:true,connected:false,gatewayUrl:gateway},gatewayOffline:true,sourceEpoch:1,rosterEpoch:1,members:[{name:"Alpha",agentId:"a_alpha",sessionId:"s",agent:"codex",presence:"online",role:null,currentWork:null}],threads:[{name:"ops",members:[],lastAt:1}],runtimes:[],avatars:new Map(),conversationRevisions:{},errors:{},loading:false} as NexusSnapshot;});
afterEach(cleanup);
function host(kind:string){return kind==="project"?<ProjectNexusIntegrationView ui={ui as unknown as ProjectNexusUi} mode="expanded" projectId="p" runtimeLinks={links} selectedId={null} onSelect={()=>{}}/>:<Dashboard {...({params:{view:"loops"},updateParams:()=>{},active:true} as Parameters<typeof Dashboard>[0])}/>;}
const targetOptions=()=>within(screen.getByRole("form",{name:"New job"})).getByLabelText("Target agent").querySelectorAll("option").length;
it.each(["project","global"])("%s keeps local loop controls but offers no cached wake targets until current evidence returns",async kind=>{
 const view=render(host(kind));await screen.findByRole("button",{name:"New job"});
 if(kind==="project"){await screen.findByRole("button",{name:"Inspect Local schedule"});const actions=screen.getByRole("button",{name:"Actions for Local schedule"});fireEvent.keyDown(actions,{key:"ArrowDown"});const runNow=await screen.findByRole("menuitem",{name:"Run now"});expect(runNow.getAttribute("aria-disabled")).not.toBe("true");fireEvent.keyDown(runNow,{key:"Escape"});}
 else{fireEvent.click(await screen.findByRole("button",{name:"Inspect Local schedule"}));const page=within(await screen.findByRole("region",{name:"Inspect Local schedule"}));expect(page.getByRole("button",{name:"Run now"}).hasAttribute("disabled")).toBe(false);fireEvent.click(page.getByRole("button",{name:"Close inspector"}));invoke.mockClear();}
 expect(screen.getByRole("button",{name:"New job"}).hasAttribute("disabled")).toBe(false);fireEvent.click(screen.getByRole("button",{name:"New job"}));
 fireEvent.change(within(screen.getByRole("form",{name:"New job"})).getByLabelText("Delivery"),{target:{value:"wake"}});
 expect(targetOptions()).toBe(1);
 if(kind==="project")expect(invoke).toHaveBeenCalledWith("loops_list",{project:"p",targets:["agent:Alpha","agent:a_alpha","thread:ops"],gatewayUrl:gateway});
 fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
 evidence.snapshot={...evidence.snapshot,gatewayOffline:false,status:{...evidence.snapshot.status!,connected:true},sourceEpoch:2,rosterEpoch:1};view.rerender(host(kind));
 fireEvent.click(screen.getByRole("button",{name:"New job"}));expect(targetOptions()).toBe(1);fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
 evidence.snapshot={...evidence.snapshot,rosterEpoch:2};view.rerender(host(kind));fireEvent.click(screen.getByRole("button",{name:"New job"}));
 await waitFor(()=>expect(targetOptions()).toBeGreaterThan(1));
 expect(invoke.mock.calls.every(([verb])=>verb==="loops_list")).toBe(true);
});

it.each(["global","project"])("%s keeps an unsaved local loop through same-Gateway loss and recovery", async kind => {
  evidence.snapshot = {...evidence.snapshot, gatewayOffline:false, status:{...evidence.snapshot.status!,connected:true}};
  const view=render(host(kind));
  fireEvent.click(await screen.findByRole("button",{name:"New job"}));
  fireEvent.change(screen.getByLabelText("Name"),{target:{value:"My unsaved loop"}});
  fireEvent.change(screen.getByLabelText("Message"),{target:{value:"Preserve this reminder"}});
  evidence.snapshot={...evidence.snapshot,gatewayOffline:true,status:{...evidence.snapshot.status!,connected:false}};
  view.rerender(host(kind));
  expect(screen.queryByRole("form",{name:"New job"})).not.toBeNull();
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Preserve this reminder");
  evidence.snapshot={...evidence.snapshot,gatewayOffline:false,status:{...evidence.snapshot.status!,connected:true},rosterEpoch:2,sourceEpoch:2};
  view.rerender(host(kind));
  expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("My unsaved loop");
  // Global Jobs also reads script identities once (T-1661).
  expect(invoke.mock.calls.every(([v])=>v==="loops_list"||(kind==="global"&&v==="system_identities_list"))).toBe(true);
});

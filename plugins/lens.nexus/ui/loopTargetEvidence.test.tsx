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
const localLoop={id:"local-schedule",name:"Local schedule",kind:"reminder",command:"Check locally",target:"Sender",delivery:"quiet",schedule:"hourly",project:"p",made_by:"operator",origin:"managed",scheduler:"systemd",unit:"local.timer",enabled:true,last_run:null,next_run:null,result:null,attention:null,changed_at:null};
const invoke=vi.fn(async(verb:string,args?:unknown)=>verb==="loops_history"?{entries:[]}:{loops:[localLoop],candidates:[],scheduler:"systemd",companion_ready:!(args as {project?:string}|undefined)?.project});
const ui={ctx:{backend:{invoke}},store:{getSnapshot:()=>evidence.snapshot,subscribe:()=>()=>{},refresh:async()=>{}}};
const Dashboard=makeDashboard(ui as unknown as NexusUi);
const links=[{id:"sender",project_id:"p",kind:"nexus-agent",source:gateway,target_id:"a_sender",created_at:1},{id:"ops",project_id:"p",kind:"nexus-thread",source:gateway,target_id:"ops",created_at:1}].map(link=>({...link,role:"related",updated_at:1,metadata:{},provider_id:null,integration_id:null}));
beforeEach(()=>{invoke.mockClear();evidence.snapshot={status:{configured:true,connected:false,gatewayUrl:gateway},gatewayOffline:true,sourceEpoch:1,rosterEpoch:1,members:[{name:"Sender",agentId:"a_sender",sessionId:"s",agent:"codex",presence:"online",role:null,currentWork:null}],threads:[{name:"ops",members:[],lastAt:1}],runtimes:[],avatars:new Map(),conversationRevisions:{},errors:{},loading:false} as NexusSnapshot;});
afterEach(cleanup);
function host(kind:string){return kind==="project"?<ProjectNexusIntegrationView ui={ui as unknown as ProjectNexusUi} mode="expanded" projectId="p" runtimeLinks={links} selectedId={null} onSelect={()=>{}}/>:<Dashboard {...({params:{view:"loops"},updateParams:()=>{},active:true} as Parameters<typeof Dashboard>[0])}/>;}
const targetOptions=()=>within(screen.getByRole("form",{name:"New job"})).getByLabelText("Target agent").querySelectorAll("option").length;
it("a project keeps local loop controls but offers no cached wake targets until current evidence returns",async()=>{
 const kind="project";const view=render(host(kind));await screen.findByRole("button",{name:"New job"});
 await screen.findByRole("button",{name:"Inspect Local schedule"});const actions=screen.getByRole("button",{name:"Actions for Local schedule"});fireEvent.keyDown(actions,{key:"ArrowDown"});const runNow=await screen.findByRole("menuitem",{name:"Run now"});expect(runNow.getAttribute("aria-disabled")).not.toBe("true");fireEvent.keyDown(runNow,{key:"Escape"});
 expect(screen.getByRole("button",{name:"New job"}).hasAttribute("disabled")).toBe(false);fireEvent.click(screen.getByRole("button",{name:"New job"}));
 fireEvent.change(within(screen.getByRole("form",{name:"New job"})).getByLabelText("Delivery"),{target:{value:"wake"}});
 expect(targetOptions()).toBe(1);
 expect(invoke).toHaveBeenCalledWith("loops_list",{project:"p",targets:["agent:Sender","agent:a_sender","thread:ops"],gatewayUrl:gateway});
 fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
 evidence.snapshot={...evidence.snapshot,gatewayOffline:false,status:{...evidence.snapshot.status!,connected:true},sourceEpoch:2,rosterEpoch:1};view.rerender(host(kind));
 fireEvent.click(screen.getByRole("button",{name:"New job"}));expect(targetOptions()).toBe(1);fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
 evidence.snapshot={...evidence.snapshot,rosterEpoch:2};view.rerender(host(kind));fireEvent.click(screen.getByRole("button",{name:"New job"}));
 await waitFor(()=>expect(targetOptions()).toBeGreaterThan(1));
 expect(invoke.mock.calls.every(([verb])=>verb==="loops_list")).toBe(true);
});

it("a project keeps an unsaved local loop through same-Gateway loss and recovery", async () => {
  const kind="project";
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
  expect(invoke.mock.calls.every(([v])=>v==="loops_list")).toBe(true);
});

const onlyReads=()=>expect(invoke.mock.calls.map(([verb])=>verb).filter(verb=>!["loops_list","loops_history","system_identities_list"].includes(verb))).toEqual([]);
const whom=()=>[...(screen.getByLabelText("Whom") as HTMLSelectElement).options].map(option=>option.textContent);

it("the Jobs page offers no cached recipients until current evidence returns", async () => {
  const view=render(host("global"));
  const open=async()=>fireEvent.click(await screen.findByRole("button",{name:"New job"}));
  await open();
  // Only the recipient that a job already has.
  expect(whom()).toEqual(["Sender","nobody"]);
  fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
  evidence.snapshot={...evidence.snapshot,gatewayOffline:false,status:{...evidence.snapshot.status!,connected:true},sourceEpoch:2,rosterEpoch:1};
  view.rerender(host("global"));
  await open();
  expect(whom()).toEqual(["Sender","nobody"]);
  fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
  evidence.snapshot={...evidence.snapshot,rosterEpoch:2};
  view.rerender(host("global"));
  await open();
  await waitFor(()=>expect(whom().some(name=>name?.includes("ops"))).toBe(true));
  onlyReads();
});

it("the Jobs page keeps an unsaved job through same-Gateway loss and recovery", async () => {
  evidence.snapshot={...evidence.snapshot,gatewayOffline:false,status:{...evidence.snapshot.status!,connected:true}};
  const view=render(host("global"));
  fireEvent.click(await screen.findByRole("button",{name:"New job"}));
  fireEvent.change(screen.getByLabelText("Job name"),{target:{value:"My unsaved job"}});
  fireEvent.change(screen.getByLabelText("Command or script"),{target:{value:"scripts/keep.sh"}});
  evidence.snapshot={...evidence.snapshot,gatewayOffline:true,status:{...evidence.snapshot.status!,connected:false}};
  view.rerender(host("global"));
  expect((screen.getByLabelText("Command or script") as HTMLInputElement).value).toBe("scripts/keep.sh");
  evidence.snapshot={...evidence.snapshot,gatewayOffline:false,status:{...evidence.snapshot.status!,connected:true},rosterEpoch:2,sourceEpoch:2};
  view.rerender(host("global"));
  expect((screen.getByLabelText("Job name") as HTMLInputElement).value).toBe("My unsaved job");
  onlyReads();
});

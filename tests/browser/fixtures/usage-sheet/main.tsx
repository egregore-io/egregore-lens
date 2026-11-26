import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@/app/layer-order.css";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import { UsageStrip } from "@/ui/extensions/projects-dashboard/usage/UsageStrip";

function Workspace() {
  const pane = useRef<HTMLDivElement>(null);
  const [sidebar, setSidebar] = useState(false);
  const [chat, setChat] = useState(false);
  return <div style={{height:"100vh", display:"grid", gridTemplateRows:"48px minmax(0,1fr)"}}>
    <header>Workbench</header>
    <div style={{display:"grid", gridTemplateColumns:"145px minmax(0,1fr) 240px"}}>
      <aside><button aria-pressed={sidebar} onClick={() => setSidebar(!sidebar)}>Sidebar action</button></aside>
      <div ref={pane} className="lens-projects-dashboard lens-projects-dashboard-home">
        <div className="lens-projects-dashboard-inner"><h1>Projects Center</h1><UsageStrip paneRef={pane} /></div>
      </div>
      <aside><button aria-pressed={chat} onClick={() => setChat(!chat)}>Chat rail action</button></aside>
    </div>
  </div>;
}
createRoot(document.getElementById("root")!).render(<Workspace />);

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { readStorage, type StorageSnapshot } from "@/runtime/storage";
import { formatBytes, plates, total, tree, type Item } from "./storageLayout";
import "./storage.css";

function Lines({ index }: { index: number }) {
  return <svg aria-hidden="true" viewBox="0 0 400 500" preserveAspectRatio="xMidYMid slice" fill="none" stroke="currentColor">
    {Array.from({ length: 30 }, (_, i) => {
      const t = i / 29, y = -60 + i * 21;
      const d = [
        `M-20 ${120 + t * 300} C120 ${480 - t * 420} 260 ${60 + t * 420} 420 ${400 - t * 300}`,
        `M${40 + t * 330} -20 C${-60 + t * 250} ${190 + t * 60} ${140 + t * 180} ${300 + t * 40} 420 ${150 + t * 330}`,
        `M-20 ${y+90} L100 ${y} 200 ${y+90} 300 ${y} 420 ${y+90}`,
      ][index % 3];
      return <path key={i} d={d} vectorEffect="non-scaling-stroke" opacity={.16 + .5 * Math.abs(Math.sin(i * .13 + .3))} />;
    })}
  </svg>;
}
function amount(item: Item) {
  return (item.partial && item.size != null ? "≥ " : "") + formatBytes(item.size);
}
function Inventory({ snapshot }: { snapshot: StorageSnapshot }) {
  const top = useMemo(() => tree(snapshot.entries), [snapshot]);
  const [path, setPath] = useState<Item[]>([]);
  const [lit, highlight] = useState("");
  const [detail, show] = useState("");
  const [expanded, expand] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const [box, resize] = useState([0, 0]);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => resize([entry.contentRect.width, entry.contentRect.height]));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const at = path.at(-1);
  const items = at?.children ?? top;
  const largest = items[0]?.size || 1;
  const measured = total(top);
  const incomplete = Boolean(snapshot.incomplete) || top.some(n => n.partial);
  const disk = snapshot.disk;
  const used = disk?.localBytes ?? 0;
  const [number, unit] = formatBytes(measured).split(" ");
  const diagram = useMemo(() => plates(items, box[0], box[1]), [items, box]);
  const open = (item: Item) => {
    if (item.children) {
      setPath([...path, item]);
      show(""); expand([]); highlight("");
    } else show(detail === item.id ? "" : item.id);
  };
  const sections = at ? [["all", "Largest first"]] : [["yours","Yours"],["ours","Needed by Lens and Nexus"],["go","Can go"]];
  return <>
    <section className="st-top">
      <div className="st-sum"><b>{number}{unit && <small>{unit}</small>}</b>
        <span>{incomplete ? "Measured so far. Unknown sizes are left out." : "Used by Lens, Nexus and your agents."}</span></div>
      {disk && disk.total > 0 && used <= disk.total - disk.free && <>
        <div className="st-disk" role="img" aria-label="Space on the Lens data disk">
          <i data-part="lens" style={{ width: used / disk.total * 100 + "%" }} />
          <i data-part="rest" style={{ width: (disk.total - disk.free - used) / disk.total * 100 + "%" }} />
        </div>
        <p className="st-legend"><span data-part="lens">Measured Lens files here <b>{formatBytes(used)}</b></span>
          <span data-part="rest">Other used space <b>{formatBytes(disk.total - disk.free - used)}</b></span>
          <span data-part="free">Free <b>{formatBytes(disk.free)}</b></span></p>
      </>}
    </section>
    <nav className="st-way" aria-label="Where you are">
      {at ? <><button type="button" onClick={() => { setPath([]); show(""); expand([]); highlight(""); }}>All</button>
        {path.map((n,i) => <span key={n.id}> / {n === at ? n.name : <button type="button" onClick={() => setPath(path.slice(0,i+1))}>{n.name}</button>}</span>)}
        <em>{amount(at)}</em></> : "Everything by size"}
    </nav>
    {at?.note && <div className="st-about"><p>{at.note}</p></div>}
    <div className="st-map" ref={ref} hidden={!items.some(n => n.size)} role="group" aria-label="Picture of the storage">
      <div className="st-level" data-narrow={box[0] < 500 || undefined}>
        {diagram.map(({item,left,top,width,height}, i) => {
          const size = width > 230 && height > 130 ? "l" : width > 150 && height > 66 ? "s" : "xs";
          return <button type="button" className="st-plate" key={item.id} data-size={size} data-kind={item.group}
            data-lit={lit === item.id || undefined} data-tall={height > 62 || undefined}
            style={{left,top,width,height}} title={item.note} aria-label={item.name + ", " + amount(item)}
            onClick={() => open(item)} onMouseEnter={() => highlight(item.id)} onMouseLeave={() => highlight("")}>
            <span>{size === "l" && item.group !== "go" && <Lines index={i}/>}<b>{item.name}</b><small>{amount(item)}</small></span>
          </button>;
        })}
      </div>
    </div>
    <div className="st-list">{sections.map(([id, heading]) => {
      const rows = items.filter(item => at || item.group === id);
      if (!rows.length) return null;
      const wide = expanded.includes(id) || rows.slice(3).some(item => item.id === detail);
      return <section key={id}><h3>{heading}</h3>
        {rows.slice(0, wide ? rows.length : 3).map(item =>
          <div className="st-row" data-plain="" data-lit={lit === item.id || undefined} key={item.id}
            onMouseEnter={() => highlight(item.id)} onMouseLeave={() => highlight("")}>
            <button type="button" className="st-name" onClick={() => open(item)}><b>{item.name}</b><small>{item.note}</small></button>
            <button type="button" className="st-why" aria-label={"About " + item.name} aria-expanded={detail === item.id}
              onClick={() => show(detail === item.id ? "" : item.id)}>?</button>
            <span className="st-line"><i style={{width: 100 * (item.size ?? 0) / largest + "%"}} /></span>
            <span className="st-gb">{amount(item)}</span>
            <span className="st-do">{item.children ? <button type="button" className="st-open" aria-label={"Open " + item.name}
              onClick={() => open(item)}><ChevronRight size={16}/></button> : item.status}</span>
            {detail === item.id && <div className="st-told"><p>{item.note || "No measurement available."} {item.partial && "Some sizes are unknown."}</p></div>}
          </div>)}
        {!wide && rows.length > 3 && <Button variant="ghost" onClick={() => expand([...expanded,id])}>Show {rows.length - 3} more</Button>}
      </section>;
    })}</div>
  </>;
}

export function StoragePage() {
  const [snapshot, set] = useState<StorageSnapshot>();
  const [pending, wait] = useState(true);
  const [failed, fail] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    wait(true); fail(false);
    readStorage(attempt > 0).then(value => { if (current) set(value); }, () => { if (current) fail(true); })
      .finally(() => { if (current) wait(false); });
    return () => { current = false; };
  }, [attempt]);
  return <div className="st">
    <div data-settings-row="storage-overview" className="st-go" aria-live="polite">
      {pending ? "Measuring storage…" : failed ? "Could not measure storage." : snapshot && "Measured " + new Date(snapshot.measuredAt).toLocaleString()}
      <Button variant="ghost" disabled={pending} onClick={() => retry(attempt + 1)}>Refresh</Button>
    </div>
    {snapshot && <Inventory key={snapshot.measuredAt} snapshot={snapshot}/>}
  </div>;
}

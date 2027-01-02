import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import {
  clearStorageCache,
  isClearableCacheKey,
  readStorage,
  type ClearableCacheKey,
  type StorageSnapshot,
} from "@/runtime/storage";
import { descriptions, formatBytes, plates, total, tree, type Item } from "./storageLayout";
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
function explained(entry: string) {
  return <p>{entry}</p>;
}
function amount(item: Item) {
  return (item.partial && item.size != null ? "≥ " : "") + formatBytes(item.size);
}
function Inventory({
  snapshot,
  clearing,
  onClear,
}: {
  snapshot: StorageSnapshot;
  clearing: string | null;
  onClear: (key: ClearableCacheKey, name: string) => void;
}) {
  const top = useMemo(() => tree(snapshot.entries), [snapshot]);
  const [pathIds, setPathIds] = useState<string[]>([]);
  const path = useMemo(() => {
    const resolved: Item[] = [];
    let list = top;
    for (const id of pathIds) {
      const next = list.find(item => item.id === id && item.children);
      if (!next?.children) break;
      resolved.push(next);
      list = next.children;
    }
    return resolved;
  }, [top, pathIds]);
  const [lit, highlight] = useState("");
  const [detail, show] = useState("");
  const [expanded, expand] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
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
  const nexusUnsupported = snapshot.nexusStatus === "unsupported";
  const incomplete = Boolean(snapshot.incomplete) || top.some(n => n.partial);
  const disk = snapshot.disk;
  const used = disk?.localBytes ?? 0;
  const tight = Boolean(disk && disk.total > 0 && disk.free < 20_000_000_000);
  const [number, unit] = formatBytes(measured).split(" ");
  const diagram = useMemo(() => plates(items, box[0], box[1], Boolean(at)), [items, box, at]);
  const goTo = (next: Item[]) => {
    setPathIds(next.map(item => item.id));
    show(""); expand([]); highlight("");
  };
  const open = (item: Item) => {
    if (item.rest) {
      expand(["all"]);
      listRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (item.children) {
      goTo([...path, item]);
    } else if (descriptions[item.name]) show(detail === item.id ? "" : item.id);
  };
  const sections: readonly (readonly [string, string, string])[] = at
    ? [["all", "Largest first", ""]]
    : [
      ["yours", "Yours", ""],
      ["ours", nexusUnsupported ? "Needed by Lens" : "Needed by Lens and Nexus", ""],
      ["go", "Temporary", "Nothing of yours is in here"],
    ];
  const freeNote = disk && disk.total > 0
    ? (tight ? " Only " : " ") + formatBytes(disk.free) + " is free on this disk."
    : "";
  const about = at ? descriptions[at.name] : undefined;
  return <>
    <section className="st-top">
      <div className="st-sum" data-tight={tight || undefined}><b>{number}{unit && <small>{unit}</small>}</b>
        <span>{incomplete ? "Measured so far. Unknown sizes are left out." : nexusUnsupported ? "Used by Lens." : "Used by Lens, Nexus and your agents."}{freeNote}</span>
        {nexusUnsupported && <p className="st-note">Nexus sizes come with the next Nexus.</p>}</div>
      {disk && disk.total > 0 && used <= disk.total - disk.free && <>
        <div className="st-disk" role="img" aria-label="Space on the Lens data disk">
          <i data-part="lens" style={{ width: (used > 0 ? Math.max(0.6, used / disk.total * 100) : 0) + "%" }} />
          <i data-part="rest" style={{ width: (disk.total - disk.free - used) / disk.total * 100 + "%" }} />
        </div>
        <p className="st-legend"><span data-part="lens">Lens files on this disk <b>{formatBytes(used)}</b></span>
          <span data-part="rest">{nexusUnsupported ? "Other used space" : "Other space on this disk (incl. Nexus & harnesses)"} <b>{formatBytes(disk.total - disk.free - used)}</b></span>
          <span data-part="free">Free <b>{formatBytes(disk.free)}</b></span></p>
      </>}
    </section>
    <nav className="st-way" aria-label="Where you are">
      {at ? <><button type="button" onClick={() => goTo([])}>All</button>
        {path.map((n,i) => <span key={n.id}> <i>/</i> {n === at ? n.name : <button type="button" onClick={() => goTo(path.slice(0,i+1))}>{n.name}</button>}</span>)}
        <em>{amount(at)}</em></> : "Everything by size"}
    </nav>
    {(about || at?.note) && <div className="st-about">{about ? explained(about) : <p>{at?.note}</p>}</div>}
    <div className="st-map" ref={ref} hidden={!items.some(n => n.size)} role="group" aria-label="Picture of the storage">
      <div className="st-level" data-narrow={box[0] < 500 || undefined}>
        {diagram.map(({item,left,top,width,height}, i) => {
          const size = width > 230 && height > 130 ? "l" : width > 150 && height > 66 ? "s" : "xs";
          return <button type="button" className="st-plate" key={item.id} data-size={size} data-kind={item.group}
            data-lit={lit === item.id || undefined} data-tall={height > 62 || undefined} data-rest={item.rest || undefined}
            style={{left,top,width,height}} title={descriptions[item.name] ?? item.note}
            aria-label={item.rest ? "Show all " + items.filter(n => n.size && n.size > 0).length + ", " + item.name + ", " + amount(item) : item.name + ", " + amount(item)}
            onClick={() => open(item)} onMouseEnter={() => highlight(item.id)} onMouseLeave={() => highlight("")}>
            <span>{size === "l" && !item.rest && item.group !== "go" && <Lines index={i}/>}<b>{item.name}</b><small>{amount(item)}</small></span>
          </button>;
        })}
      </div>
    </div>
    <div className="st-list" ref={listRef}>{sections.map(([id, heading, hint]) => {
      const rows = items.filter(item => at || item.group === id);
      if (!rows.length) return null;
      const wide = expanded.includes(id) || rows.slice(3).some(item => item.id === detail);
      return <section key={id}><h3>{heading}{hint && <span>{hint}</span>}</h3>
        {rows.slice(0, wide ? rows.length : 3).map(item => {
          const info = descriptions[item.name];
          return <div className="st-row" data-plain="" data-lit={lit === item.id || undefined} key={item.id}
            onMouseEnter={() => highlight(item.id)} onMouseLeave={() => highlight("")}>
            <button type="button" className="st-name" onClick={() => open(item)}><b>{item.name}</b><small>{item.note}</small></button>
            {info ? <button type="button" className="st-why" aria-label={"What is " + item.name + "?"} aria-expanded={detail === item.id}
              onClick={() => show(detail === item.id ? "" : item.id)}>?</button> : <i />}
            <span className="st-line"><i style={{width: 100 * (item.size ?? 0) / largest + "%"}} /></span>
            <span className="st-gb">{amount(item)}</span>
            <span className="st-do">{item.children
              ? <button type="button" className="st-open" aria-label={"Open " + item.name}
                  onClick={() => open(item)}><ChevronRight size={16}/></button>
              : isClearableCacheKey(item.id) && (item.size ?? 0) > 0
                ? <Button variant="ghost" disabled={clearing !== null}
                    onClick={() => onClear(item.id as ClearableCacheKey, item.name)}>
                    {clearing === item.id ? "Clearing…" : "Clear"}
                  </Button>
                : item.status}</span>
            {info && detail === item.id && <div className="st-told">{explained(info)}</div>}
          </div>;
        })}
        {!wide && rows.length > 3 && <Button variant="ghost" onClick={() => expand([...expanded,id])}>Show {rows.length - 3} more</Button>}
      </section>;
    })}</div>
  </>;
}

export function StoragePage() {
  const [snapshot, set] = useState<StorageSnapshot>();
  const [pending, wait] = useState(true);
  const [failed, fail] = useState(false);
  const [clearing, setClearing] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    wait(true); fail(false);
    readStorage(attempt > 0).then(value => { if (current) set(value); }, () => { if (current) fail(true); })
      .finally(() => { if (current) wait(false); });
    return () => { current = false; };
  }, [attempt]);
  const handleClear = async (key: ClearableCacheKey, name: string) => {
    setClearing(key);
    setNotice("");
    try {
      const result = await clearStorageCache(key);
      fail(false);
      set(result.snapshot);
      setNotice(
        result.measuredDeltaBytes && result.measuredDeltaBytes > 0
          ? `Cleared ${name}. Measured size dropped by ${formatBytes(result.measuredDeltaBytes)}.`
          : `Cleared ${name}.`,
      );
    } catch {
      setNotice(`Could not clear ${name}.`);
    } finally {
      setClearing(null);
    }
  };
  const refreshFailed = Boolean(snapshot && !pending && failed);
  return <div className="st" data-settings-row="storage-overview">
    {snapshot && <div className="st-go" data-failed={refreshFailed || undefined} aria-live="polite" role={refreshFailed ? "alert" : undefined}>
      {pending
        ? "Measuring storage…"
        : refreshFailed
          ? `Could not refresh storage. Showing sizes from ${new Date(snapshot.measuredAt).toLocaleString()}.`
          : notice || "Measured " + new Date(snapshot.measuredAt).toLocaleString()}
      <Button variant="ghost" disabled={pending || clearing !== null} onClick={() => { setNotice(""); retry(attempt + 1); }}>
        {refreshFailed ? "Try again" : "Refresh"}
      </Button>
    </div>}
    {!snapshot && pending && <section className="st-state" aria-busy="true">
      <h3>Measuring storage</h3>
      <p>Checking how much space Lens and Nexus keep on this computer.</p>
      <div className="st-skel" aria-hidden="true"><i /><i /><i /></div>
    </section>}
    {!snapshot && !pending && failed && <section className="st-state" role="alert">
      <h3>Could not read storage</h3>
      <p>Lens could not read the storage sizes on this computer.</p>
      <Button variant="secondary" onClick={() => retry(attempt + 1)}>Try again</Button>
    </section>}
    {snapshot && <Inventory snapshot={snapshot} clearing={clearing} onClear={handleClear}/>}
  </div>;
}

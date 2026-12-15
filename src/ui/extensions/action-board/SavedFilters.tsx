import { useEffect, useMemo, useState } from "react";
import { createExtensionStorage } from "@/ui/extensions/host";
import { humanPriorityLabel, humanTaskTypeLabel, humanUiPartLabel } from "@/lib/humanLabels";
import { EMPTY_LIST_FILTER, facets, type ListFilter, type SummaryFilter } from "./actionBoardListModel";
import { isLegacyHierarchyKind, PRIORITY_LABEL, type ActionPriority } from "./actionBoardModel";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";

const storage = createExtensionStorage("action-board", {phoneScoped:true});
const groups = ["types", "tags", "priorities", "assignees"] as const;
const labels = {types:"Type", tags:"Label", priorities:"Priority", assignees:"Owner"};
const summaries = {you:"Needs you",review:"Review",blocked:"Blocked",stale:"Stale"};
const strings = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export function restoreFilters(value: unknown): ListFilter {
  if (!value || typeof value !== "object") return EMPTY_LIST_FILTER;
  const raw = value as Record<string, unknown>;
  return {
    types:new Set(strings(raw.types).filter(value => !isLegacyHierarchyKind(value))),
    tags:new Set(strings(raw.tags)), assignees:new Set(strings(raw.assignees)),
    priorities:new Set(strings(raw.priorities).filter((v): v is ActionPriority => Object.hasOwn(PRIORITY_LABEL,v))),
    summary:typeof raw.summary === "string" && Object.hasOwn(summaries,raw.summary) ? raw.summary as SummaryFilter : null,
    facets:Object.fromEntries(facets.map(key => [key,new Set(strings(raw[key]))])),
  };
}

export function useSavedFilters(scope:string|null, view:string) {
  const key = "filters:" + JSON.stringify([scope,view]);
  const [state, set] = useState<{key:string; filter:ListFilter}>();
  const initial = useMemo(() => restoreFilters(storage.readJson(key,null)), [key]);
  useEffect(() => storage.subscribe(key, () => set({key,filter:restoreFilters(storage.readJson(key,null))})), [key]);
  return [state?.key === key ? state.filter : initial, (filter:ListFilter) => {
    set({key,filter});
    try {
      storage.writeJson(key, {summary:filter.summary,
        ...Object.fromEntries(groups.map(k => [k,[...filter[k]]])),
        ...Object.fromEntries(facets.map(k => [k,[...(filter.facets?.[k] ?? [])]]))});
    } catch { /* A private window can still filter this view. */ }
  }] as const;
}

export function FilterChips({filter,change}:{filter:ListFilter;change:(value:ListFilter)=>void}) {
  const owner = useTicketOwnerDisplay();
  const display = (value:string) => value ? owner(undefined,value).name : "None";
  const formatGroupValue = (group: (typeof groups)[number], value: string) => {
    if (!value) return "None";
    if (group === "assignees") return display(value);
    if (group === "priorities") return humanPriorityLabel(value);
    if (group === "types") return humanTaskTypeLabel(value, value);
    return value;
  };
  const formatFacetValue = (key: string, value: string) => {
    if (!value) return "None";
    if (key === "Reviewer") return display(value);
    if (key === "UI part") return humanUiPartLabel(value) || value;
    return value;
  };
  const chip = (id:string,label:string,clear:()=>void) =>
    <button type="button" key={id} aria-label={"Remove " + label} onClick={clear}>{label} ×</button>;
  return <div className="board-filter-chips" aria-label="Applied filters">
    {filter.summary && chip("summary", summaries[filter.summary],()=>change({...filter,summary:null}))}
    {groups.flatMap(group => [...filter[group]].map(value =>
      chip(group+":"+value,labels[group]+": "+formatGroupValue(group, value),()=>{
        const next = new Set<string>(filter[group]); next.delete(value);
        change({...filter,[group]:next});
      })))}
    {facets.flatMap(key => [...(filter.facets?.[key] ?? [])].map(value =>
      chip(key+":"+value,key+": "+formatFacetValue(key, value),()=>{
        const next = new Set(filter.facets?.[key]); next.delete(value);
        change({...filter,facets:{...filter.facets,[key]:next}});
      })))}
  </div>;
}

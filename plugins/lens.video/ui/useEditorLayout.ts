import { useCallback, useRef, useState } from "react";

export type LeftTab = "clips" | "sound" | "refs" | "plan";
export type RightTab = "changes" | "look" | "text" | "mix";
export type ActiveTool = "Auto captions" | "Cut silences" | undefined;

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export function useEditorLayout() {
  const [leftTab, setLeftTab] = useState<LeftTab>("clips");
  const [rightTab, setRightTab] = useState<RightTab>("changes");
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [drawer, setDrawer] = useState<"" | "left" | "right">("");
  const [leftWidth, setLeftWidth] = useState(344);
  const [rightWidth, setRightWidth] = useState(348);
  const [exportOpen, setExportOpen] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [compareSplit, setCompareSplit] = useState(50);
  const [audition, setAudition] = useState<"proposed" | "before">("proposed");
  const [zoom, setZoom] = useState(1);
  const [snap, setSnap] = useState(true);
  const [tool, setTool] = useState<ActiveTool>(undefined);
  const [showAllOutputs, setShowAllOutputs] = useState(false);

  const shellRef = useRef<HTMLDivElement>(null);

  const startResize = useCallback(
    (side: "left" | "right", startX: number, target: HTMLElement, pointerId: number) => {
      const origin = side === "left" ? leftWidth : rightWidth;
      const min = side === "left" ? 236 : 264;
      const max = side === "left" ? 460 : 480;
      const cssVar = side === "left" ? "--lv-l" : "--lv-r";
      let latest = origin;

      try {
        target.setPointerCapture(pointerId);
      } catch {
        /* jsdom / non-capturing pointer */
      }

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        latest = clamp(side === "left" ? origin + dx : origin - dx, min, max);
        shellRef.current?.style.setProperty(cssVar, `${latest}px`);
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        if (side === "left") setLeftWidth(latest);
        else setRightWidth(latest);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [leftWidth, rightWidth],
  );

  const selectLeftTab = useCallback((tab: LeftTab) => {
    setLeftTab(tab);
    setLeftOpen(true);
  }, []);

  const selectRightTab = useCallback((tab: RightTab) => {
    setTool(undefined);
    setRightTab(tab);
    setRightOpen(true);
  }, []);

  const toggleDrawer = useCallback((side: "left" | "right") => {
    setDrawer((cur) => (cur === side ? "" : side));
  }, []);

  return {
    shellRef,
    leftTab,
    rightTab,
    leftOpen,
    rightOpen,
    drawer,
    leftWidth,
    rightWidth,
    exportOpen,
    comparing,
    compareSplit,
    audition,
    zoom,
    snap,
    tool,
    showAllOutputs,
    setLeftTab: selectLeftTab,
    setRightTab: selectRightTab,
    setLeftOpen,
    setRightOpen,
    setDrawer,
    toggleDrawer,
    setExportOpen,
    setComparing,
    setCompareSplit,
    setAudition,
    setZoom,
    setSnap,
    setTool,
    setShowAllOutputs,
    startResize,
  };
}

export type EditorLayoutState = ReturnType<typeof useEditorLayout>;

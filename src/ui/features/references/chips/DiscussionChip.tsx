import {
  useCallback,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { lensRuntimeVisitFor, useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { discussionOwner } from "../discussionOwners";
import { openDiscussionReference } from "../openDiscussionReference";
import { shownDiscussion } from "../references";
import { useChipActivation } from "./chipViewport";
import { MessageMark, ReferenceChip } from "./ReferenceChip";
import { ReferencePeek } from "./ReferencePeek";
import { ReferenceMenu } from "./kindChips";
import { loadDiscussionReference, type DiscussionTarget } from "./discussionReference";
import { useReferenceData } from "./referenceData";

/** A discussion is clickable only after its own subject and alias are confirmed in this runtime. */
export function DiscussionChip({ written, children }: { written: string; children: ReactNode }) {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const activation = useChipActivation();
  const pendingNodeRef = useRef<HTMLElement | null>(null);
  const readyNodeRef = useRef<HTMLElement | null>(null);
  const restoreFocusOnReadyRef = useRef(false);
  const key = visit !== null ? `ref:discussion:${visit}:${written}` : null;
  const state = useReferenceData<DiscussionTarget>(
    key && layout ? key : null,
    async (signal) => {
      const data = await loadDiscussionReference(written, runtime, signal);
      return data ? { status: "ready", data } : { status: "missing" };
    },
    {
      enabled: activation.active,
      priority: activation.engaged ? "high" : "normal",
      cancelIfQueued: true,
      retryNonce: activation.engageNonce,
    },
  );
  const isReady = Boolean(layout && state?.status === "ready");
  if (
    isReady &&
    pendingNodeRef.current !== null &&
    typeof document !== "undefined" &&
    document.activeElement === pendingNodeRef.current
  ) {
    restoreFocusOnReadyRef.current = true;
  }
  const setPendingNode = useCallback(
    (node: HTMLSpanElement | null) => {
      pendingNodeRef.current = node;
      activation.ref(node);
    },
    [activation.ref],
  );
  const setReadyNode = useCallback(
    (node: HTMLElement | null) => {
      readyNodeRef.current = node;
      activation.ref(node);
    },
    [activation.ref],
  );
  useLayoutEffect(() => {
    if (!isReady || !restoreFocusOnReadyRef.current) return;
    restoreFocusOnReadyRef.current = false;
    const target = readyNodeRef.current;
    if (!target || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active === null || active === document.body || active === document.documentElement) {
      target.focus({ preventScroll: true });
    }
  }, [isReady]);
  // Which message it names is for Lens alone. Copying the text still gives all of it.
  const shown = shownDiscussion(written);
  const words = shown === written ? children
    : <span aria-label={shown}>{shown}<span className="lens-refchip-written" aria-hidden="true">{written.slice(shown.length)}</span></span>;
  if (!layout || state?.status === "missing") {
    return <span>{words}</span>;
  }
  if (state?.status !== "ready") {
    const checkAndOpen = () => {
      activation.engage();
      void openDiscussionReference(written, layout, undefined, runtime);
    };
    const onPendingClick = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      checkAndOpen();
    };
    const onPendingKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      checkAndOpen();
    };
    return (
      <span
        ref={setPendingNode}
        tabIndex={0}
        onPointerEnter={activation.engage}
        onFocus={activation.engage}
        onClick={onPendingClick}
        onKeyDown={onPendingKeyDown}
      >
        {words}
      </span>
    );
  }
  const discussion = state.data;
  const open = () => { void openDiscussionReference(written, layout, discussion, runtime); };
  const click = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    open();
  };
  const menu = (
    <ReferenceMenu source={{ kind: "discussion", written, expected: discussion }} link={written} id={discussion.threadId}>
      <ReferenceChip
        ref={setReadyNode}
        kind="discussion"
        referenceKind="discussion"
        written={written}
        label={shown}
        {...(shown === written ? {} : { "aria-label": shown })}
        mark={<MessageMark />}
        className="lens-ref-link"
        onPointerEnter={activation.engage}
        onFocus={activation.engage}
        onClick={click}
      />
    </ReferenceMenu>
  );
  const peek = discussionOwner(discussion.ownerKind)?.peek?.(discussion);
  return peek ? (
    <ReferencePeek key={key ?? written} anchor="text" target={{ kind: "discussion", discussion: peek }}
      actions={{ label: "Open discussion", open }} label={`${shown} preview`}>
      {menu}
    </ReferencePeek>
  ) : menu;
}

import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import { lensRuntimeVisitFor, useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { openDiscussionReference } from "../openDiscussionReference";
import { useChipActivation } from "./chipViewport";
import { MessageMark, ReferenceChip } from "./ReferenceChip";
import { ReferencePeek } from "./ReferencePeek";
import { ReferenceMenu } from "./kindChips";
import { loadDiscussionReference, type DiscussionReference } from "./discussionReference";
import { useReferenceData } from "./referenceData";

/** A discussion is clickable only after its own subject and alias are confirmed in this runtime. */
export function DiscussionChip({ written, children }: { written: string; children: ReactNode }) {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const activation = useChipActivation();
  const key = visit !== null ? `ref:discussion:${visit}:${written}` : null;
  const state = useReferenceData<DiscussionReference>(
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
  if (!layout || state?.status === "missing") {
    return <span>{children}</span>;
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
        ref={activation.ref}
        tabIndex={0}
        onPointerEnter={activation.engage}
        onFocus={activation.engage}
        onClick={onPendingClick}
        onKeyDown={onPendingKeyDown}
      >
        {children}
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
  return (
    <ReferencePeek key={key ?? written} anchor="text" target={{ kind: "discussion", discussion }}
      actions={{ label: "Open discussion", open }} label={`${written} preview`}>
      <ReferenceMenu source={{ kind: "discussion", written, expected: discussion }} link={written} id={discussion.threadId}>
        <ReferenceChip
          ref={activation.ref}
          kind="discussion"
          referenceKind="discussion"
          written={written}
          label={written}
          mark={<MessageMark />}
          className="lens-ref-link"
          onPointerEnter={activation.engage}
          onFocus={activation.engage}
          onClick={click}
        />
      </ReferenceMenu>
    </ReferencePeek>
  );
}

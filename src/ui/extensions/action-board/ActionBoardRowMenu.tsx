import { useCallback, useEffect, useRef, useState } from "react";
import { MoreHorizontal, Sparkles } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
} from "@/ui/design/primitives";
import {
  TicketCloseDialog,
  TicketCloseNoticeBanner,
  isTicketClosed,
  useTicketCloseAction,
  type TicketUpdateFn,
} from "@/ui/extensions/host";
import {
  captureBoardIntent,
  dispatchBoardGesture,
  reportBoardGesture,
  type BoardIntent,
} from "./actionBoardColumns";
import { TicketLifecycleMenuItem } from "./ActionBoardShared";
import { moveToIdeas } from "./ActionBoardIdeas";
import { actionDisplayTitle, type ActionItem } from "./actionBoardModel";
import { backendRefusalText, gestureVisit, updateActionBoardItem } from "./actionBoardStore";

/**
 * A ticket's row or card menu: Close… (Done or Abandon, with an optional
 * note) or Reopen, through the shared close controls; and Move to Ideas
 * (ruling 3: off the board and out of every count).
 */
export function BoardRowMenu({
  item,
  onCloseTicket,
  onReopenTicket,
  onMoveToIdeas,
}: {
  item: ActionItem;
  onCloseTicket: (item: ActionItem, invoker?: HTMLElement | null) => void;
  onReopenTicket: (item: ActionItem) => void;
  onMoveToIdeas?: (item: ActionItem) => void;
}) {
  const title = actionDisplayTitle(item);
  const closed = isTicketClosed(item);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openingDialogRef = useRef(false);
  return (
    <span
      className="lens-abl-row-menu"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="icon-xs"
            className="lens-abl-row-menu-btn"
            aria-label={`More actions for ${title}`}
            title="More actions"
          >
            <MoreHorizontal aria-hidden="true" className="lens-abl-i" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            if (openingDialogRef.current) {
              openingDialogRef.current = false;
              event.preventDefault();
            }
          }}
        >
          <TicketLifecycleMenuItem closed={closed} run={() => {
            if (closed) return onReopenTicket(item);
            openingDialogRef.current = true;
            onCloseTicket(item, triggerRef.current);
          }} />
          {onMoveToIdeas ? (
            <DropdownMenuItem title="Takes it off the board and out of every count" onSelect={() => onMoveToIdeas(item)}>
              <Sparkles aria-hidden="true" className="lens-abl-i" />
              Move to Ideas
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** One write of a ticket's status from a row, with the intent of the control that was pressed. */
export function writeBoardTicket(
  items: readonly ActionItem[],
  id: string,
  patch: Parameters<TicketUpdateFn>[1],
  options: Parameters<TicketUpdateFn>[2],
  intent: BoardIntent,
) {
  return dispatchBoardGesture(
    intent,
    () => updateActionBoardItem(id, patch, gestureVisit(intent), options),
    {
      currentScope: () => {
        const found = items.find((candidate) => candidate.id === id);
        return found ? found.egregoreProjectId || "" : null;
      },
    },
  );
}

type PendingRowAction = {
  nonce: number;
  kind: "close" | "reopen" | "reopen-notice";
  item: ActionItem;
  intent: BoardIntent;
  invoker: HTMLElement | null;
};

export function useBoardRowCloseHost({
  items,
  onAfterWrite,
  onError,
}: {
  items: readonly ActionItem[];
  onAfterWrite?: () => void | Promise<unknown>;
  onError?: (message: string | null) => void;
}) {
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const callbacksRef = useRef({ onAfterWrite, onError });
  callbacksRef.current = { onAfterWrite, onError };

  const [pending, setPending] = useState<PendingRowAction | null>(null);
  const [boardError, setBoardError] = useState<string | null>(null);
  const nonceRef = useRef(0);
  const reopenRunRef = useRef<number>(0);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const performUpdate: TicketUpdateFn = useCallback((id, patch, options) => {
    const active = pendingRef.current;
    const intent = active && active.item.id === id
      ? active.intent
      : captureBoardIntent(options.expectedProjectId ?? "", id);
    return writeBoardTicket(itemsRef.current, id, patch, options, intent);
  }, []);

  const closeAction = useTicketCloseAction({
    ticket: pending?.item ?? null,
    performUpdate,
    onCommitted: () => {
      void callbacksRef.current.onAfterWrite?.();
    },
  });

  const openClose = useCallback((item: ActionItem, invoker?: HTMLElement | null) => {
    nonceRef.current += 1;
    setBoardError(null);
    callbacksRef.current.onError?.(null);
    setPending({
      nonce: nonceRef.current,
      kind: "close",
      item,
      intent: captureBoardIntent(item.egregoreProjectId || "", item.id),
      invoker: invoker ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    });
  }, []);

  const openReopen = useCallback((item: ActionItem) => {
    nonceRef.current += 1;
    setBoardError(null);
    callbacksRef.current.onError?.(null);
    setPending({
      nonce: nonceRef.current,
      kind: "reopen",
      item,
      intent: captureBoardIntent(item.egregoreProjectId || "", item.id),
      invoker: null,
    });
  }, []);

  // Execute one-click Reopen once the ticket's owner link state has settled.
  useEffect(() => {
    if (!pending || pending.kind !== "reopen") return;
    if (closeAction.owner.status === "loading") return;
    if (reopenRunRef.current === pending.nonce) return;
    reopenRunRef.current = pending.nonce;
    const runNonce = pending.nonce;
    void closeAction.reopenTicket().then((result) => {
      if (pendingRef.current?.nonce !== runNonce) return;
      if (result.ok) {
        if (result.notice) {
          setPending((current) =>
            current && current.nonce === runNonce ? { ...current, kind: "reopen-notice" } : current,
          );
        } else {
          setPending(null);
        }
      }
    });
  }, [closeAction, pending]);

  // Surface a reopen error directly on the board and clear the hidden reopen target.
  useEffect(() => {
    if (!pending || pending.kind !== "reopen" || !closeAction.error) return;
    setBoardError(closeAction.error);
    callbacksRef.current.onError?.(closeAction.error);
    setPending(null);
  }, [closeAction.error, pending]);

  const dismissNotice = useCallback(() => {
    setBoardError(null);
    closeAction.clearFeedback();
    setPending((current) => (current?.kind === "reopen-notice" ? null : current));
  }, [closeAction]);

  const activeReopenNotice = pending?.kind === "reopen-notice" ? closeAction.notice : null;

  const noticeBanner = (
    <>
      {boardError && !callbacksRef.current.onError ? (
        <p className="lens-board-columns-error" role="alert">
          {boardError}
        </p>
      ) : null}
      <TicketCloseNoticeBanner
        notice={activeReopenNotice}
        retrying={closeAction.retryingNotify}
        onRetry={async () => {
          const ok = await closeAction.retryNotify();
          if (ok) setPending(null);
        }}
        onDismiss={dismissNotice}
      />
    </>
  );

  const dialog = (
    <TicketCloseDialog
      ticket={pending?.kind === "close" ? pending.item : null}
      owner={closeAction.owner}
      busy={closeAction.busy}
      retryingNotify={closeAction.retryingNotify}
      error={closeAction.error}
      doneBlocked={closeAction.doneBlocked}
      notice={closeAction.notice}
      returnFocusTo={pending?.kind === "close" ? pending.invoker : null}
      onSubmit={closeAction.closeTicket}
      onRetryNotify={closeAction.retryNotify}
      onClose={() => {
        closeAction.clearFeedback();
        setPending(null);
      }}
    />
  );

  const sendToIdeas = useCallback((item: ActionItem) => {
    const intent = captureBoardIntent(item.egregoreProjectId || "", item.id);
    setBoardError(null);
    callbacksRef.current.onError?.(null);
    reportBoardGesture(intent, moveToIdeas(item, intent), (message) => {
      setBoardError(message);
      callbacksRef.current.onError?.(message);
    }, backendRefusalText);
  }, []);

  return { openClose, openReopen, moveToIdeas: sendToIdeas, dialog, noticeBanner };
}

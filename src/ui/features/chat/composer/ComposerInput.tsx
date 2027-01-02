import { withLookedAt } from "@/lib/lookedAt";
import { clearLanding, landsAt } from "@/ui/design/motion/landing";
import { Swaps } from "@/ui/design/motion/Swaps";
import type { ComposerDraft, QueuedSend } from "./ComposerDraft";
import { useOwnWords } from "@/ui/features/chat/interactive/ownWords";
import { MAX_OTHER_CHARS } from "@/ui/features/chat/askUser/askUserModel";
import { PhoneBoxContext, PhoneBoxKey, usePhoneBoxLines, type PhoneBox } from "./phoneBox";
import { PhonePill, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { EffortSlider } from "@/ui/design/primitives/controls/EffortSlider";
import { traceComposerSend } from "@/lib/lensSendTrace";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhoneTitleSlot, type PhoneTitle } from "@/ui/workbench/frame/phoneTitleSlot";
import { getMobileConnectionStatus, subscribeMobileConnection } from "@/runtime/mobile";
import { AuxNoticeStrip } from "./AuxNoticeStrip";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import { useSharedComposerStop } from "./composerStopContext";
import {
  cloneElement,
  createContext,
  Fragment,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  AtSign,
  ArrowUp,
  Ban,
  Box,
  Brain,
  ChevronDown,
  ChevronsDownUp,
  Cpu,
  Eraser,
  FileText,
  Hash,
  Image as ImageIcon,
  Folder,
  Layers,
  Info,
  ListChecks,
  Monitor,
  MoreHorizontal,
  Paperclip,
  Plus,
  Puzzle,
  Search,
  Slash,
  Square,
  SquareTerminal,
  Terminal,
  TriangleAlert,
  User,
  Wrench,
  X,
} from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  IconButton,
  Input,
  Tooltip,
  TooltipProvider,
} from "@/ui/design/primitives";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  Textarea,
} from "@/ui/design/primitives";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { hasProviderMark, modelMarkKey } from "./modelMark";
import type { ProviderUsageResult } from "@/ports";
import { useUsage, type UsageAccount, type UsageWindow } from "@/ports/usage/UsagePort";
import type { ProviderGroup } from "@/lib/types";
import {
  buildModelSearchIndex,
  modelRowText,
  prioritizeProviderGroups,
  selectModels,
} from "./modelPickerFilter";
import { placeCommandMenu, type CommandMenuPlacement } from "./commandMenuPlacement";
import { useProviderPort } from "@/stores/ai/providers";
import { useChatContract } from "../chatContractContext";
import { useComposerFoldLevel, useComposerHost } from "./composerHost";
import { AuxQuoteBand } from "./AuxiliaryChatBar";
import {
  ComposerControlsProvider,
  ComposerPlace,
  ComposerSeat,
  useBackToText,
  useComposerControls,
  useComposerFrame,
  type ComposerControls,
} from "./composerFrame";
import {
  ProjectScopeMenuRows,
  projectScopeLabel,
  projectScopeTitle,
  useProjectChoices,
} from "./projectScope";
import { ChatRowActionsContext } from "../quotes/chatReplies";
import { MentionsContext, mentionQueryAt, useCommentMentions } from "@/ui/features/mentions";
import type {
  ChatComposerCommand,
  ChatTelemetryAddOnCapability,
  ChatUsageAccount,
  ChatContract,
  ChatProjectScopeAction,
  ChatModelOptionControl,
  ChatModelOptions,
} from "@/ui/workbench/contracts";
import { fireUserAction, surfaceUserActionError } from "@/stores/userActions";
import type { ReasoningEffort } from "@/ports";
import type { ChatMediaAttachment } from "@/runtime/types/chat";
import { AttachmentTray } from "@/ui/features/chat/attachments/AttachmentTray";
import {
  createComposerInstanceId,
  extractComposerEventTargetDetail,
  isComposerElementDisplayed,
  isResolvedComposerEventOwner,
  nextComposerInteractionSequence,
  registerComposerInstance,
  useChatComposerOwner,
  type ComposerEventTargetDetail,
} from "./composerRouting";
import {
  MODEL_CANNOT_READ_IMAGES,
  SUPPORTED_ATTACHMENT_TOOLTIP,
  SUPPORTED_IMAGE_ACCEPT,
  SUPPORTED_IMAGE_TOOLTIP,
  revokeAttachmentPreview,
  stripComposerAttachment,
  useImageAttachment,
  useImageAttachmentCapability,
} from "@/ui/features/chat/attachments/useImageAttachment";

// Shared composer body: multi-line textarea + chrome row underneath. The one
// composer every chat uses, wherever its tab sits (story 2 retired the
// floating window's one-row "slim" variant with the floating window itself).

const noSubscription = () => () => {};
const commandIcons = { compact: ChevronsDownUp, model: Box, clear: Eraser };
const sourceIcons = {
  builtin: Terminal,
  project: FileText,
  user: User,
  plugin: Puzzle,
} as const;

function commandPrefix(command: ChatComposerCommand): "/" | "$" {
  return command.displayPrefix === "$" ? "$" : "/";
}

function commandOptionId(menuId: string, command: ChatComposerCommand): string {
  const prefixKey = commandPrefix(command) === "$" ? "dollar" : "slash";
  return `${menuId}-${prefixKey}-${command.name}`;
}

function parseCommandTrigger(
  draft: string,
  allowDollar: boolean,
): { prefix: "/" | "$"; query: string } | null {
  const slashMatch = draft.match(/^\/(\S*)$/);
  if (slashMatch) return { prefix: "/", query: slashMatch[1] };
  if (allowDollar) {
    const dollarMatch = draft.match(/^\$(\S*)$/);
    if (dollarMatch) return { prefix: "$", query: dollarMatch[1] };
  }
  return null;
}

function findDraftCommand(
  items: readonly ChatComposerCommand[] | undefined,
  draft: string,
): { command: ChatComposerCommand; prefix: "/" | "$" } | undefined {
  if (!items || items.length === 0) return undefined;
  const slashMatch = draft.match(/^\/(\S+)[ \t]*$/);
  if (slashMatch) {
    const command = items.find(
      (item) => commandPrefix(item) === "/" && item.name === slashMatch[1],
    );
    if (command) return { command, prefix: "/" };
  }
  const dollarMatch = draft.match(/^\$(\S+)[ \t]*$/);
  if (dollarMatch) {
    const command = items.find(
      (item) => commandPrefix(item) === "$" && item.name === dollarMatch[1],
    );
    if (command) return { command, prefix: "$" };
  }
  return undefined;
}

function filterAndOrderCommands(
  items: readonly ChatComposerCommand[],
  query: string,
): readonly ChatComposerCommand[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return items.some((command) => command.recent)
      ? [
          ...items.filter((command) => command.recent),
          ...items.filter((command) => !command.recent),
        ]
      : items;
  }
  const prefixMatches: ChatComposerCommand[] = [];
  const nameMatches: ChatComposerCommand[] = [];
  const descriptionMatches: ChatComposerCommand[] = [];
  for (const command of items) {
    const nameLower = command.name.toLowerCase();
    if (nameLower.startsWith(needle)) {
      prefixMatches.push(command);
    } else if (nameLower.includes(needle)) {
      nameMatches.push(command);
    } else if (command.description.toLowerCase().includes(needle)) {
      descriptionMatches.push(command);
    }
  }
  return [...prefixMatches, ...nameMatches, ...descriptionMatches];
}

export type { ComposerEventTargetDetail };

/** One guarded, asynchronous text edit. No submit or attachment authority. */
export type CaptureDraftSelection = () => {
  preview?: (text: string) => void;
  before: string;
  selection?: string;
  after: string;
  collapsed: boolean;
  current(): boolean;
  /** Fires when text/submission state invalidates this capture (never on attachment changes). */
  watchText?: (onChange: () => void) => () => void;
  replace(text: string, voiceContext?: ComposerDraft["voiceContext"]): boolean;
  /** After a replace: the span it inserted, while the draft is exactly as that replace left it. */
  inserted?: () => DraftSpanEdit | null;
} | null;
/** A guarded edit of one inserted span. Any later text edit or submit invalidates it. */
export type DraftSpanEdit = {
  current(): boolean;
  watchText(onChange: () => void): () => void;
  replace(text: string, voiceContext?: ComposerDraft["voiceContext"]): boolean;
};
export type ComposerDraftAction = (capture: CaptureDraftSelection) => ReactNode;
/** A failed or cancelled send's text back ahead of the box's current text,
 *  with a blank line between only when both have text. */
export function joinDraftTexts(first: string, rest: string): string {
  if (!first.trim()) return rest;
  if (!rest.trim()) return first;
  return `${first}\n\n${rest}`;
}

/** On an empty phone composer the draft action can replace disabled Send. */
export const PhoneDraftActionFallback = createContext<ReactElement | null>(null);

// In an idle desktop chat the first letter only enables Send. Subscribe
// here so both mounted views can skip rebuilding their menus and toolbars.
function DraftSendButton({ textRequiredFrom, ...props }: ComponentProps<typeof IconButton> & {
  textRequiredFrom?: ComposerDraft;
}) {
  const empty = useSyncExternalStore(
    textRequiredFrom?.subscribe ?? noSubscription,
    () => textRequiredFrom ? !textRequiredFrom.getSnapshot().text.trim() : false,
  );
  return <IconButton {...props} disabled={props.disabled || empty} />;
}

function DraftTextarea({
  draftStore,
  fallbackValue,
  textareaRef,
  ...props
}: Omit<ComponentProps<typeof Textarea>, "value" | "ref"> & {
  draftStore?: ComposerDraft;
  fallbackValue: string;
  textareaRef: RefObject<HTMLTextAreaElement>;
}) {
  const subscribedText = useSyncExternalStore(
    draftStore?.subscribe ?? noSubscription,
    () => (draftStore ? draftStore.getSnapshot().text : ""),
  );
  return (
    <Textarea
      ref={textareaRef}
      value={draftStore ? subscribedText : fallbackValue}
      {...props}
    />
  );
}

function DraftTextEcho({
  draftStore,
  fallbackValue,
}: {
  draftStore?: ComposerDraft;
  fallbackValue: string;
}) {
  const subscribedText = useSyncExternalStore(
    draftStore?.subscribe ?? noSubscription,
    () => (draftStore ? draftStore.getSnapshot().text : ""),
  );
  return <>{draftStore ? subscribedText : fallbackValue}</>;
}

function DraftVoicePreview({
  draftStore,
  fallbackValue,
  preview,
}: {
  draftStore?: ComposerDraft;
  fallbackValue: string;
  preview: string;
}) {
  const hasText = useSyncExternalStore(
    draftStore?.subscribe ?? noSubscription,
    () => Boolean(draftStore ? draftStore.getSnapshot().text : fallbackValue),
  );
  if (!preview || !hasText) return null;
  return (
    <div className="lens-composer-voice-preview" role="status" aria-live="polite">
      {preview}
    </div>
  );
}

function PickerError({ message }: { message: string }) {
  const { dismiss, retry, noticeRef } = useContext(PickerFeedback);
  return <div ref={noticeRef} className="lens-composer-model-note" data-tone="warning" role="alert">
    <TriangleAlert className="lens-composer-model-note-icon" aria-hidden />
    <span>{message}</span>
    {retry && <button type="button" onClick={retry}>Try again</button>}
    <button type="button" aria-label="Dismiss model notice" onClick={dismiss}>
      <X className="lens-composer-icon-sm" aria-hidden />
    </button>
  </div>;
}

function pickFailure(error: unknown, subject: string) {
  const reason = error && typeof error === "object" && "selectionFailure" in error
    ? error.selectionFailure : undefined;
  if (reason === "catalog_changed") return "Catalog changed. Reopen the picker and choose again.";
  if (reason === "offer_changed") return "Choices changed. Reopen the picker.";
  if (reason === "refused") return subject + " change refused.";
  return subject + " change unconfirmed. Check the current settings.";
}

const PickerFeedback = createContext<{
  message?: string;
  menuOpen?: boolean;
  retry?: () => void;
  noticeRef?: React.RefObject<HTMLDivElement>;
  dismiss?: () => void;
  begin: () => (message: string) => void;
}>({ begin: () => () => {} });

export function ComposerInput({
  autoFocus = false,
  composerInstanceId,
  disabled = false,
  value,
  defaultValue = "",
  draftStore,
  draftAction,
  lookedAt,
  onChange,
  onSubmit,
  placeholder,
  submitLabel = "Send",
  allowMentions = true,
}: {
  autoFocus?: boolean;
  composerInstanceId?: string;
  disabled?: boolean;
  value?: string;
  defaultValue?: string;
  draftStore?: ComposerDraft;
  draftAction?: ComposerDraftAction;
  lookedAt?: QueuedSend["lookedAt"];
  onChange?: (value: string) => void;
  onSubmit?: (
    text: string,
    attachments?: ChatMediaAttachment[],
  ) => void | Promise<void>;
  placeholder?: string;
  submitLabel?: string;
  allowMentions?: boolean;
}) {
  const contract = useChatContract();
  const phone = usePhoneLayout();
  const frame = useComposerFrame();
  const framed = frame !== null;
  const titleSlot = usePhoneTitleSlot();
  const phoneTitle = phone && (contract.addOns.profile.available || titleSlot?.agent) ? titleSlot : undefined;
  const ownWords = useOwnWords();
  const { inFlight, ready } = contract.core.lifecycle;
  const chatScopedModelCatalog =
    contract.addOns.profile.available &&
    typeof contract.addOns.profile.listModelGroups === "function";
  const steer = contract.core.composer.steer;
  const submitByDefault = contract.core.composer.defaultSubmitMode === "submit";
  const interruptAndSend =
    contract.core.composer.redirectMode === "interrupt_and_send";
  const queueAvailable = contract.addOns.queue.available;
  const canSendWhileInFlight =
    Boolean(onSubmit) || submitByDefault || Boolean(steer) || queueAvailable;
  const busySendBlocked = !onSubmit && inFlight && !canSendWhileInFlight;
  const modelAcceptsAttachments = useImageAttachmentCapability(
    activeProviderFromContract(contract),
  );
  const surfaceAttachmentCapability = contract.addOns.attachments;
  const surfaceAcceptsImages =
    surfaceAttachmentCapability.available &&
    surfaceAttachmentCapability.kinds.includes("image");
  const surfaceAcceptsFiles =
    surfaceAttachmentCapability.available &&
    surfaceAttachmentCapability.kinds.includes("file");
  const imageAttachmentUnavailableReason = !surfaceAcceptsImages
    ? surfaceAttachmentCapability.available
      ? "This conversation cannot send image attachments."
      : (surfaceAttachmentCapability.reason ??
        "This conversation cannot send image attachments.")
    : modelAcceptsAttachments === false
      ? MODEL_CANNOT_READ_IMAGES
      : null;
  const imageAttachmentActionReason = !surfaceAcceptsImages
    ? imageAttachmentUnavailableReason
    : modelAcceptsAttachments === false
      ? "This model doesn't support images"
      : null;
  const canAttachImages =
    surfaceAcceptsImages && modelAcceptsAttachments !== false;
  const canAttachFiles = surfaceAcceptsFiles;
  const attachTitle = "Add content";
  const controlled = value !== undefined;
  const [internalDraft, setInternalDraft] = useState(defaultValue);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Keep ComposerInput subscribed only to coarse draft metadata so normal
  // letter edits redraw only <DraftTextarea> instead of the full composer,
  // including when completed @mentions or /paths already appear in the draft.
  const buttonOnly = !!draftStore && !controlled && !phone && !inFlight;
  const metaCacheRef = useRef<{
    source: ReturnType<ComposerDraft["getSnapshot"]> | null;
    snapshot: {
      hasText: boolean;
      commandText: string;
      mentionText: string;
      attachments: ReturnType<ComposerDraft["getSnapshot"]>["attachments"];
      submitting: boolean;
      attachmentError: string | null;
      queued: ReturnType<ComposerDraft["getSnapshot"]>["queued"];
      held: boolean;
      flushing: boolean;
    };
  } | null>(null);
  const getComposerMeta = useCallback(() => {
    if (!draftStore) return null;
    const raw = draftStore.getSnapshot();
    const cached = metaCacheRef.current;
    const hasText = !buttonOnly && raw.text.trim().length > 0;
    if (cached?.source === raw && cached.snapshot.hasText === hasText) return cached.snapshot;
    const commandText = /^[/$]\S*[ \t]*$/.test(raw.text) ? raw.text : "";
    const rawCaret = textareaRef.current?.selectionStart;
    const caret =
      typeof rawCaret === "number" && Number.isFinite(rawCaret)
        ? Math.max(0, Math.min(rawCaret, raw.text.length))
        : raw.text.length;
    const mentionText =
      raw.text.includes("@") && mentionQueryAt(raw.text, caret) !== null
        ? raw.text
        : "";
    const prev = cached?.snapshot;
    if (
      prev &&
      prev.hasText === hasText &&
      prev.commandText === commandText &&
      prev.mentionText === mentionText &&
      prev.attachments === raw.attachments &&
      prev.submitting === raw.submitting &&
      prev.attachmentError === raw.attachmentError &&
      prev.queued === raw.queued &&
      prev.held === raw.held &&
      prev.flushing === raw.flushing
    ) {
      metaCacheRef.current = { source: raw, snapshot: prev };
      return prev;
    }
    const next = {
      hasText,
      commandText,
      mentionText,
      attachments: raw.attachments,
      submitting: raw.submitting,
      attachmentError: raw.attachmentError,
      queued: raw.queued,
      held: raw.held,
      flushing: raw.flushing,
    };
    metaCacheRef.current = { source: raw, snapshot: next };
    return next;
  }, [draftStore, buttonOnly]);
  const held = useSyncExternalStore(
    draftStore?.subscribe ?? noSubscription,
    getComposerMeta,
  );
  const useIsolatedDraft = Boolean(draftStore && !controlled);
  const fallbackDraft = controlled ? value : internalDraft;
  const draft = useIsolatedDraft ? "" : fallbackDraft;
  const draftRef = useRef(
    useIsolatedDraft ? draftStore!.getSnapshot().text : fallbackDraft,
  );
  const readDraftText = useCallback(
    () => (useIsolatedDraft ? draftStore!.getSnapshot().text : draftRef.current),
    [draftStore, useIsolatedDraft],
  );
  const draftRevisionRef = useRef(0);
  const submitInFlightRef = useRef(false);
  const sendsOutRef = useRef(0);
  const [localSubmitting, setSubmitting] = useState(false);
  const submitting = held?.submitting ?? localSubmitting;
  const stopCoordinator = useSharedComposerStop(contract);
  const stopping = stopCoordinator.stopping;
  const draftIdentity = draftStore?.id ?? (controlled ? "__controlled__" : contract.core.identity.chatId);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const {
    attachImageFile,
    attachmentError,
    clearAttachmentError,
    attachments,
    discardUnsupportedAttachments,
    handleDragOver,
    handleDrop,
    handlePaste,
    outgoingAttachments,
    removeAttachment,
    restoreAttachments,
    takeAttachments,
  } = useImageAttachment({
    draftStore,
    canAttachImages,
    canAttachFiles,
    unsupportedActionReason: imageAttachmentActionReason,
    unavailableReason: imageAttachmentUnavailableReason,
    onAttached: () =>
      window.requestAnimationFrame(() => textareaRef.current?.focus()),
  });
  const hasAttachments = attachments.length > 0;
  const hasDraftContent =
    (useIsolatedDraft ? Boolean(held?.hasText) : Boolean(fallbackDraft.trim())) ||
    hasAttachments;
  // What this composer's owner holds for it beyond the draft (answers to list
  // items waiting in the chat bar): Send may go with an empty box. Never for
  // a custom submit, which the owner's contract does not carry; asked again
  // when Send is pressed.
  const hasPendingContent =
    !onSubmit && contract.core.composer.hasPendingContent?.() === true;
  // House submit callbacks own their readiness independently of the chat lane.
  const connection = useSyncExternalStore(subscribeMobileConnection, getMobileConnectionStatus);
  const disconnected = typeof document !== "undefined" &&
    !!document.documentElement.dataset.lensMobile && connection !== "connected";
  const liveChat = !onSubmit && ready && !contract.core.composer.readonly;
  // the rule: Lens never holds a send. While the phone reconnects on its own
  // (not refused or signed out), a live chat whose submits the transport queues
  // in order (session prompts) sends at once; the transport carries it.
  const reconnecting = disconnected && connection !== "disconnected";
  const queuesWhileReconnecting = reconnecting && liveChat && !disabled &&
    contract.core.composer.queuesWhileReconnecting === true;
  const submissionUnavailable =
    (disconnected && !queuesWhileReconnecting) || disabled ||
    (!onSubmit && (!ready || contract.core.composer.readonly));
  // any other chat holds the draft instead of refusing it. It goes out
  // once, through the normal send path, when this chat can send again.
  const transportHold = reconnecting && !onSubmit && Boolean(draftStore) && !disabled;
  const heldSend = held?.held === true;
  // Only a send that may mint its session (a sessionless draft) or a house
  // submit callback waits for the previous one. Every other Send goes out at
  // once, behind any send still waiting for its acknowledgement.
  const serialSend = Boolean(onSubmit) || !contract.core.identity.sessionId;
  const sendBusy = serialSend && submitting;
  const commandCatalog = contract.addOns.commands;
  const commandMenuId = useId();
  const commandHintId = `${commandMenuId}-hint`;
  const [commandMenuMode, setCommandMenuMode] = useState<"typing" | "menu" | null>(null);
  const [selectedCommandKey, setSelectedCommandKey] = useState<string>();
  const hasDollarCommands = Boolean(
    commandCatalog?.items.some((command) => commandPrefix(command) === "$"),
  );
  const commandDraft = useIsolatedDraft ? held?.commandText ?? "" : fallbackDraft;
  const trigger =
    commandMenuMode === "typing"
      ? parseCommandTrigger(commandDraft, hasDollarCommands)
      : null;
  const query = commandMenuMode === "menu" ? "" : trigger?.query;
  const matchingCommands = useMemo(() => {
    if (!commandCatalog || !commandMenuMode || submissionUnavailable || query === undefined) {
      return [];
    }
    const candidates =
      trigger?.prefix === "$"
        ? commandCatalog.items.filter((command) => commandPrefix(command) === "$")
        : commandCatalog.items;
    return filterAndOrderCommands(candidates, query);
  }, [commandCatalog, commandMenuMode, query, submissionUnavailable, trigger?.prefix]);
  const enabledCommands = matchingCommands.filter((command) => !command.disabledReason);
  // the composer frame (.lens-composer-auxbar) clips its overflow, so a
  // list drawn above the input inside it was cut away. It now sits on the
  // document, placed over the input the way the model menu's portal is.
  const commandInputRef = useRef<HTMLDivElement>(null);
  const commandMenuRef = useRef<HTMLDivElement>(null);
  const showCommandMenu =
    Boolean(commandCatalog) &&
    !submissionUnavailable &&
    commandMenuMode !== null &&
    query !== undefined &&
    (commandMenuMode === "menu" ? true : (commandCatalog?.items.length ?? 0) > 0);
  const [commandMenuBox, setCommandMenuBox] = useState<CommandMenuPlacement | null>(null);
  useLayoutEffect(() => {
    if (!showCommandMenu) {
      setCommandMenuBox(null);
      return;
    }
    const place = () => {
      const input = commandInputRef.current;
      if (!input) return;
      const box = input.getBoundingClientRect();
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const cap = Math.min(20 * rem, window.innerHeight * 0.44);
      const next = placeCommandMenu(box, { width: window.innerWidth, height: window.innerHeight }, {
        preferredWidth: 28 * rem,
        maxHeight: cap,
        desiredHeight: commandMenuRef.current?.scrollHeight || cap,
        gap: rem,
        margin: rem / 2,
      });
      setCommandMenuBox((previous) =>
        previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    place();
    // While open, follow the input every frame: a floating pane drag moves it
    // by left/top alone (no resize or scroll), and pane resizes, layout
    // shifts and an autosizing input move it without a window event.
    let last = "";
    let frame = 0;
    const schedule = typeof window.requestAnimationFrame === "function"
      ? (step: () => void) => window.requestAnimationFrame(step)
      : (step: () => void) => window.setTimeout(step, 16);
    const cancel = typeof window.cancelAnimationFrame === "function"
      ? (id: number) => window.cancelAnimationFrame(id)
      : (id: number) => window.clearTimeout(id);
    const follow = () => {
      const box = commandInputRef.current?.getBoundingClientRect();
      const key = box
        ? `${box.left},${box.top},${box.bottom},${window.innerWidth},${window.innerHeight},${commandMenuRef.current?.scrollHeight ?? 0}`
        : "";
      if (key !== last) {
        last = key;
        place();
      }
      frame = schedule(follow);
    };
    frame = schedule(follow);
    return () => cancel(frame);
  }, [showCommandMenu, matchingCommands.length, query]);
  const activeCommand =
    enabledCommands.find(
      (command) => `${commandPrefix(command)}:${command.name}` === selectedCommandKey,
    ) ?? enabledCommands[0];
  const activeCommandId = activeCommand && commandOptionId(commandMenuId, activeCommand);
  const draftCommandMatch = findDraftCommand(commandCatalog?.items, commandDraft);
  const inputHint =
    draftCommandMatch && !draftCommandMatch.command.disabledReason
      ? draftCommandMatch.command.inputHint
      : undefined;
  const setDraft = useCallback(
    (next: string) => {
      draftRevisionRef.current += 1;
      draftRef.current = next;
      if (draftStore) draftStore.setText(next);
      else if (!controlled) setInternalDraft(next);
      onChange?.(next);
    },
    [controlled, draftStore, onChange],
  );

  const editDraft = (next: string) => {
    setDraft(next);
    if (selectedCommandKey !== undefined) setSelectedCommandKey(undefined);
    const nextCommandMenuMode =
      commandCatalog && parseCommandTrigger(next, hasDollarCommands) ? "typing" : null;
    if (commandMenuMode !== nextCommandMenuMode) setCommandMenuMode(nextCommandMenuMode);
  };

  const pickCommand = (command: ChatComposerCommand) => {
    if (command.disabledReason) return;
    setCommandMenuMode(null);
    setDraft(command.insertText ?? `/${command.name} `);
    commandCatalog?.onSelect?.(command);
    textareaRef.current?.focus();
  };

  useEffect(() => {
    if (activeCommandId) {
      document.getElementById(activeCommandId)?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeCommandId]);

  const landingOwner = useRef({}).current;
  useEffect(() => () => clearLanding(landingOwner), [landingOwner]);

  useEffect(() => {
    if (useIsolatedDraft) return;
    if (draftRef.current !== draft) draftRevisionRef.current += 1;
    draftRef.current = draft;
  }, [draft, useIsolatedDraft]);

  const inheritedComposerOwnerId = useChatComposerOwner();
  const [fallbackComposerOwnerId] = useState(createComposerInstanceId);
  const composerOwnerId =
    composerInstanceId ?? inheritedComposerOwnerId ?? fallbackComposerOwnerId;
  const [phoneDraftActionActive, setPhoneDraftActionActive] = useState(false);
  const editUnavailable = disabled || (!onSubmit && contract.core.composer.readonly);
  const actionOwner =
    draftAction &&
    draftStore &&
    !controlled &&
    !submitting &&
    (!submissionUnavailable || (phone && phoneDraftActionActive && !editUnavailable))
      ? JSON.stringify([composerOwnerId, draftStore.id])
      : null;
  const actionVisit = useRef(0);
  const [preview, setPreview] = useState("");
  useLayoutEffect(() => () => { actionVisit.current++; }, [actionOwner]);
  useLayoutEffect(() => {
    if (!phone || !actionOwner) setPhoneDraftActionActive(false);
  }, [phone, actionOwner]);
  const captureSelection: CaptureDraftSelection = () => {
    const input = textareaRef.current;
    if (!actionOwner || !draftStore || !input) return null;
    const visit = actionVisit.current;
    const { text, textRevision } = draftStore.getSnapshot();
    const { selectionStart: start, selectionEnd: end } = input;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const matches = (value: string, revision: number) => {
      const now = draftStore.getSnapshot();
      return visit === actionVisit.current && !now.submitting && now.textRevision === revision &&
        now.text === value && input === textareaRef.current && input.value === value && isComposerElementDisplayed(input);
    };
    const current = () => matches(text, textRevision);
    if (!current()) return null;
    let span: { text: string; revision: number } | null = null;
    // Replace only [before, after]'s gap, then remember exactly what it left.
    const write = (insertion: string, voiceContext: ComposerDraft["voiceContext"], focus: boolean) => {
      const next = before + insertion + after;
      editDraft(next);
      const now = draftStore.getSnapshot();
      span = now.text === next ? { text: next, revision: now.textRevision } : null;
      if (span) draftStore.voiceContext = voiceContext;
      const written = span;
      window.requestAnimationFrame(() => {
        if (!written || !matches(written.text, written.revision)) return;
        if (!focus && document.activeElement !== input) return;
        const caret = before.length + insertion.length;
        if (focus) input.focus();
        input.setSelectionRange(caret, caret);
      });
      return true;
    };
    return {
      before, selection: text.slice(start, end), after, collapsed: start === end, current,
      watchText: (onChange) => draftStore.subscribe(() => {
        if (!current()) onChange();
      }),
      preview: setPreview,
      replace(insertion, voiceContext) {
        if (!current()) return false;
        return write(insertion, voiceContext, true);
      },
      inserted() {
        const owned = span;
        if (!owned) return null;
        const live = () => span === owned && matches(owned.text, owned.revision);
        // The textarea shows the replace only after React renders; the store already holds it.
        const now = draftStore.getSnapshot();
        if (visit !== actionVisit.current || now.submitting || now.textRevision !== owned.revision || now.text !== owned.text) {
          return null;
        }
        return {
          current: live,
          watchText: (onChange) => draftStore.subscribe(() => {
            if (!live()) onChange();
          }),
          replace(insertion, voiceContext) {
            if (!live()) return false;
            return write(insertion, voiceContext, false);
          },
        };
      },
    };
  };
  const [registrationId] = useState(createComposerInstanceId);
  const lastInteractedAtRef = useRef(0);
  const markInteracted = useCallback(() => {
    lastInteractedAtRef.current = nextComposerInteractionSequence();
  }, []);

  useEffect(() => {
    if (!autoFocus) return;
    const frame = window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea || !isComposerElementDisplayed(textarea)) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [autoFocus]);

  const identityRef = useRef(contract.core.identity);
  identityRef.current = contract.core.identity;

  useLayoutEffect(() => {
    return registerComposerInstance({
      registrationId,
      ownerId: composerOwnerId,
      getElement: () => textareaRef.current,
      getIdentity: () => identityRef.current,
      getLastInteractedAt: () => lastInteractedAtRef.current,
    });
  }, [composerOwnerId, registrationId]);

  useEffect(() => {
    let pendingFocusFrame: number | null = null;
    let pendingDraftFrame: number | null = null;

    const focusComposer = (event: Event) => {
      const targetDetail = extractComposerEventTargetDetail(
        event instanceof CustomEvent ? event.detail : undefined,
      );
      if (!isResolvedComposerEventOwner(registrationId, targetDetail)) return;
      if (pendingFocusFrame !== null) {
        window.cancelAnimationFrame(pendingFocusFrame);
      }
      pendingFocusFrame = window.requestAnimationFrame(() => {
        pendingFocusFrame = null;
        if (!isResolvedComposerEventOwner(registrationId, targetDetail)) return;
        const textarea = textareaRef.current;
        if (!textarea || !isComposerElementDisplayed(textarea)) return;
        textarea.focus();
      });
    };
    const setComposerDraft = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const targetDetail = extractComposerEventTargetDetail(event.detail);
      if (!isResolvedComposerEventOwner(registrationId, targetDetail)) return;
      const text = event.detail?.text;
      if (typeof text !== "string") return;
      setDraft(text);
      if (pendingDraftFrame !== null) {
        window.cancelAnimationFrame(pendingDraftFrame);
      }
      pendingDraftFrame = window.requestAnimationFrame(() => {
        pendingDraftFrame = null;
        if (!isResolvedComposerEventOwner(registrationId, targetDetail)) return;
        const textarea = textareaRef.current;
        if (!textarea || !isComposerElementDisplayed(textarea)) return;
        textarea.focus();
        textarea.setSelectionRange(text.length, text.length);
      });
    };
    window.addEventListener("lens:composer-focus", focusComposer);
    window.addEventListener("lens:composer-set-draft", setComposerDraft);
    return () => {
      if (pendingFocusFrame !== null) {
        window.cancelAnimationFrame(pendingFocusFrame);
      }
      if (pendingDraftFrame !== null) {
        window.cancelAnimationFrame(pendingDraftFrame);
      }
      window.removeEventListener("lens:composer-focus", focusComposer);
      window.removeEventListener("lens:composer-set-draft", setComposerDraft);
    };
  }, [registrationId, setDraft]);

  const handlePickImage = useCallback(() => {
    if (!canAttachImages && !canAttachFiles) {
      discardUnsupportedAttachments();
      return;
    }
    fileInputRef.current?.click();
  }, [canAttachFiles, canAttachImages, discardUnsupportedAttachments]);

  const handleImageFileSelected = useCallback(
    (file: File | null) => {
      void attachImageFile(file);
    },
    [attachImageFile],
  );

  // a send in progress belongs to the draft (session) it was sent
  // from. With a per-session draft store, only THAT draft is busy; another
  // session's draft shown here afterwards can send.
  const submitBusy = () =>
    serialSend && (draftStore ? draftStore.getSnapshot().submitting : submitInFlightRef.current);

  /** Send the box, or (`queued`) one send taken from the draft's queue.
   *  Returns false when a queued send could not leave and went back to the
   *  head of the queue, so a flush stops there and keeps the order. */
  const submit = async (modeOverride?: "queue" | "steer", queued?: QueuedSend): Promise<boolean> => {
    const liveDraftText = readDraftText();
    if (ownWords && !queued && !modeOverride && !attachments.length) {
      const said = liveDraftText.trim();
      if (!said ? ownWords.ready : said.length <= MAX_OTHER_CHARS && !said.startsWith("/")) {
        if (ownWords.sending) return false;
        if (!said) {
          ownWords.send();
          return true;
        }
        const went = await ownWords.answer(said);
        if (went && readDraftText().trim() === said) setDraft("");
        return went;
      }
    }
    const sourceText = queued ? queued.text : liveDraftText;
    const text = sourceText.trim();
    const sourceAttachments = queued ? queued.attachments : attachments;
    const outgoing = queued ? queued.attachments.map(stripComposerAttachment) : outgoingAttachments;
    const requestedMode =
      inFlight && steer
        ? (modeOverride ?? (submitByDefault ? "queue" : "steer"))
        : "queue";
    traceComposer("submit", {
      hasText: Boolean(text),
      attachmentCount: outgoing.length,
      inFlight,
      ready,
      customSubmit: Boolean(onSubmit),
      followUpMode: inFlight ? requestedMode : null,
      ...(queued ? { queued: true } : {}),
    });
    const queuedByTransport = queuesWhileReconnecting && requestedMode !== "steer";
    const holdNow = transportHold && !queuedByTransport;
    if (queued && draftStore && (holdNow ||
        (submissionUnavailable && !queuedByTransport) || busySendBlocked || submitBusy() ||
        stopCoordinator.isStopping())) {
      draftStore.requeue(queued);
      return false;
    }
    // the rule: Send never waits. While the chat cannot take it (the phone
    // reconnecting behind the offline view), or while earlier sends are still
    // queued, this one joins the queue and the box clears at once.
    if (!queued && draftStore && (holdNow || draftStore.getSnapshot().queued.length > 0 || draftStore.getSnapshot().flushing) &&
        !(submissionUnavailable && !transportHold && !queuedByTransport) && !submitBusy()) {
      if (text || sourceAttachments.length > 0) {
        dismissPickerNotice();
        clearAttachmentError();
        draftStore.enqueue({
          text: sourceText,
          lookedAt,
          attachments: takeAttachments(sourceAttachments.map((attachment) => attachment.id)),
          ...(draftStore.voiceContext ? { voiceContext: draftStore.voiceContext } : {}),
        });
        setCommandMenuMode(null);
        setDraft("");
      }
      return true;
    }
    if (
      (submissionUnavailable && !queuedByTransport) ||
      busySendBlocked ||
      submitBusy() ||
      stopCoordinator.isStopping()
    ) {
      return true;
    }
    const commandName = commandCatalog && text.match(/^\/(\S+)/)?.[1];
    const textOnlyCommand = !onSubmit && commandCatalog?.items.some(
      (command) =>
        commandPrefix(command) === "/" &&
        command.name === commandName &&
        command.acceptsAttachments === false,
    );
    const hasUnsupportedImages =
      !canAttachImages &&
      outgoing.some((attachment) => attachment.media_kind === "image");
    const hasUnsupportedFiles =
      !canAttachFiles &&
      outgoing.some((attachment) => attachment.media_kind === "file");
    if ((hasUnsupportedImages || hasUnsupportedFiles) && !textOnlyCommand && !queued) {
      discardUnsupportedAttachments();
      return true;
    }
    const attachmentsToSend = outgoing;
    if (!text && attachmentsToSend.length === 0) {
      if (queued) {
        queued.attachments.forEach(revokeAttachmentPreview);
        return true;
      }
      const pendingNow =
        !onSubmit && contract.core.composer.hasPendingContent?.() === true;
      if (!pendingNow) {
        // Drawn with waiting content that has gone since: send nothing and
        // flush no queue.
        if (hasPendingContent) return true;
        if (
          !onSubmit &&
          contract.addOns.queue.available &&
          contract.addOns.queue.authority !== "runtime" &&
          contract.addOns.queue.sendQueuedMessages
        ) {
          await contract.addOns.queue.sendQueuedMessages();
        }
        return true;
      }
    }

    if (!queued) {
      dismissPickerNotice();
      clearAttachmentError();
    }
    submitInFlightRef.current = true;
    sendsOutRef.current += 1;
    setCommandMenuMode(null);
    // the exact witness of this send (host/draft/attempt).
    const attemptId = draftStore ? draftStore.beginAttempt() : undefined;
    setSubmitting(true);
    const submittedDraft = sourceText;
    const voiceContext = queued
      ? queued.voiceContext
      : draftStore?.getSnapshot().text === liveDraftText ? draftStore?.voiceContext : undefined;
    if (text && !queued) setDraft("");
    // The box clears at Send; this send owns its attachments until it settles.
    const sentAttachments = queued
      ? [...queued.attachments]
      : takeAttachments(sourceAttachments.map((attachment) => attachment.id));
    const currentRevision = () => draftStore?.getSnapshot().textRevision ?? draftRevisionRef.current;
    const clearedDraftRevision = currentRevision();
    try {
      if (onSubmit) {
        await traceComposerSend(() => onSubmit(text, attachmentsToSend));
      } else {
        const input = {
          text: textOnlyCommand ? submittedDraft : withLookedAt(text, (queued ? queued.lookedAt : lookedAt) ?? null),
          ...(voiceContext && !textOnlyCommand ? { voiceContext } : {}),
          ...(attachmentsToSend.length > 0
            ? { attachments: attachmentsToSend }
            : {}),
          ...(attemptId ? { attemptId } : {}),
        };
        if (requestedMode === "steer" && steer) {
          await traceComposerSend(() => steer(input));
        } else {
          await traceComposerSend(() => contract.core.composer.submit(input));
        }
      }
      sentAttachments.forEach(revokeAttachmentPreview);
      return true;
    } catch (error) {
      // the link dropped before this send left the phone. Nothing was
      // sent, so it goes back to the head of the queue; it goes out once after
      // the reconnect, still ahead of anything sent later.
      // A refusal (signed out, revoked) is no outage: no reconnect follows, so
      // it is never parked; the text comes back and the error is shown.
      if (draftStore && error instanceof MobileDisconnect && !error.sent && (text || sentAttachments.length) &&
          getMobileConnectionStatus() !== "disconnected") {
        draftStore.requeue(queued ?? {
          id: `requeued-${attemptId ?? "send"}`,
          text: submittedDraft,
          lookedAt,
          attachments: sentAttachments,
          ...(voiceContext ? { voiceContext } : {}),
        });
        return false;
      }
      restoreAttachments(sentAttachments);
      if (!queued && currentRevision() === clearedDraftRevision) {
        if (text) setDraft(submittedDraft);
        if (draftStore && draftStore.getSnapshot().text === submittedDraft) draftStore.voiceContext = voiceContext;
      } else if (text) {
        // Later typing or sends moved the box on: the failed text still comes
        // back, ahead of what is there now.
        setDraft(joinDraftTexts(submittedDraft, draftStore?.getSnapshot().text ?? draftRef.current));
      }
      surfaceUserActionError(error, {
        action:
          !onSubmit && requestedMode === "steer"
            ? "message.steer"
            : "message.send",
        area: "composer",
        message:
          !onSubmit && requestedMode === "steer"
            ? interruptAndSend
              ? "Could not interrupt and send to the running lane."
              : "Could not steer the running turn."
            : "Could not send message.",
      });
      return true;
    } finally {
      sendsOutRef.current = Math.max(0, sendsOutRef.current - 1);
      submitInFlightRef.current = sendsOutRef.current > 0;
      draftStore?.endAttempt(attemptId);
      setSubmitting(sendsOutRef.current > 0);
    }
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  // the rule: queued sends go out when the chat can send again,
  // oldest first, each exactly once (it leaves the queue before it is sent),
  // and one draft is flushed by one composer at a time.
  const queuedCount = held?.queued.length ?? 0;
  const flushing = held?.flushing === true;
  const canFlush = !((submissionUnavailable && !queuesWhileReconnecting) || busySendBlocked ||
    (transportHold && !queuesWhileReconnecting)) && !sendBusy && !stopping;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (!draftStore || !queuedCount || !canFlush || draftStore.getSnapshot().flushing) return;
    draftStore.setFlushing(true);
    void (async () => {
      try {
        // An unmounted composer stops at once; the draft's next composer,
        // woken when flushing clears, carries on with what is left.
        for (let next = mountedRef.current ? draftStore.takeQueued() : undefined; next;
          next = mountedRef.current ? draftStore.takeQueued() : undefined) {
          if (!await submitRef.current(undefined, next)) break;
        }
      } finally {
        draftStore.setFlushing(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queuedCount, canFlush, flushing, draftStore]);

  const stop = async () => {
    // (7.1 Unified Stop): Stop stays clickable while a follow-up send is in flight.
    if (disabled) {
      return;
    }
    await stopCoordinator.requestStop({ disabled });
  };

  // While it works, a written message can also wait for the end of the turn.
  const letWait = () => {
    if (framed && (hasDraftContent || hasPendingContent)) frame.setOpen("waiting");
    void submit("queue");
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter while an input method is composing commits the composition; it
    // is the input method's, never a send (keyCode 229 where isComposing is
    // not reported).
    const composing = isImeComposing(e);
    if (e.key === "Enter" && composing) {
      return;
    }
    if (showCommandMenu && !composing && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setCommandMenuMode(null);
      return;
    }
    if (!showCommandMenu && !composing && e.key === "Escape" && rowActions.activeReply) {
      e.preventDefault();
      e.stopPropagation();
      rowActions.clearReply();
      return;
    }
    if (matchingCommands.length > 0 && !composing) {
      if (activeCommand && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        const index = enabledCommands.indexOf(activeCommand);
        const direction = e.key === "ArrowDown" ? 1 : -1;
        const next = (index + direction + enabledCommands.length) % enabledCommands.length;
        const nextCommand = enabledCommands[next];
        setSelectedCommandKey(`${commandPrefix(nextCommand)}:${nextCommand.name}`);
        return;
      }
      if (!e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
        const hasExactCommand = Boolean(
          draftCommandMatch &&
            matchingCommands.some((command) => command === draftCommandMatch.command),
        );
        if (activeCommand && (e.key === "Tab" || (e.key === "Enter" && !hasExactCommand))) {
          e.preventDefault();
          pickCommand(activeCommand);
          return;
        }
        // A fully typed command still follows the lane's submission path,
        // which can explain why it is unsupported.
        if (e.key === "Enter" && !hasExactCommand) {
          e.preventDefault();
          return;
        }
      }
    }
    if (
      e.key === "Enter" &&
      e.shiftKey &&
      !e.altKey &&
      (e.metaKey || e.ctrlKey) &&
      inFlight &&
      steer &&
      !onSubmit
    ) {
      e.preventDefault();
      letWait();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const ph =
    placeholder ??
    contract.core.composer.placeholder ??
    (inFlight
      ? busySendBlocked
        ? "Wait for current turn to finish…"
        : steer && !submitByDefault
          ? interruptAndSend
            ? "Type to interrupt this turn and send next…"
            : "Type to steer the running turn…"
          : "Type to queue for after current turn…"
      : "Message Lens…");
  const submitDisabled =
    (submissionUnavailable && !transportHold) ||
    busySendBlocked ||
    sendBusy ||
    stopping ||
    !(buttonOnly || hasDraftContent || hasPendingContent);

  const rowActions = useContext(ChatRowActionsContext);
  // story 2: a chat tab owns its chat, so every chat composer
  // gets the full chrome row wherever its tab sits. Only the host's own width
  // folds anything, and only into More (composerHost.tsx): the project at
  // level 1, the terminal door and Commands at level 2. The Brief, the ring
  // and Send never fold. Outside a composer host this row measures itself.
  const composerHost = useComposerHost();
  const [chromeRow, setChromeRow] = useState<HTMLDivElement | null>(null);
  const ownFoldLevel = useComposerFoldLevel(composerHost ? null : chromeRow);
  const foldLevel = composerHost ? composerHost.foldLevel : ownFoldLevel;
  const registerOverflow = composerHost?.registerOverflow;
  useLayoutEffect(() => {
    if (!registerOverflow || framed) return undefined;
    return registerOverflow();
  }, [framed, registerOverflow]);

  const insertTokenAtCaret = useCallback(
    (token: "@" | "#" | "/") => {
      const el = textareaRef.current;
      const current = readDraftText();
      const start = el?.selectionStart ?? current.length;
      const end = el?.selectionEnd ?? current.length;
      const before = current.slice(0, start);
      const after = current.slice(end);
      const needsSpace = token !== "/" && before.length > 0 && !/\s$/.test(before);
      const insertion = needsSpace ? ` ${token}` : token;
      const next = `${before}${insertion}${after}`;
      const caret = before.length + insertion.length;
      editDraft(next);
      window.requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(caret, caret);
      });
    },
    [editDraft, readDraftText],
  );

  const openCommandMenu = useCallback(() => {
    if (commandCatalog && !submissionUnavailable) {
      setSelectedCommandKey(undefined);
      setCommandMenuMode("menu");
      textareaRef.current?.focus();
    } else if (!disabled) {
      insertTokenAtCaret("/");
    }
  }, [commandCatalog, disabled, insertTokenAtCaret, submissionUnavailable]);

  const slashButton = (
    <Button
      type="button"
      title={commandCatalog ? "Commands and skills (/)" : "Insert / command"}
      aria-label="Commands and skills"
      disabled={disabled || submissionUnavailable}
      onClick={openCommandMenu}
      variant="ghost"
      size="icon-sm"
      className="lens-composer-control lens-composer-chip lens-composer-slash-btn"
      data-icon-only="true"
      data-testid="composer-slash-button"
    >
      <Slash className="lens-composer-icon" aria-hidden="true" />
    </Button>
  );

  const mentionControl = useContext(MentionsContext);
  const control = allowMentions ? mentionControl : null;
  const mentionDraft = useIsolatedDraft ? held?.mentionText ?? "" : fallbackDraft;
  const mentions = useCommentMentions({
    control,
    value: mentionDraft,
    getValue: readDraftText,
    onChange: editDraft,
    fieldRef: textareaRef,
    disabled,
  });
  const field = (
    <DraftTextarea
      key={draftIdentity}
      draftStore={useIsolatedDraft ? draftStore : undefined}
      fallbackValue={fallbackDraft}
      textareaRef={textareaRef}
      onValueReconcile={editDraft}
      data-composer-instance-id={composerOwnerId}
      rows={phone || framed ? 1 : 2}
      onChange={(e) => {
        if (e.currentTarget !== textareaRef.current) return;
        editDraft(e.target.value);
        mentions.handleChange(e);
      }}
      onFocus={markInteracted}
      onPointerDown={markInteracted}
      onDragOver={(event) => {
        handleDragOver(event);
        // Taken: the whole box is where it lands.
        if (event.defaultPrevented) landsAt(event.currentTarget.closest(".lens-composer-frame, .lens-composer-shell") ?? event.currentTarget, landingOwner);
      }}
      onDragLeave={() => landsAt(null, landingOwner)}
      onDrop={handleDrop}
      onKeyDown={(event) => { if (!mentions.handleKeyDown(event)) onKey(event); }}
      onPaste={handlePaste}
      placeholder={preview || (ownWords ? "Or in your own words" : phoneTitle ? `Message ${phoneTitle.title}` : phone ? "Message…" : commandCatalog?.items.length && !framed ? `${ph} · / for commands` : ph)}
      aria-label={phone ? ph : undefined}
      disabled={disabled}
      aria-autocomplete={commandCatalog ? "list" : undefined}
      aria-controls={matchingCommands.length ? commandMenuId : undefined}
      aria-activedescendant={activeCommandId}
      aria-describedby={inputHint ? commandHintId : undefined}
      data-command-menu-open={showCommandMenu ? "true" : undefined}
      {...mentions.fieldProps}
      onBlur={() => {
        mentions.fieldProps.onBlur?.();
        setCommandMenuMode(null);
      }}
      className="lens-composer-input"
    />
  );
  const textarea = control ? mentions.list(field) : field;
  const commandMenuLabel = commandCatalog?.label ?? "Commands and skills";
  const hasRecentGroups =
    !query?.trim() && matchingCommands.some((command) => command.recent);
  const composerInput = commandCatalog ? (
    <div className="lens-composer-command-input" ref={commandInputRef}>
      {textarea}
      {inputHint ? (
        <span className="lens-composer-command-hint" id={commandHintId}>
          <span aria-hidden="true">
            <DraftTextEcho
              draftStore={useIsolatedDraft ? draftStore : undefined}
              fallbackValue={fallbackDraft}
            />
          </span>{inputHint}
        </span>
      ) : null}
      {showCommandMenu && typeof document !== "undefined" ? createPortal(
        <div
          ref={commandMenuRef}
          className="lens-menu-content lens-composer-command-menu"
          data-testid="composer-command-menu"
          data-side={commandMenuBox?.side}
          style={commandMenuBox ? {
            left: commandMenuBox.left,
            width: commandMenuBox.width,
            maxWidth: commandMenuBox.width,
            maxHeight: commandMenuBox.maxHeight,
            ...(commandMenuBox.side === "above" ? { bottom: commandMenuBox.bottom } : { top: commandMenuBox.top }),
          } : { visibility: "hidden" }}
        >
          <div className="lens-composer-command-header">
            <span className="lens-menu-label">{commandMenuLabel}</span>
            {commandCatalog.subtitle ? (
              <span className="lens-composer-command-subtitle">
                {commandCatalog.subtitle}
              </span>
            ) : null}
          </div>
          {commandCatalog.items.length === 0 ? (
            <div className="lens-composer-command-empty">
              {commandCatalog.emptyMessage ??
                "This agent has not reported any commands or skills."}
            </div>
          ) : matchingCommands.length === 0 ? (
            <div className="lens-composer-command-empty">
              Nothing matches “{trigger?.prefix ?? "/"}{query}”.
            </div>
          ) : (
            <div role="listbox" aria-label={commandMenuLabel} id={commandMenuId}>
              {matchingCommands.map((command, index) => {
                const prefix = commandPrefix(command);
                const Icon = command.disabledReason
                  ? Ban
                  : (command.source && sourceIcons[command.source]) ||
                    (command.icon && commandIcons[command.icon]) ||
                    Slash;
                const groupHeader = hasRecentGroups
                  ? index === 0
                    ? "Recent"
                    : !command.recent && matchingCommands[index - 1]?.recent
                      ? "All"
                      : null
                  : null;
                return (
                  <Fragment key={`${prefix}-${command.name}`}>
                    {groupHeader ? (
                      <div className="lens-menu-label lens-composer-command-group">
                        {groupHeader}
                      </div>
                    ) : null}
                    <button
                      id={commandOptionId(commandMenuId, command)}
                      className="lens-menu-item lens-composer-command-option"
                      role="option"
                      type="button"
                      tabIndex={-1}
                      aria-selected={command === activeCommand}
                      aria-disabled={Boolean(command.disabledReason)}
                      title={command.disabledReason}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pickCommand(command)}
                    >
                      <span
                        className="lens-composer-command-source"
                        title={command.sourceLabel}
                      >
                        <Icon className="lens-composer-menu-icon" aria-hidden="true" />
                      </span>
                      <span className="lens-composer-menu-copy">
                        <span className="lens-composer-command-title">
                          <span>{prefix}{command.name}</span>
                          {command.argument ? <code>{command.argument}</code> : null}
                        </span>
                        <span className="lens-composer-command-desc">
                          {command.description}
                        </span>
                      </span>
                    </button>
                  </Fragment>
                );
              })}
            </div>
          )}
        </div>,
        document.body,
      ) : null}
    </div>
  ) : textarea;

  const imageFileInput = (
    <input
      ref={fileInputRef}
      aria-label={surfaceAcceptsFiles ? "Choose attachment" : "Choose image attachment"}
      accept={
        surfaceAcceptsFiles
          ? surfaceAttachmentCapability.available
            ? surfaceAttachmentCapability.accept
            : undefined
          : SUPPORTED_IMAGE_ACCEPT
      }
      className="lens-composer-file-input"
      onChange={(event) => {
        const file = event.currentTarget.files?.[0] ?? null;
        event.currentTarget.value = "";
        handleImageFileSelected(file);
      }}
      type="file"
    />
  );

  const attachmentPreview =
    attachments.length > 0 ? (
      <AttachmentTray
        attachments={attachments}
        onRemove={removeAttachment}
      />
    ) : null;
  const attachmentErrorRow = attachmentError ? (
    <div className="lens-composer-attachment-error" role="alert">
      {attachmentError}
    </div>
  ) : null;
  // Single button in the send slot: Stop while working with an empty box,
  // switching to Send once there is draft content (and staying on disabled Send while
  // a submit is settling so a double-click cannot accidentally trigger Stop).
  const showStop = !onSubmit && inFlight && !submitting && !hasDraftContent &&
    !(submitByDefault && hasPendingContent);
  const replies = !onSubmit && hasPendingContent ? rowActions.pendingItemCount ?? 0 : 0;
  const sendTitle = inFlight && !submitByDefault
    ? steer
      ? interruptAndSend
        ? "Interrupt & send (Enter) · Queue (Ctrl/Cmd+Shift+Enter)"
        : "Steer (Enter) · Queue (Ctrl/Cmd+Shift+Enter)"
      : busySendBlocked
        ? "Wait for current turn to finish"
        : "Queue after the current turn"
    : submitLabel;
  const sendLabel = inFlight && !submitByDefault
    ? steer
      ? interruptAndSend
        ? "Interrupt & send message"
        : "Steer message"
      : busySendBlocked
        ? "Wait for current turn to finish"
        : "Queue message"
    : submitLabel;
  /** Which sign the button had when a press on it began, and whether the last press sent something. */
  const pressBegan = useRef<boolean | null>(null);
  const lastPressSent = useRef(false);
  const pressSend = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const began = pressBegan.current;
    pressBegan.current = null;
    // One button has both signs: a press counts only for the sign it began on, and the second half of a
    // double press on Send never stops what was sent.
    if ((began !== null && began !== showStop) || (showStop && event.detail > 1 && lastPressSent.current)) return;
    lastPressSent.current = !showStop;
    void (showStop ? stop() : submit());
  };
  const sendButton = (
    <DraftSendButton
      textRequiredFrom={!showStop && buttonOnly && !hasAttachments && !hasPendingContent ? draftStore : undefined}
      type="button"
      title={showStop ? "Stop the running turn" : sendTitle}
      aria-label={showStop ? "Stop" : sendLabel}
      variant={showStop ? "secondary" : "primary"}
      size="icon-sm"
      onPointerDown={() => { pressBegan.current = showStop; }}
      onKeyDown={(event) => {
        // Held down, the key would press the other sign as soon as that is there.
        if (event.repeat) { if (event.key === "Enter") event.preventDefault(); }
        else if (event.key === "Enter" || event.key === " ") pressBegan.current = showStop;
      }}
      onClick={pressSend}
      disabled={showStop ? disabled || contract.core.composer.readonly || stopping : submitDisabled}
      aria-description={!showStop && replies ? `${replies} pending ${replies === 1 ? "reply" : "replies"}` : undefined}
      className="lens-composer-action lens-composer-send"
    >
      <Swaps name={showStop ? "stop" : "send"} way="flies">
        {showStop ? <Square className="lens-composer-icon-sm" /> : <ArrowUp className="lens-composer-icon" />}
      </Swaps>
      {!showStop && replies > 0 && <span className="lens-composer-reply-count" aria-hidden="true">{replies}</span>}
    </DraftSendButton>
  );

  const [cueSeat, setCueSeat] = useState<HTMLElement | null>(null);
  const contextLeft = contract.addOns.telemetry?.context.remainingPercent;
  const phoneBox: PhoneBox = {
    main: ownWords && (hasDraftContent || ownWords.ready) ? {
      does: "send", label: hasDraftContent ? sendLabel : ownWords.label, disabled: disabled || ownWords.sending, press: () => void submit(),
    } : showStop ? {
      does: "stop", label: "Stop", title: "Stop the running turn",
      disabled: disabled || contract.core.composer.readonly || stopping, press: () => void stop(),
    } : {
      does: "send", label: sendLabel, title: sendTitle, disabled: submitDisabled, replies,
      empty: !hasDraftContent && !hasPendingContent, press: () => void submit(),
    },
    full: contextLeft === undefined ? undefined : 100 - contextLeft,
    submit: () => void submitRef.current(),
    speaks: setPhoneDraftActionActive,
    cue: cueSeat,
  };
  usePhoneBoxLines(phone ? chromeRow : null, textareaRef, draftStore);

  const afterMenuRef = useRef<(() => void) | null>(null);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [focusPermissionsOnOpen, setFocusPermissionsOnOpen] = useState(false);
  const handleModelMenuOpenChange = useCallback((next: boolean) => {
    if (!next) setFocusPermissionsOnOpen(false);
    setModelMenuOpen(next);
  }, []);
  useLayoutEffect(() => {
    if (phone && (!phoneTitle || (phoneTitle.agent && !phoneTitle.agent.target))) {
      handleModelMenuOpenChange(false);
    }
  }, [phone, phoneTitle?.target, phoneTitle?.agent?.target, handleModelMenuOpenChange]);
  const openPlanExitPicker = useCallback(() => {
    phoneTitle?.agent?.open();
    setFocusPermissionsOnOpen(true);
    setModelMenuOpen(true);
  }, [phoneTitle?.agent]);
  useEffect(() => draftStore?.onModelAsk(() => {
    phoneTitle?.agent?.open();
    setModelMenuOpen(true);
  }), [draftStore, phoneTitle?.agent]);
  const optionGestureGuard = useHeldOptionGestureGuard();
  const identity = contract.core.identity;
  const modeBindingKey = [
    identity.chatId,
    identity.scope,
    identity.agentId ?? "",
    identity.sessionId ?? "",
    identity.sourceKey ?? "",
  ].join("\u0000");
  const observedModelOptions = contract.addOns.profile.available
    ? contract.addOns.profile.modelOptions
    : undefined;
  // Fence local admission and option errors to the gesture and runtime that
  // produced them. Late native outcomes arrive through the profile instead.
  const pickerKey = JSON.stringify([modeBindingKey, observedModelOptions?.controls[0]?.bindingKey]);
  const pickSequence = useRef(0);
  const [pickError, setPickError] = useState<string>();
  const [dismissed, setDismissed] = useState<string>();
  const presentation = contract.addOns.profile.available ? contract.addOns.profile.presentation : undefined;
  const noticeKey = presentation?.selectionError
    ? JSON.stringify([pickerKey, presentation.selectionErrorId ?? presentation.selectionError, presentation.selectionErrorStatus]) : undefined;
  const notice = noticeKey && noticeKey !== dismissed ? presentation : undefined;
  useLayoutEffect(() => {
    setPickError(undefined);
    return () => { pickSequence.current++; };
  }, [pickerKey]);
  const dismissPickerNotice = useCallback(() => {
    ++pickSequence.current;
    setPickError(undefined);
    if (notice) {
      setDismissed(noticeKey);
      notice.dismissSelectionError?.();
    }
  }, [noticeKey, notice]);
  const beginPick = useCallback(() => {
    dismissPickerNotice();
    const sequence = pickSequence.current;
    return (message: string) => {
      if (sequence === pickSequence.current) setPickError(message);
    };
  }, [dismissPickerNotice]);
  const pickerMessage = contract.addOns.profile.available
    ? pickError ?? notice?.selectionError : undefined;
  const retrySelection = !pickError && notice?.retrySelection;
  const retry = retrySelection ? () => fireUserAction(retrySelection, {
    area: "composer", action: "model.change", toast: false,
    message: (error) => pickFailure(error, "Model"), setError: beginPick(),
  }) : undefined;
  // Catalog refreshes recreate the action closures. A new attempt gets a new
  // deadline, but refreshing the same outcome must never extend it.
  const noticeRef = useRef<HTMLDivElement>(null);
  const dismissRef = useRef(dismissPickerNotice);
  useLayoutEffect(() => { dismissRef.current = dismissPickerNotice; }, [dismissPickerNotice]);
  useEffect(() => {
    if (!pickerMessage) return;
    const expire = () => {
      if (noticeRef.current?.matches(":focus-within, :hover")) {
        timer = window.setTimeout(expire, 1000);
        return;
      }
      dismissRef.current();
    };
    let timer = window.setTimeout(expire, 8000);
    return () => window.clearTimeout(timer);
  }, [pickerKey, pickerMessage, noticeKey]);
  const observedModeControl = planModeOf(observedModelOptions, undefined)?.control;
  const observedRuntimeBindingKey = observedModeControl?.bindingKey?.trim() ?? "";
  const [priorNonPlanMode, setPriorNonPlanMode] = useState<{
    bindingKey: string;
    controlId: string;
    runtimeBindingKey: string;
    choiceId: string;
  } | null>(null);
  useEffect(() => {
    if (!observedModeControl || !observedRuntimeBindingKey) {
      setPriorNonPlanMode((prev) => (prev === null ? prev : null));
      return;
    }
    const plan = planChoiceOf(observedModeControl);
    const current = observedModeControl.current;
    const validNonPlan =
      plan &&
      current &&
      current !== plan.id &&
      observedModeControl.choices.some(
        (choice) => choice.id === current && !choice.disabledReason,
      );
    if (validNonPlan) {
      setPriorNonPlanMode((prev) =>
        prev &&
        prev.bindingKey === modeBindingKey &&
        prev.controlId === observedModeControl.id &&
        prev.runtimeBindingKey === observedRuntimeBindingKey &&
        prev.choiceId === current
          ? prev
          : {
              bindingKey: modeBindingKey,
              controlId: observedModeControl.id,
              runtimeBindingKey: observedRuntimeBindingKey,
              choiceId: current,
            },
      );
      return;
    }
    setPriorNonPlanMode((prev) => {
      if (!prev) return prev;
      if (
        prev.bindingKey !== modeBindingKey ||
        prev.controlId !== observedModeControl.id ||
        prev.runtimeBindingKey !== observedRuntimeBindingKey ||
        !observedModeControl.choices.some(
          (choice) =>
            choice.id === prev.choiceId &&
            choice !== plan &&
            !choice.disabledReason,
        )
      ) {
        return null;
      }
      return prev;
    });
  }, [modeBindingKey, observedModeControl, observedRuntimeBindingKey]);
  const confirmedPriorModeId =
    priorNonPlanMode &&
    priorNonPlanMode.bindingKey === modeBindingKey &&
    observedModeControl &&
    observedRuntimeBindingKey &&
    priorNonPlanMode.controlId === observedModeControl.id &&
    priorNonPlanMode.runtimeBindingKey === observedRuntimeBindingKey
      ? priorNonPlanMode.choiceId
      : undefined;

  const runtimeMode = contract.core.composer.runtimeMode;
  const validRuntimeMode =
    runtimeMode === "headed" || runtimeMode === "headless" ? runtimeMode : null;
  const terminalDoor = contract.core.composer.terminalDoor;
  const inspectBrief = contract.core.composer.inspectBrief;
  // The pane's own Brief: open it, or say honestly why this session's Brief
  // cannot open from here (a peer lane). Never a stand-in route.
  const brief: ComposerBrief | null = inspectBrief
    ? { open: inspectBrief, disabledReason: null }
    : contract.core.composer.inspectBriefUnavailableReason
      ? { open: null, disabledReason: contract.core.composer.inspectBriefUnavailableReason }
      : null;
  // Telemetry lanes always show the ring; otherwise the subscription ring sits
  // with the profile's effort control, as before.
  const usageRingShown = Boolean(
    contract.addOns.telemetry ||
      (contract.addOns.profile.available && !chatScopedModelCatalog),
  );
  const customAddOnChips = contract.addOns.custom
    .filter((addOn) => addOn.capability.available)
    .map((addOn) => (
      <span
        key={addOn.id}
        className="lens-composer-control lens-composer-chip lens-composer-custom-chip"
        data-addon={addOn.id}
      >
        {addOn.label}
      </span>
    ));
  const modelChip = contract.addOns.profile.available ? (
    <ModelChip
      framed={framed}
      phoneTitle={phoneTitle}
      open={modelMenuOpen}
      onOpenChange={handleModelMenuOpenChange}
      focusPermissionsOnOpen={focusPermissionsOnOpen}
      confirmedPriorModeId={confirmedPriorModeId}
      gestureGuard={optionGestureGuard}
    />
  ) : null;
  const effort = contract.addOns.profile.available && !chatScopedModelCatalog ? (
    <ReasoningEffortSelect />
  ) : null;
  const overflow = phone || foldLevel > 0 ? (
    <ComposerOverflowMenu
      terminalDoor={!phoneTitle && (phone || foldLevel >= 2) ? terminalDoor ?? null : null}
      runtimeMode={(phone || foldLevel >= 2) && !terminalDoor ? validRuntimeMode : null}
      projectScope={contract.core.composer.projectScope ?? null}
      workingDirectory={contract.core.composer.workingDirectory ?? null}
      commands={
        !phone && foldLevel >= 2
          ? {
              label: commandCatalog ? "Commands and skills" : "Insert / command",
              disabled: disabled || submissionUnavailable,
              open: openCommandMenu,
            }
          : null
      }
    />
  ) : null;
  const planBar = (
    <PlanModeBar
      confirmedPriorModeId={confirmedPriorModeId}
      gestureGuard={optionGestureGuard}
      onRequireExplicitModeChoice={openPlanExitPicker}
    />
  );
  const voicePreview = preview ? (
    <DraftVoicePreview
      draftStore={useIsolatedDraft ? draftStore : undefined}
      fallbackValue={fallbackDraft}
      preview={preview}
    />
  ) : null;
  const heldSends = heldSend && draftStore ? (
    <>
      <AuxNoticeStrip
        tone="warn"
        className="lens-composer-plan-bar lens-composer-held"
        data-testid="composer-held-send"
        label="Queued"
        detail={connection === "connected" ? "Sends in order after the message ahead of it" : "Sends when reconnected"}
      />
      <ol className="lens-composer-queued" aria-label="Queued messages" data-testid="composer-queued-sends">
        {(held?.queued ?? []).map((item) => (
          <li key={item.id} className="lens-composer-queued-item" data-queued-send={item.id}>
            <span className="lens-composer-queued-text">{item.text.trim() || `${item.attachments.length} attachment(s)`}</span>
            <button
              type="button"
              className="lens-composer-plan-bar-exit"
              aria-label={`Cancel queued message: ${item.text.trim().slice(0, 40)}`}
              onClick={() => draftStore.cancelQueued(item.id)}
            >
              Cancel
            </button>
          </li>
        ))}
      </ol>
    </>
  ) : null;
  const pickerError = pickerMessage && !modelMenuOpen && !phoneTitle?.agent?.target ? <PickerError message={pickerMessage} /> : null;
  const insertMention = allowMentions && !disabled
    ? control ? mentions.openFromButton : () => insertTokenAtCaret("@")
    : undefined;
  const pickerFeedback = { message: pickerMessage, menuOpen: modelMenuOpen, begin: beginPick, dismiss: dismissPickerNotice, retry, noticeRef };
  if (framed) {
    const controls: ComposerControls = {
      afterMenu: (action) => { afterMenuRef.current = action; },
      focusText: () => textareaRef.current?.focus({ preventScroll: true }),
      attach: {
        files: surfaceAcceptsFiles,
        note: surfaceAcceptsFiles
          ? canAttachImages ? "Up to 100 MB" : "This model can't read images"
          : imageAttachmentUnavailableReason ?? "PNG, JPEG, WebP, or GIF",
        title: surfaceAcceptsFiles ? SUPPORTED_ATTACHMENT_TOOLTIP : imageAttachmentUnavailableReason ?? SUPPORTED_IMAGE_TOOLTIP,
        pick: handlePickImage,
      },
      mention: allowMentions ? insertMention ?? null : undefined,
      channel: disabled ? null : () => insertTokenAtCaret("#"),
      commands: !submissionUnavailable && !disabled ? openCommandMenu : null,
      later: !onSubmit && inFlight && steer && !submitByDefault && (hasDraftContent || hasPendingContent) && !submitDisabled ? letWait : null,
      terminal: terminalDoor ?? null,
      runtimeMode: validRuntimeMode,
      brief,
      limits: { shown: usageRingShown, open: limitsOpen, setOpen: setLimitsOpen },
      model: modelChip,
      project: { open: projectMenuOpen, setOpen: setProjectMenuOpen },
      openModel: () => {
        setFocusPermissionsOnOpen(false);
        setModelMenuOpen(true);
      },
      openPermissions: () => {
        setFocusPermissionsOnOpen(true);
        setModelMenuOpen(true);
      },
    };
    return (
      <PickerFeedback.Provider value={pickerFeedback}>
        <ComposerControlsProvider value={controls}>
          <ComposerSeat seat="above">{planBar}{heldSends}</ComposerSeat>
          {imageFileInput}
          <AuxQuoteBand chatId={contract.core.identity.chatId} />
          {attachmentPreview}
          <div className="lens-composer-line">
            <PlusMenu after={afterMenuRef} />
            <div className="lens-composer-write">
              {frame?.small ? <div ref={frame.lineRef} className="lens-composer-line-says" hidden={hasDraftContent} /> : null}
              {composerInput}
            </div>
            {actionOwner ? (
              <span key={actionOwner} className="lens-composer-voice">{draftAction?.(captureSelection)}</span>
            ) : null}
            <span className="lens-composer-send-slot">{frame?.small ? <RoomAroundSend /> : null}{sendButton}</span>
          </div>
          {voicePreview}
          {mentions.status}
          {attachmentErrorRow}
          {pickerError}
          <ComposerPlace place="bar-left" />
          <ComposerPlace place="bar-right" />
          <ComposerPlace place="under-left" />
          <ComposerPlace place="under-right" />
        </ComposerControlsProvider>
      </PickerFeedback.Provider>
    );
  }
  return (
    <PickerFeedback.Provider value={pickerFeedback}>
      {phoneTitle?.agent ? <PhoneAgentControls title={phoneTitle} picker={modelChip} /> : phoneTitle && createPortal(<>
        {modelChip}
        {terminalDoor && <TerminalDoorButton door={terminalDoor} phone />}
      </>, phoneTitle.target)}
      {phone && <div ref={setCueSeat} className="lens-phone-cue-seat" />}
      {planBar}
      {imageFileInput}
      {!phone && composerInput}
      {voicePreview}
      {heldSends}
      {mentions.status}
      {attachmentPreview}
      {attachmentErrorRow}
      {pickerError}
      <div
        ref={setChromeRow}
        className="lens-composer-chrome u-row"
        data-phone-composer={phone || undefined}
        data-speaking={phone && phoneDraftActionActive ? "" : undefined}
        data-fold-level={foldLevel}
      >
        <AttachmentMenu
          attachmentCount={attachments.length}
          acceptsFiles={surfaceAcceptsFiles}
          canAttachImages={canAttachImages}
          unavailableReason={imageAttachmentUnavailableReason}
          onPickImage={handlePickImage}
          showMentionItem={allowMentions}
          onInsertMention={insertMention}
          onInsertChannel={!disabled ? () => insertTokenAtCaret("#") : undefined}
          onOpenCommands={(commandCatalog || (phone && !disabled)) && !submissionUnavailable ? openCommandMenu : undefined}
          title={attachTitle}
          phoneControls={phone ? <>
            {usageRingShown && <div className="lens-phone-tool"><span>Context and limits</span><UsageRing /></div>}
            {customAddOnChips.length > 0 && <div className="lens-composer-phone-controls">{customAddOnChips}</div>}
            {overflow}
          </> : null}
        />
        {phone ? composerInput : (
          <>
            {foldLevel < 2 ? slashButton : null}
            {customAddOnChips}
            {modelChip}
            <div className="u-flex-1" />
            {overflow}
            {foldLevel < 2 && terminalDoor ? (
              <TerminalDoorButton door={terminalDoor} />
            ) : foldLevel < 2 && validRuntimeMode ? (
              <RuntimeModeIndicator mode={validRuntimeMode} />
            ) : null}
            {brief ? <BriefButton brief={brief} /> : null}
            {usageRingShown ? <UsageRing /> : null}
            {effort}
          </>
        )}
        {!phone && actionOwner && <Fragment key={actionOwner}>{draftAction?.(captureSelection)}</Fragment>}
        <span className="lens-composer-send-slot">
          {phone ? (
            <PhoneBoxContext.Provider value={phoneBox}>
              <Fragment key={actionOwner}>
                {(actionOwner ? draftAction?.(captureSelection) : null) ?? <PhoneBoxKey main={phoneBox.main} full={phoneBox.full} />}
              </Fragment>
            </PhoneBoxContext.Provider>
          ) : sendButton}
        </span>
      </div>
    </PickerFeedback.Provider>
  );
}

// Keep the sheet's controls under this exact lane's contract, even when
// a different chat is mounted in another pane.
function PhoneAgentControls({ title, picker }: { title: PhoneTitle; picker: ReactNode }) {
  const contract = useChatContract();
  const agent = title.agent!;
  const feedback = useContext(PickerFeedback);
  const profile = contract.addOns.profile;
  const provider = profile.available && (profile.desiredModel?.provider ?? activeProviderFromContract(contract));
  const label = profile.available && (profile.presentation?.label ?? (provider && formatModelLabel(provider)));
  const options = profile.available ? profile.modelOptions : undefined;
  const effort = options?.controls.find(control => control.role === "reasoning");
  const door = contract.core.composer.terminalDoor;
  const level = effort?.choices.find(choice => choice.id === effort.current)?.label;
  const line = [label, level].filter(Boolean).join(" · ");
  const name = { className: "lens-phone-identity", mark: title.mark, title: title.title, line } as const;
  return <>
    {createPortal(agent.switcher ?
      // the header switches agents; settings sit on the current agent's row.
      <PhonePill {...name} data-agent-switch="" aria-haspopup="dialog"
        aria-label={`Switch agent: ${title.title}`} onClick={agent.switcher.open} {...agent.switcher.swipe} /> :
      <PhonePill {...name} aria-haspopup="dialog" aria-expanded={!!agent.target} onClick={agent.open} />, title.target)}
    {agent.target && createPortal(<>
      {picker}
      {!feedback.menuOpen && feedback.message && <PickerError message={feedback.message} />}
      {effort ? (
        <div className="lens-agent-row lens-agent-effort" title={effort.disabledReason}>
          <span>Effort</span>
          <ModelOptionLevels control={effort} />
        </div>
      ) : null}
      {door && <button type="button" className="lens-agent-row lens-agent-terminal"
        disabled={!!door.disabledReason} title={door.disabledReason ?? door.label}
        aria-label={door.label} onClick={event => {
          if (door.disabledReason) return;
          door.onOpen({ trusted: event.nativeEvent.isTrusted });
          agent.close();
        }}>
        <SquareTerminal aria-hidden="true" /> Terminal
      </button>}
    </>, agent.target)}
  </>;
}

function TerminalDoorButton({
  door,
  phone,
}: {
  door: NonNullable<ChatContract["core"]["composer"]["terminalDoor"]>;
  phone?: boolean;
}) {
  const disabled = Boolean(door.disabledReason);
  const tip = door.disabledReason ?? door.label;
  return (
    <TooltipProvider>
      <Tooltip side="top" label={tip}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={door.label}
          title={tip}
          data-testid="composer-terminal-door"
          className="lens-composer-control lens-composer-chip lens-composer-terminal-door"
          data-icon-only="true"
          onClick={(event) => {
            if (!disabled) door.onOpen({ trusted: event.nativeEvent.isTrusted });
          }}
        >
          {phone ? <SquareTerminal className="lens-composer-icon" aria-hidden="true" /> : door.kind === "shell"
            ? <Terminal className="lens-composer-icon" aria-hidden="true" />
            : <Monitor className="lens-composer-icon" aria-hidden="true" />}
        </Button>
      </Tooltip>
    </TooltipProvider>
  );
}

function RuntimeModeIndicator({ mode }: { mode: "headed" | "headless" }) {
  const label = mode === "headed" ? "Headed" : "Headless";
  const Icon = mode === "headed" ? Monitor : Cpu;
  return (
    <TooltipProvider>
      <Tooltip side="top" label={label}>
        <span
          className="lens-composer-runtime-mode"
          role="img"
          tabIndex={0}
          aria-label={label}
          data-runtime-mode={mode}
        >
          <Icon className="lens-composer-icon" aria-hidden="true" />
        </span>
      </Tooltip>
    </TooltipProvider>
  );
}

type ComposerBrief =
  | { open: () => void; disabledReason: null }
  | { open: null; disabledReason: string };

/** The pane's own session brief (A-050 inspectBrief), beside the ring.
 *  Same name as the header's ⓘ: "Session brief". */
function BriefButton({ brief }: { brief: ComposerBrief }) {
  const tip = brief.disabledReason ?? "Session brief";
  return (
    <TooltipProvider>
      <Tooltip side="top" label={tip}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Session brief"
          title={tip}
          disabled={!brief.open}
          data-testid="composer-brief-button"
          className="lens-composer-control lens-composer-chip"
          data-icon-only="true"
          onClick={() => brief.open?.()}
        >
          <Info className="lens-composer-icon" aria-hidden="true" />
        </Button>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * story 2 (narrow design): a narrow chat host keeps every session
 * control, folded here, never dropped. Each entry runs the same action under
 * the same name as its bar control: the terminal door opens the same
 * terminal, the project entry opens the same picker list, Commands opens the
 * same command menu. The button reads "More" with the count of folded
 * session controls (Commands is listed under them, not counted). The Brief,
 * the context ring, Send and Stop never fold.
 */
function ComposerOverflowMenu({
  terminalDoor,
  runtimeMode,
  projectScope,
  workingDirectory,
  commands,
}: {
  terminalDoor: NonNullable<ChatContract["core"]["composer"]["terminalDoor"]> | null;
  runtimeMode: "headed" | "headless" | null;
  projectScope: ChatProjectScopeAction | null;
  workingDirectory: NonNullable<ChatContract["core"]["composer"]["workingDirectory"]> | null;
  commands: { label: string; disabled: boolean; open(): void } | null;
}) {
  // Run after the menu has closed and released focus, so the terminal or
  // the command menu keeps the focus it takes.
  const pendingAction = useRef<(() => void) | null>(null);
  // Radix's select event is synthetic: the door's trust comes from the
  // operator's own pointer or key on the item.
  const doorTrusted = useRef(false);
  // story 2 (narrow design): the scope row's project note and working
  // folder fold with the picker (WorkingDirectoryScopeBar); they are listed
  // here, read-only, so nothing is dropped. A picker takes the note's seat.
  const projectNote = !projectScope ? workingDirectory?.project?.trim() || null : null;
  const folderPath =
    workingDirectory?.status === "reported" && workingDirectory.path?.trim()
      ? workingDirectory.path.trim()
      : null;
  const folded =
    (terminalDoor || runtimeMode ? 1 : 0) + (projectScope || projectNote ? 1 : 0);
  if (folded === 0 && !commands && !folderPath) return null;
  const doorDisabled = Boolean(terminalDoor?.disabledReason);
  const RuntimeIcon = runtimeMode === "headed" ? Monitor : Cpu;
  const runtimeLabel = runtimeMode === "headed" ? "Headed" : "Headless";
  return (
    <span className="lens-composer-overflow" data-testid="composer-overflow">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="More session controls"
            title="More: folded composer controls"
            data-testid="composer-overflow-trigger"
            className="lens-composer-control lens-composer-chip lens-composer-overflow-trigger"
          >
            <MoreHorizontal className="lens-composer-icon" aria-hidden="true" />
            <span>More</span>
            {folded > 0 ? (
              <span className="lens-composer-overflow-count" data-testid="composer-overflow-count">
                {folded}
              </span>
            ) : null}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="lens-composer-overflow-menu"
          data-testid="composer-overflow-menu"
          onCloseAutoFocus={(event) => {
            const action = pendingAction.current;
            if (!action) return;
            pendingAction.current = null;
            event.preventDefault();
            action();
          }}
        >
          <DropdownMenuLabel>Folded from the composer</DropdownMenuLabel>
          {terminalDoor ? (
            <DropdownMenuItem
              aria-label={terminalDoor.label}
              title={terminalDoor.disabledReason ?? terminalDoor.label}
              disabled={doorDisabled}
              data-testid="composer-overflow-terminal-door"
              onPointerDown={(event) => { doorTrusted.current = event.nativeEvent.isTrusted; }}
              onKeyDown={(event) => { doorTrusted.current = event.nativeEvent.isTrusted; }}
              onSelect={() => {
                const trusted = doorTrusted.current;
                doorTrusted.current = false;
                if (!doorDisabled) pendingAction.current = () => terminalDoor.onOpen({ trusted });
              }}
            >
              {terminalDoor.kind === "shell"
                ? <Terminal className="lens-composer-menu-icon" aria-hidden="true" />
                : <Monitor className="lens-composer-menu-icon" aria-hidden="true" />}
              <span className="lens-composer-menu-copy">
                <span>{terminalDoor.label}</span>
                {terminalDoor.disabledReason ? <span>{terminalDoor.disabledReason}</span> : null}
              </span>
            </DropdownMenuItem>
          ) : runtimeMode ? (
            <DropdownMenuLabel
              className="lens-composer-overflow-status"
              data-runtime-mode={runtimeMode}
              data-testid="composer-overflow-runtime-mode"
            >
              <RuntimeIcon className="lens-composer-menu-icon" aria-hidden="true" />
              <span>{runtimeLabel}</span>
            </DropdownMenuLabel>
          ) : null}
          {projectScope ? <ProjectPickerOverflowEntry scope={projectScope} /> : null}
          {projectNote ? (
            <DropdownMenuLabel
              className="lens-composer-overflow-status"
              title={`Project: ${projectNote}`}
              data-testid="composer-overflow-project-note"
            >
              <Layers className="lens-composer-menu-icon" aria-hidden="true" />
              <span>{projectNote}</span>
            </DropdownMenuLabel>
          ) : null}
          {folderPath ? (
            <DropdownMenuLabel
              className="lens-composer-overflow-status"
              title={`Reported working folder: ${folderPath}`}
              data-testid="composer-overflow-folder"
            >
              <Folder className="lens-composer-menu-icon" aria-hidden="true" />
              <span className="u-truncate">{folderPath}</span>
            </DropdownMenuLabel>
          ) : null}
          {commands ? (
            <>
              {folded > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem
                aria-label={commands.label}
                disabled={commands.disabled}
                data-testid="composer-overflow-commands"
                onSelect={() => {
                  if (!commands.disabled) pendingAction.current = commands.open;
                }}
              >
                <Slash className="lens-composer-menu-icon" aria-hidden="true" />
                <span>Commands</span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

/** The project picker's fold: a submenu with the picker's own rows. */
function ProjectPickerOverflowEntry({ scope }: { scope: ChatProjectScopeAction }) {
  const choices = useProjectChoices(scope);
  const label = projectScopeLabel(scope, choices.choices);
  return (
    <DropdownMenuSub
      onOpenChange={(open) => {
        if (open) void choices.load();
      }}
    >
      <DropdownMenuSubTrigger
        title={projectScopeTitle(scope, label)}
        disabled={Boolean(scope.disabledReason)}
        data-scoped={scope.current ? "true" : "false"}
        data-testid="composer-overflow-project-picker"
      >
        <Layers className="lens-composer-menu-icon" aria-hidden="true" />
        <span className="lens-composer-menu-copy">
          <span>{label}</span>
          {scope.disabledReason ? <span>{scope.disabledReason}</span> : null}
        </span>
      </DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="lens-composer-scope-menu">
          <ProjectScopeMenuRows scope={scope} choices={choices} />
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

function traceComposer(message: string, details?: Record<string, unknown>) {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (
      level: string,
      message: string,
      details?: unknown,
    ) => void;
  };
  debugWindow.__lensDevTrace?.("composer", message, details);
}

/** What can be put into the message, and what belongs to this chat. */
function PlusMenu({ after }: { after: MutableRefObject<(() => void) | null> }) {
  const back = useBackToText();
  // What can be attached, or why nothing can.
  const title = useComposerControls()?.attach.title;
  // The button stands on the last line of the text; the menu opens above the first.
  const button = useRef<HTMLButtonElement>(null);
  const [boxAbove, setBoxAbove] = useState(0);
  const measure = (open: boolean) => {
    const box = button.current?.closest(".lens-composer-shell");
    if (open && box) setBoxAbove(Math.max(0, button.current!.getBoundingClientRect().top - box.getBoundingClientRect().top));
  };
  return (
    <DropdownMenu onOpenChange={measure}>
      <DropdownMenuTrigger asChild>
        <IconButton ref={button} type="button" title={title} aria-label="Add content" variant="ghost" size="icon-sm" className="lens-composer-round">
          <Plus className="lens-composer-icon" aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={boxAbove + 6}
        className="lens-composer-pop"
        data-width="plus"
        onInteractOutside={back.onInteractOutside}
        onCloseAutoFocus={(event) => {
          const action = after.current;
          after.current = null;
          back.onCloseAutoFocus?.(event);
          action?.();
        }}
      >
        <ComposerPlace place="plus" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AttachmentMenu({
  phoneControls,
  attachmentCount = 0,
  acceptsFiles = false,
  canAttachImages = true,
  unavailableReason,
  onPickImage,
  showMentionItem = true,
  onInsertMention,
  onInsertChannel,
  onOpenCommands,
  title,
}: {
  phoneControls: ReactElement | null;
  attachmentCount?: number;
  acceptsFiles?: boolean;
  canAttachImages?: boolean;
  unavailableReason?: string | null;
  onPickImage: () => void | Promise<void>;
  showMentionItem?: boolean;
  onInsertMention?: () => void;
  onInsertChannel?: () => void;
  onOpenCommands?: () => void;
  title: string;
}) {
  const pendingFocusAction = useRef<(() => void) | null>(null);
  const attachmentNote = acceptsFiles
    ? canAttachImages
      ? "Images, audio, PDFs, or any file (up to 100 MB)"
      : "Any file (up to 100 MB); this model can't read images"
    : (unavailableReason ?? "PNG, JPEG, WebP, or GIF");
  const attachmentTitle = acceptsFiles
    ? SUPPORTED_ATTACHMENT_TOOLTIP
    : (unavailableReason ?? SUPPORTED_IMAGE_TOOLTIP);

  const [sheetFrom, setSheetFrom] = useState<Element | null>(null);
  const closeSheet = () => setSheetFrom(null);
  usePhonePreview(sheetFrom !== null, closeSheet);
  if (phoneControls) {
    // What goes to the text field waits until the sheet has given the focus back.
    const rows = [
      { label: attachmentCount > 0 ? `Add attachment (${attachmentCount})` : "Add attachment", note: attachmentNote,
        icon: acceptsFiles ? <Paperclip /> : <ImageIcon />, run: () => void onPickImage(), now: true },
      ...(showMentionItem ? [{ label: "Insert @ mention", note: "", icon: <AtSign />, run: onInsertMention, now: false }] : []),
      { label: "Insert # channel", note: "", icon: <Hash />, run: onInsertChannel, now: false },
      { label: "Insert / command", note: "", icon: <Slash />, run: onOpenCommands, now: false },
    ];
    return <>
      <PhoneSign bare label="Add content" title={attachmentTitle || title} aria-haspopup="dialog" aria-expanded={sheetFrom !== null}
        onClick={(event) => setSheetFrom(event.currentTarget)}><Plus /></PhoneSign>
      {sheetFrom && (
        <PhoneSheet label="Add" from={sheetFrom} onClose={closeSheet}>
          <div className="lens-phone-more">
            {rows.map(({ label, note, icon, run, now }) => (
              <button type="button" key={label} className="lens-phone-tool" disabled={!run} onClick={() => {
                closeSheet();
                if (now) run?.();
                else if (run) requestAnimationFrame(run);
              }}>{icon}<span>{label}{note && <small>{note}</small>}</span></button>
            ))}
            {phoneControls}
          </div>
        </PhoneSheet>
      )}
    </>;
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title={attachmentTitle || title}
          aria-label="Add content"
          variant="ghost"
          size="icon-sm"
          className="lens-composer-control lens-composer-chip"
          data-icon-only="true"
        >
          <Plus className="lens-composer-icon" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="lens-composer-attach-menu"
        onCloseAutoFocus={(event) => {
          const action = pendingFocusAction.current;
          if (!action) return;
          pendingFocusAction.current = null;
          event.preventDefault();
          action();
        }}
      >
        <DropdownMenuLabel>Insert into message</DropdownMenuLabel>
        <DropdownMenuItem
          aria-label="Add attachment"
          onSelect={() => {
            void onPickImage();
          }}
        >
          {acceptsFiles ? (
            <Paperclip className="lens-composer-menu-icon" />
          ) : (
            <ImageIcon className="lens-composer-menu-icon" />
          )}
          <span className="lens-composer-menu-copy">
            <span>
              Add attachment
              {attachmentCount > 0 ? ` (${attachmentCount})` : ""}
            </span>
            <span>{attachmentNote}</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {showMentionItem ? (
          <DropdownMenuItem
            disabled={!onInsertMention}
            onSelect={() => {
              if (onInsertMention) pendingFocusAction.current = onInsertMention;
            }}
          >
            <AtSign className="lens-composer-menu-icon" />
            <span className="lens-composer-menu-copy">
              <span>Insert @ mention</span>
              <span>Mention an agent or person</span>
            </span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          disabled={!onInsertChannel}
          onSelect={() => {
            if (onInsertChannel) pendingFocusAction.current = onInsertChannel;
          }}
        >
          <Hash className="lens-composer-menu-icon" />
          <span className="lens-composer-menu-copy">
            <span>Insert # channel</span>
            <span>Link a channel</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!onOpenCommands}
          onSelect={() => {
            if (onOpenCommands) pendingFocusAction.current = onOpenCommands;
          }}
        >
          <Slash className="lens-composer-menu-icon" />
          <span className="lens-composer-menu-copy">
            <span>Insert / command</span>
            <span>{onOpenCommands ? "Browse commands" : "Unavailable"}</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function activeProviderFromContract(contract: ChatContract): string | null {
  const profile = contract.addOns.profile;
  if (!profile.available) return null;
  return (
    profile.activeModel?.provider ??
    profile.activeProfile?.bundle.provider ??
    null
  );
}

// At most this many model rows render at once. The models.dev catalog is ~5k
// offerings across ~150 providers; mounting them all in a Radix menu (no
// virtualization) is what made picker search janky. Users narrow by typing.
const MODEL_RESULT_CAP = 50;

// Composer model pill. Profiles stay in the header/settings; this only
// swaps the provider/model used by the current chat profile.
function ModelChip({
  framed = false,
  phoneTitle,
  open,
  onOpenChange,
  focusPermissionsOnOpen,
  confirmedPriorModeId,
  gestureGuard,
}: {
  framed?: boolean;
  phoneTitle?: PhoneTitle;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  focusPermissionsOnOpen?: boolean;
  confirmedPriorModeId?: string;
  gestureGuard: HeldOptionGestureGuard;
}) {
  const contract = useChatContract();
  const providerPort = useProviderPort();
  const profile = contract.addOns.profile;
  const { inFlight } = contract.core.lifecycle;
  const activeModel = profile.available ? profile.activeModel : null;
  const modelDescription = profile.available ? profile.activeModelDescription : undefined;
  const presentation = profile.available ? profile.presentation : undefined;
  const feedback = useContext(PickerFeedback);
  const modelOptions = profile.available ? profile.modelOptions : undefined;
  const reasoningControl = modelOptions?.controls.find((control) => control.role === "reasoning");
  // The model chip may show the picked effort before a native result; the
  // option control still describes the actual model's effective selection.
  const effortWord = effortInWords(presentation, reasoningControl);
  const listModelGroups =
    profile.available && typeof profile.listModelGroups === "function"
      ? profile.listModelGroups
      : null;
  const chatScopedCatalog = listModelGroups !== null;
  const desiredModel = profile.available ? profile.desiredModel : undefined;
  const activeProvider = activeProviderFromContract(contract);
  const desiredProvider = desiredModel?.provider ?? null;
  const provider = desiredProvider ?? activeProvider;
  const desiredPending =
    desiredProvider !== null && desiredProvider !== activeProvider;
  const checkedModelId = desiredPending
    ? desiredProvider
    : (profile.available && profile.activeChoiceId) ? profile.activeChoiceId : provider;
  const reasoningEffort =
    desiredModel?.reasoningEffort ?? activeModel?.reasoningEffort ?? "auto";
  const label = presentation?.label ?? (provider ? formatModelLabel(provider) : "—");
  const [groups, setGroups] = useState<ProviderGroup[]>([]);
  const [groupsStale, setGroupsStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [query, setQuery] = useState("");
  const optionsRef = useRef<HTMLDivElement>(null);
  const refreshSeqRef = useRef(0);
  const refreshingRef = useRef(false);
  const hasLoadedOnOpenRef = useRef(false);
  const openedModelOptionsRef = useRef<ChatModelOptions | undefined>(undefined);
  const wasOpenRef = useRef(false);

  const refreshModels = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    refreshingRef.current = true;
    setLoading(true);
    setCatalogError(false);
    try {
      const nextGroups = listModelGroups
        ? await listModelGroups()
        : (await providerPort.listProviders()).groups;
      if (seq !== refreshSeqRef.current) return;
      hasLoadedOnOpenRef.current = true;
      setGroups(nextGroups);
      setGroupsStale(false);
    } catch (error) {
      if (seq !== refreshSeqRef.current) return;
      console.warn("[models] failed to load provider catalog", error);
      setGroups([]);
      setCatalogError(true);
    } finally {
      if (seq === refreshSeqRef.current) {
        refreshingRef.current = false;
        setLoading(false);
      }
    }
  }, [listModelGroups, providerPort]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      hasLoadedOnOpenRef.current = false;
      openedModelOptionsRef.current = modelOptions;
      if (chatScopedCatalog) setGroups([]);
      setGroupsStale(false);
      void refreshModels();
      return;
    }
    if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      hasLoadedOnOpenRef.current = false;
      refreshSeqRef.current += 1;
      refreshingRef.current = false;
      setGroupsStale(false);
      setLoading(false);
      setQuery("");
    }
  }, [open, chatScopedCatalog, modelOptions, refreshModels]);

  // When an option change republishes the catalog while the picker stays open,
  // never leave enabled model rows holding old catalogOffer values.
  useEffect(() => {
    if (!open || !chatScopedCatalog) return;
    // A cold session can publish its first choices while the failed picker
    // is still open. Use the new offers without issuing another request.
    if (catalogError && profile.available && profile.modelGroups?.length && !profile.presentation?.readOnly) {
      hasLoadedOnOpenRef.current = true;
      setCatalogError(false);
    }
    if (modelOptions === openedModelOptionsRef.current) return;
    openedModelOptionsRef.current = modelOptions;
    if (profile.available && profile.modelGroups !== undefined) {
      setGroupsStale(false);
      return;
    }
    if (!refreshingRef.current) {
      setGroupsStale(true);
      void refreshModels();
    }
  }, [open, chatScopedCatalog, modelOptions, profile, refreshModels, catalogError]);

  const effectiveGroups =
    chatScopedCatalog &&
    profile.available &&
    profile.modelGroups !== undefined &&
    hasLoadedOnOpenRef.current &&
    !loading &&
    !catalogError
      ? profile.modelGroups
      : groups;

  // Filter against the DEFERRED query so the text input stays responsive while
  // React re-renders the result list off the typing path.
  const deferredQuery = useDeferredValue(query);
  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const preferredProviders = profile.available
    ? profile.preferredProviders
    : undefined;
  const orderedGroups = useMemo(
    () => prioritizeProviderGroups(effectiveGroups, preferredProviders),
    [effectiveGroups, preferredProviders],
  );

  // Precompute search keys once per catalog load; filter + cap on each keystroke.
  // See modelPickerFilter — the cap is what keeps the picker fast (the full
  // ~5k-offering catalog never mounts at once).
  const searchIndex = useMemo(
    () => buildModelSearchIndex(orderedGroups),
    [orderedGroups],
  );
  const { filteredGroups, totalMatches, shownMatches } = useMemo(
    () => selectModels(searchIndex, normalizedQuery, MODEL_RESULT_CAP),
    [searchIndex, normalizedQuery],
  );

  const hasModels = effectiveGroups.some((group) => group.models.length > 0);
  const hasMatchingModels = totalMatches > 0;
  // Branding is presentation, never a rewrite of an opaque selection id.
  // A next-turn choice must not borrow the running model's artwork.
  const modelBrand = desiredPending
    ? effectiveGroups.find((group) => group.models.some((model) => model.id === provider))?.provider
    : profile.available && activeProvider ? profile.activeModelBrand : undefined;
  const warning = presentation?.catalogWarning && (
    <TooltipProvider>
      <Tooltip label={presentation.catalogWarning}>
        <span role="img" tabIndex={0} aria-label={presentation.catalogWarning}>
          <TriangleAlert size={14} style={{ color: "var(--lens-warning)" }} aria-hidden />
        </span>
      </Tooltip>
    </TooltipProvider>
  );
  const chipMark = modelMarkKey(modelBrand ?? provider ?? "", provider ?? "", modelBrand);
  const modelLabel = (
    <>
      {provider ? (
        hasProviderMark(chipMark)
          ? <ProviderLogo providerKey={chipMark} size={14} />
          : <span className="lens-composer-model-mark lens-composer-model-mark-fallback" aria-hidden>◆</span>
      ) : !warning && <span aria-hidden>◆</span>}
      <span
        className={
          !provider && !presentation?.label
            ? "lens-composer-chip-model lens-composer-chip-unreported u-truncate"
            : "lens-composer-chip-model u-truncate"
        }
        style={presentation?.pending ? { opacity: 0 } : undefined}
      >
        {provider || presentation?.label ? label : "Model not reported"}
      </span>
      {effortWord ? (
        // Visual only: the chip's title already states the effort, and its
        // accessible name stays the model's.
        <>
          <span className="lens-composer-chip-dot" aria-hidden>·</span>
          <span className="lens-composer-chip-effort" data-testid="composer-chip-effort" aria-hidden>{effortWord}</span>
        </>
      ) : null}
    </>
  );
  const catalogWarning = presentation?.catalogWarning;

  const back = useBackToText();
  const listRef = useRef<HTMLDivElement | null>(null);
  // Option writability is separate from model writability: a read-only model
  // with writable effort or mode still opens the picker, its list locked.
  const optionsWritable = Boolean(modelOptions?.controls.some(
    (control) => !control.disabledReason && control.choices.some((choice) => !choice.disabledReason),
  ));
  const modelListReadOnly = Boolean(presentation?.readOnly);
  const opens = optionsWritable || Boolean(presentation?.explains);
  useEffect(() => {
    if (open && modelListReadOnly && !opens) {
      onOpenChange(false);
    }
  }, [open, modelListReadOnly, opens, onOpenChange]);

  const enabledOptionControls = useCallback(
    () =>
      Array.from(
        optionsRef.current?.querySelectorAll<HTMLElement>(
          'input[type="range"]:enabled, [role="menuitemradio"]:not([data-disabled]):not([aria-disabled="true"]), [role="menuitem"]:not([data-disabled]):not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([data-disabled]):not([aria-disabled="true"])',
        ) ?? [],
      ),
    [],
  );

  useEffect(() => {
    if (!open || !focusPermissionsOnOpen) return;
    const focusTarget = () => {
      const target = optionsRef.current?.querySelector<HTMLElement>(
        '[data-plan-exit-target="true"]:not([data-disabled]):not([aria-disabled="true"]):not([disabled])',
      );
      if (target && document.activeElement !== target) {
        target.focus();
      }
    };
    focusTarget();
    const frame = window.requestAnimationFrame(focusTarget);
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusPermissionsOnOpen]);

  const phoneName = phoneTitle && {
    className: "lens-phone-identity", mark: phoneTitle.mark, title: phoneTitle.title, line: label,
  };
  const agentModel = <><span>Model</span><span className="u-truncate">{label}</span></>;
  if (presentation?.readOnly && !opens) {
    if (phoneTitle?.agent) return (
      <div className="lens-agent-row lens-agent-model" title={presentation.title}>
        {agentModel}{warning}
      </div>
    );
    if (phoneTitle) return <>
      <PhonePill {...phoneName!} onClick={phoneTitle.onBrief} />
      {warning}
    </>;
    return (
      <span className="lens-composer-chip" role="group" aria-label={presentation.title} title={presentation.title}>
        {modelLabel}
        {warning}
      </span>
    );
  }

  const enabledRows = () =>
    Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]:not([data-disabled])') ?? []);
  const pickModel = (group: ProviderGroup, model: ProviderGroup["models"][number]) => {
    if (modelListReadOnly || groupsStale || model.id === checkedModelId) return;
    if (!gestureGuard.consumeModelActivation(model.id, model.catalogOffer)) return;
    fireUserAction(
      () =>
        profile.available
          ? profile.setModel({
              provider: model.id,
              reasoningEffort,
              ...(model.catalogOffer ? { catalogOffer: model.catalogOffer } : {}),
            })
          : undefined,
      {
        area: "composer",
        action: "model.change",
        details: { provider: model.id, reasoningEffort, group: group.provider },
        message: (error) => pickFailure(error, "Model"),
        setError: feedback.begin(),
        toast: false,
      },
    );
  };

  let previousMark: string | null = null;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        {phoneTitle?.agent ? (
          <button type="button" className="lens-agent-row lens-agent-model" title={presentation?.title}>
            {agentModel}<ChevronDown aria-hidden="true" />
          </button>
        ) : phoneTitle ? (
          <PhonePill {...phoneName!} opens />
        ) : (
        <Button
          type="button"
          title={
            presentation?.title ?? (desiredPending
              ? activeProvider
                ? `Selected ${desiredProvider} for the next turn. Running ${activeProvider}. Click to switch model.`
                : `Selected ${desiredProvider} for the next turn. No model is reported as running. Click to switch model.`
              : activeProvider
                ? modelDescription
                  ? `${activeProvider} · ${modelDescription}. Click for model choices.`
                  : `Running ${activeProvider}. Click to switch model.`
                : "No model selected. Click to pick one.")
          }
          variant="ghost"
          size="sm"
          className="lens-composer-control lens-composer-chip lens-composer-model-chip"
        >
          {modelLabel}
          <ChevronDown className="lens-composer-icon-sm u-shrink-0" />
        </Button>
        )}
      </DropdownMenuTrigger>
      {warning}
      <DropdownMenuContent
        align={framed ? "end" : "start"}
        side={phoneTitle && !phoneTitle.agent ? "bottom" : "top"}
        sideOffset={6}
        className={framed ? "lens-composer-model-menu lens-composer-pop" : "lens-composer-model-menu"}
        {...back}
        data-with-options={modelOptions ? "true" : undefined}
      >
        {/* A locked list with nothing listed has nothing to search. */}
        {modelListReadOnly && !loading && !hasModels ? null : (
        <div
          className="lens-composer-model-search"
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              // Hand the keyboard to the list (or enabled options when empty).
              event.preventDefault();
              event.stopPropagation();
              (enabledRows()[0] ?? enabledOptionControls()[0])?.focus();
            } else if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (!event.repeat) enabledRows()[0]?.click();
            } else if (event.key === "Escape" && query) {
              // The first Escape clears the search; the next closes the menu.
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            } else if (event.key !== "Escape") event.stopPropagation();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <Search className="lens-composer-model-search-icon" aria-hidden />
          <Input
            autoFocus={!phoneTitle && !focusPermissionsOnOpen}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            aria-label="Search models"
            spellCheck={false}
            className="lens-composer-model-search-input"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear model search"
              title="Clear (Esc)"
              onClick={() => setQuery("")}
              className="lens-composer-model-search-clear"
            >
              esc
            </button>
          ) : null}
        </div>
        )}
        {modelListReadOnly ? (
          <div className="lens-composer-model-options-reason" role="note" data-testid="composer-model-readonly">
            {presentation?.readOnlyReason ?? "Model selection is read-only here."}
          </div>
        ) : null}
        {feedback.message && <PickerError message={feedback.message} />}
        {catalogWarning ? (
          <div className="lens-composer-model-note" data-tone="warning" role="note" data-testid="composer-model-note">
            <TriangleAlert className="lens-composer-model-note-icon" aria-hidden />
            <span>{catalogWarning}</span>
          </div>
        ) : null}
        {loading && (
          <div className="lens-composer-model-empty" role="status">Loading models…</div>
        )}
        {!loading && catalogError && (
          <div className="lens-composer-model-empty" role="status">Could not load model choices</div>
        )}
        {!loading && !catalogError && !hasModels && !modelListReadOnly && (
          <div className="lens-composer-model-empty" role="status">No models available</div>
        )}
        {!loading && hasModels && !hasMatchingModels && (
          <div className="lens-composer-model-empty" role="status">No models match “{query.trim()}”.</div>
        )}
        {!loading && hasMatchingModels && (
          <>
            <div
              ref={listRef}
              className="lens-composer-model-list u-scroll-y"
              data-query={normalizedQuery ? "true" : undefined}
            >
              {filteredGroups.map((group, groupIndex) => {
                if (group.models.length === 0) return null;
                // A chat's own catalog is short: each row carries its maker's
                // mark and a hairline gap separates makers. The workspace-wide
                // catalog keeps provider headings to find a provider in ~150.
                const headed = !chatScopedCatalog;
                return (
                  <div key={group.provider} role="group" aria-label={group.provider}>
                    {headed && groupIndex > 0 && <DropdownMenuSeparator />}
                    {headed ? (
                      <DropdownMenuLabel className="lens-composer-model-group-label">
                        <ProviderLogo providerKey={group.provider} size={13} />
                        <span>{group.provider}</span>
                        {!group.available && (
                          <span className="lens-composer-model-group-note">(no key)</span>
                        )}
                      </DropdownMenuLabel>
                    ) : null}
                    {group.models.map((model) => {
                      const mark = modelMarkKey(group.provider, model.id, modelBrand);
                      const gap = !headed && !normalizedQuery && previousMark !== null && previousMark !== mark;
                      previousMark = mark;
                      const { name, beside } = modelRowText(model);
                      return (
                        <div key={model.id}>
                          {gap ? <div className="lens-composer-model-gap" aria-hidden /> : null}
                          <DropdownMenuCheckboxItem
                            checked={model.id === checkedModelId}
                            disabled={
                              modelListReadOnly || groupsStale || !group.available || (inFlight && !chatScopedCatalog)
                            }
                            title={!group.available ? "No key for this provider" : undefined}
                            onPointerDown={() => gestureGuard.beginModelPress(model.id, model.catalogOffer)}
                            onPointerUp={() => gestureGuard.rejectUnownedModelPointerUp(model.id, model.catalogOffer)}
                            onKeyDown={(event) => {
                              if (event.key !== "Enter" && event.key !== " ") return;
                              if (event.repeat) {
                                event.preventDefault();
                                event.stopPropagation();
                                return;
                              }
                              gestureGuard.beginModelPress(model.id, model.catalogOffer);
                            }}
                            onSelect={(event) => {
                              if (!gestureGuard.canActivateModel(model.id, model.catalogOffer)) {
                                event.preventDefault();
                              }
                            }}
                            onCheckedChange={() => pickModel(group, model)}
                            className="lens-composer-model-row"
                          >
                            {hasProviderMark(mark) ? (
                              <ProviderLogo providerKey={mark} size={14} className="lens-composer-model-mark" />
                            ) : (
                              <span className="lens-composer-model-mark lens-composer-model-mark-fallback" aria-hidden>◆</span>
                            )}
                            <span className="lens-composer-model-name">
                              <Highlight text={name} query={normalizedQuery} />
                            </span>
                            {beside ? (
                              <span className="lens-composer-model-id" title={beside}>
                                <Highlight text={beside} query={normalizedQuery} />
                              </span>
                            ) : null}
                            {headed && (model.attachment || model.reasoning || model.tool_call) ? (
                              <span className="lens-composer-model-caps" aria-hidden>
                                {model.attachment && <Paperclip size={11} />}
                                {model.reasoning && <Brain size={11} />}
                                {model.tool_call && <Wrench size={11} />}
                              </span>
                            ) : null}
                          </DropdownMenuCheckboxItem>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
            {totalMatches > shownMatches && (
              <div className="lens-composer-model-empty" role="status">
                Showing first {shownMatches} of {totalMatches} models. Type to narrow.
              </div>
            )}
          </>
        )}
        {framed ? (
          <ModelMenuContext.Provider value={{ panelRef: optionsRef, confirmedPriorModeId, gestureGuard, options: modelOptions, ownCatalog: chatScopedCatalog }}>
            <ComposerPlace place="model-menu" />
          </ModelMenuContext.Provider>
        ) : modelOptions ? (
          <ModelOptionsPanel
            effortInSheet={!!phoneTitle?.agent && !!reasoningControl}
            panelRef={optionsRef}
            options={modelOptions}
            confirmedPriorModeId={confirmedPriorModeId}
            gestureGuard={gestureGuard}
          />
        ) : null}
        {phoneTitle && !listModelGroups && <ReasoningEffortSelect submenu />}
        {phoneTitle?.onBrief && !phoneTitle.agent && <DropdownMenuItem onSelect={phoneTitle.onBrief}>Agent brief</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ModelMenuContext = createContext<{
  panelRef: RefObject<HTMLDivElement>;
  options?: ChatModelOptions;
  confirmedPriorModeId?: string;
  gestureGuard: HeldOptionGestureGuard;
  /** The chat brings its own list of models, with their options. */
  ownCatalog: boolean;
} | null>(null);

/** How the model works and what it may do, in the framed composer's model menu. */
export function ModelMenuOptions() {
  const menu = useContext(ModelMenuContext);
  if (!menu) return null;
  const { options, ownCatalog, ...rest } = menu;
  if (options) return <ModelOptionsPanel framed options={options} {...rest} />;
  return ownCatalog ? null : <ReasoningEffortSelect submenu />;
}

function effortInWords(
  presentation: { effortLabel?: string | null } | undefined,
  control: ChatModelOptionControl | undefined,
) {
  return presentation?.effortLabel !== undefined ? presentation.effortLabel
    : control?.current ? control.choices.find((choice) => choice.id === control.current)?.label : undefined;
}

/** The model and how hard it thinks, in one line. */
export function useModelInWords(): string | undefined {
  const contract = useChatContract();
  const profile = contract.addOns.profile;
  if (!profile.available) return undefined;
  const provider = profile.desiredModel?.provider ?? activeProviderFromContract(contract);
  const effort = effortInWords(profile.presentation, profile.modelOptions?.controls.find((control) => control.role === "reasoning"));
  return [profile.presentation?.label ?? (provider ? formatModelLabel(provider) : null), effort].filter(Boolean).join(", ");
}

/** What the agent may do by itself. Null where the chat cannot say it, and while it only plans. */
function usePermission() {
  const profile = useChatContract().addOns.profile;
  const control = profile.available ? profile.modelOptions?.controls.find(isModeControl) : undefined;
  const current = control?.choices.find((choice) => choice.id === control.current);
  return control && current && current !== planChoiceOf(control) ? permissionCopy(current) : null;
}

export const usePermissionInWords = () => usePermission()?.label ?? null;

/** The permission mode in words when it is not the usual one, and not plan mode, which has its own line. */
export function useUnusualPermission(): string | null {
  const permission = usePermission();
  return permission && !permission.tag ? permission.label : null;
}

/** The search match in bold; the rest stays as it was. */
function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const at = text.toLowerCase().indexOf(query);
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

// ---------------------------------------------------------------------------
// Options under the model list: effort as a discrete slider, the
// agent's mode split into Permissions (a menu chip) and a Plan mode switch,
// then any other option as a menu chip.

function isModeControl(control: ChatModelOptionControl): boolean {
  return control.role !== "reasoning" && (control.id === "mode" || /^mode$/i.test(control.label));
}

function planChoiceOf(control: ChatModelOptionControl): ChatModelOptionControl["choices"][number] | undefined {
  if (!isModeControl(control)) return undefined;
  return control.choices.find((choice) => choice.id.toLowerCase() === "plan" || /^plan( mode)?$/i.test(choice.label));
}

/** Where leaving plan mode goes: only a still-valid, confirmed prior
 * non-plan mode. Never guesses by list order or label/ID convention. */
function exitPlanChoiceOf(
  control: ChatModelOptionControl,
  confirmedPriorChoiceId: string | undefined,
) {
  if (!confirmedPriorChoiceId) return undefined;
  const plan = planChoiceOf(control);
  return control.choices.find(
    (choice) =>
      choice !== plan &&
      choice.id === confirmedPriorChoiceId &&
      !choice.disabledReason,
  );
}

function eligibleNonPlanChoicesOf(control: ChatModelOptionControl) {
  const plan = planChoiceOf(control);
  return control.choices.filter((choice) => choice !== plan && !choice.disabledReason);
}

/** The plan-mode state of the current options, for the composer's plan bar. */
function planModeOf(
  options: ChatModelOptions | undefined,
  confirmedPriorChoiceId: string | undefined,
) {
  const control = options?.controls.find((value) => planChoiceOf(value) !== undefined);
  if (!control) return null;
  const plan = planChoiceOf(control)!;
  return {
    control,
    plan,
    active: control.current === plan.id,
    exit: exitPlanChoiceOf(control, confirmedPriorChoiceId),
    hasAlternative: eligibleNonPlanChoicesOf(control).length > 0,
  };
}

function optionLabel(control: ChatModelOptionControl): string {
  if (isModeControl(control)) return "Permissions";
  if (control.role === "reasoning") return "Effort";
  return control.label.replace(/\s+level$/i, "");
}

/** "Default" reads as nothing in particular; say what it does. */
function permissionCopy(choice: { id: string; label: string }): { label: string; tag?: string } {
  if (/^(default|manual)$/i.test(choice.label)) return { label: "Ask first", tag: "default" };
  return { label: choice.label };
}



type OptionOfferIdentity = string | ChatModelOptionControl["select"];

type HeldPickerGesture =
  | { kind: "option"; offer: OptionOfferIdentity; controlId: string; choiceId: string; released: boolean }
  | { kind: "model"; modelId: string; offer: string | undefined; released: boolean };

type HeldOptionGestureGuard = {
  beginOptionPress(control: ChatModelOptionControl, choiceId: string): void;
  rejectUnownedOptionPointerUp(control: ChatModelOptionControl, choiceId: string): void;
  canActivateOption(control: ChatModelOptionControl, choiceId: string): boolean;
  consumeOptionActivation(control: ChatModelOptionControl, choiceId: string): boolean;
  beginModelPress(modelId: string, offer: string | undefined): void;
  rejectUnownedModelPointerUp(modelId: string, offer: string | undefined): void;
  canActivateModel(modelId: string, offer: string | undefined): boolean;
  consumeModelActivation(modelId: string, offer: string | undefined): boolean;
};

function optionOfferIdentity(control: ChatModelOptionControl): OptionOfferIdentity {
  return control.offerKey ?? control.select;
}

/** Captures gesture ownership at press time so a held press or Radix
 * synthesized pointer-up on a replacement offer never activates it. */
function useHeldOptionGestureGuard(): HeldOptionGestureGuard {
  const heldRef = useRef<HeldPickerGesture | null>(null);
  const rejectedRef = useRef(false);
  const clearTimerRef = useRef<number | null>(null);

  const scheduleClear = useCallback(() => {
    if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
    clearTimerRef.current = window.setTimeout(() => {
      clearTimerRef.current = null;
      if (heldRef.current?.released) heldRef.current = null;
      rejectedRef.current = false;
    }, 0);
  }, []);

  useEffect(() => {
    const release = () => {
      if (!heldRef.current && !rejectedRef.current) return;
      if (heldRef.current) heldRef.current.released = true;
      scheduleClear();
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("mouseup", release, true);
    window.addEventListener("keyup", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("mouseup", release, true);
      window.removeEventListener("keyup", release, true);
      window.removeEventListener("blur", release);
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, [scheduleClear]);

  return useMemo<HeldOptionGestureGuard>(
    () => ({
      beginOptionPress(control, choiceId) {
        if (clearTimerRef.current !== null) {
          window.clearTimeout(clearTimerRef.current);
          clearTimerRef.current = null;
        }
        rejectedRef.current = false;
        heldRef.current = {
          kind: "option",
          offer: optionOfferIdentity(control),
          controlId: control.id,
          choiceId,
          released: false,
        };
      },
      rejectUnownedOptionPointerUp(control, choiceId) {
        const held = heldRef.current;
        if (
          !held ||
          held.kind !== "option" ||
          held.offer !== optionOfferIdentity(control) ||
          held.controlId !== control.id ||
          held.choiceId !== choiceId
        ) {
          rejectedRef.current = true;
          heldRef.current = null;
          scheduleClear();
        }
      },
      canActivateOption(control, choiceId) {
        if (rejectedRef.current) return false;
        const held = heldRef.current;
        return (
          held === null ||
          (held.kind === "option" &&
            held.offer === optionOfferIdentity(control) &&
            held.controlId === control.id &&
            held.choiceId === choiceId)
        );
      },
      consumeOptionActivation(control, choiceId) {
        if (rejectedRef.current) {
          heldRef.current = null;
          return false;
        }
        const held = heldRef.current;
        heldRef.current = null;
        if (held !== null) {
          return (
            held.kind === "option" &&
            held.offer === optionOfferIdentity(control) &&
            held.controlId === control.id &&
            held.choiceId === choiceId
          );
        }
        return true;
      },
      beginModelPress(modelId, offer) {
        if (clearTimerRef.current !== null) {
          window.clearTimeout(clearTimerRef.current);
          clearTimerRef.current = null;
        }
        rejectedRef.current = false;
        heldRef.current = { kind: "model", modelId, offer, released: false };
      },
      rejectUnownedModelPointerUp(modelId, offer) {
        const held = heldRef.current;
        if (
          !held ||
          held.kind !== "model" ||
          held.modelId !== modelId ||
          held.offer !== offer
        ) {
          rejectedRef.current = true;
          heldRef.current = null;
          scheduleClear();
        }
      },
      canActivateModel(modelId, offer) {
        if (rejectedRef.current) return false;
        const held = heldRef.current;
        return (
          held === null ||
          (held.kind === "model" &&
            held.modelId === modelId &&
            held.offer === offer)
        );
      },
      consumeModelActivation(modelId, offer) {
        if (rejectedRef.current) {
          heldRef.current = null;
          return false;
        }
        const held = heldRef.current;
        heldRef.current = null;
        if (held !== null) {
          return (
            held.kind === "model" &&
            held.modelId === modelId &&
            held.offer === offer
          );
        }
        return true;
      },
    }),
    [scheduleClear],
  );
}

function optionPressHandlers(
  gestureGuard: HeldOptionGestureGuard,
  control: ChatModelOptionControl,
  choiceId: string | undefined,
) {
  return {
    onPointerDown: () => {
      if (choiceId) gestureGuard.beginOptionPress(control, choiceId);
    },
    onPointerUp: () => {
      if (choiceId) gestureGuard.rejectUnownedOptionPointerUp(control, choiceId);
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (choiceId) gestureGuard.beginOptionPress(control, choiceId);
    },
  };
}

function ModelOptionsPanel({
  framed,
  effortInSheet,
  panelRef,
  options,
  confirmedPriorModeId,
  gestureGuard,
}: {
  framed?: boolean;
  effortInSheet?: boolean;
  panelRef?: RefObject<HTMLDivElement>;
  options: ChatModelOptions;
  confirmedPriorModeId?: string;
  gestureGuard: HeldOptionGestureGuard;
}) {
  const reasoning = options.controls.find((control) => control.role === "reasoning");
  const others = options.controls.filter((control) => control !== reasoning);
  const planControl = planModeOf(options, confirmedPriorModeId)?.control;
  const unavailableReason = options.reasoningUnavailableReason ?? "Effort levels are not reported by this harness.";
  return (
    <div ref={panelRef} className="lens-composer-model-options" data-testid="composer-model-options">
      {framed ? <DropdownMenuLabel>How it works</DropdownMenuLabel> : null}
      {!effortInSheet && <div className="lens-composer-model-opt">
        <span className="lens-composer-model-opt-label">{framed ? "Thinking" : reasoning ? optionLabel(reasoning) : "Effort"}</span>
        {reasoning ? (
          <ModelOptionLevels control={reasoning} />
        ) : (
          // Honest unavailable notice instead of fake unclickable placeholder levels.
          <div
            className="lens-composer-model-effort-unavailable"
            role="note"
            aria-label={unavailableReason}
            title={unavailableReason}
            data-testid="composer-model-effort-off"
          >
            {unavailableReason}
          </div>
        )}
      </div>}
      {reasoning?.disabledReason ? (
        <div className="lens-composer-model-options-reason" role="note">{reasoning.disabledReason}</div>
      ) : null}
      {others.map((control) => (
        <ModelOptionRows
          key={control.id}
          framed={framed}
          control={control}
          confirmedPriorModeId={confirmedPriorModeId}
          gestureGuard={gestureGuard}
          isPlanOwner={control === planControl}
        />
      ))}
    </div>
  );
}

function pickModelOption(control: ChatModelOptionControl, choiceId: string, setError?: (message: string) => void) {
  if (choiceId === control.current || control.disabledReason) return;
  const choice = control.choices.find((value) => value.id === choiceId);
  if (!choice || choice.disabledReason) return;
  fireUserAction(() => control.select(choiceId), {
    area: "composer",
    action: control.role === "reasoning" ? "reasoning.change" : "model.option.change",
    details: { option: control.id, value: choiceId },
    ...(setError ? {
      setError, toast: false, message: (error: unknown) => pickFailure(error, "Effort"),
    } : { message: `Could not change ${optionLabel(control).toLowerCase()} to ${choice.label}.` }),
  });
}

function ModelOptionLevels({ control }: { control: ChatModelOptionControl }) {
  const feedback = useContext(PickerFeedback);
  return <EffortSlider choices={control.choices} current={control.current}
    disabled={!!control.disabledReason} offer={optionOfferIdentity(control)}
    onPick={choice => pickModelOption(control, choice, feedback.begin())} />;
}

function ModelOptionRows({
  control,
  confirmedPriorModeId,
  gestureGuard,
  isPlanOwner,
  framed,
}: {
  framed?: boolean;
  control: ChatModelOptionControl;
  confirmedPriorModeId?: string;
  gestureGuard: HeldOptionGestureGuard;
  isPlanOwner?: boolean;
}) {
  const plan = planChoiceOf(control);
  const planActive = plan !== undefined && control.current === plan.id;
  const exit = exitPlanChoiceOf(control, confirmedPriorModeId);
  const menuChoices = plan ? control.choices.filter((choice) => choice !== plan) : control.choices;
  const hasMenuChoices = plan
    ? eligibleNonPlanChoicesOf(control).length > 0
    : menuChoices.some((choice) => !choice.disabledReason);
  const menuUnavailableReason = !hasMenuChoices
    ? (plan ? "No other permission modes are available." : "No choices are available.")
    : undefined;
  const triggerDisabledReason = control.disabledReason ?? menuUnavailableReason;
  // In plan mode the permissions chip names where leaving plan mode returns.
  const shownChoice = planActive ? exit : control.choices.find((choice) => choice.id === control.current);
  const shown = shownChoice
    ? isModeControl(control) ? permissionCopy(shownChoice) : { label: shownChoice.label }
    : { label: planActive ? "Choose…" : "Not set" };
  const label = optionLabel(control);
  const planTargetId = plan ? (planActive ? exit?.id : plan.id) : undefined;
  // The framed menu lists what the agent may do right there; other options stay a small menu each.
  const inline = framed && isModeControl(control);
  const choices = (
    <DropdownMenuRadioGroup
      aria-label={label}
      value={planActive ? "" : control.current ?? ""}
      onValueChange={(next) => {
        if (!gestureGuard.consumeOptionActivation(control, next)) return;
        pickModelOption(control, next);
      }}
    >
      {menuChoices.map((choice) => {
        const copy = isModeControl(control) ? permissionCopy(choice) : { label: choice.label };
        return (
          <DropdownMenuRadioItem
            key={choice.id}
            value={choice.id}
            disabled={Boolean(choice.disabledReason || (inline && control.disabledReason))}
            title={choice.disabledReason}
            onSelect={(event) => {
              if (inline || !gestureGuard.canActivateOption(control, choice.id)) {
                event.preventDefault();
              }
            }}
            {...optionPressHandlers(gestureGuard, control, choice.id)}
            data-plan-exit-target={inline && isPlanOwner ? "true" : undefined}
            className="lens-composer-model-option-item"
          >
            <span className="lens-composer-model-option-copy">
              <span>{copy.label}</span>
              {choice.description ? <small>{choice.description}</small> : null}
            </span>
          </DropdownMenuRadioItem>
        );
      })}
    </DropdownMenuRadioGroup>
  );
  return (
    <>
      {inline ? <>
        <DropdownMenuLabel>What it may do</DropdownMenuLabel>
        {choices}
      </> : <div className="lens-composer-model-opt">
        <span className="lens-composer-model-opt-label">{label}</span>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger
            disabled={Boolean(triggerDisabledReason)}
            title={triggerDisabledReason}
            aria-label={`${label}: ${shown.label}`}
            data-plan-exit-target={isPlanOwner ? "true" : undefined}
            onKeyDown={(event) => {
              if (event.repeat && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            className="lens-composer-model-opt-chip"
          >
            <span className="u-truncate">{shown.label}</span>
            {shown.tag ? <small>{shown.tag}</small> : null}
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent className="lens-composer-model-option-menu" sideOffset={6}>
              {choices}
            </DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>
      </div>}
      {plan ? (
        <div className={inline ? "lens-composer-model-plan-row" : "lens-composer-model-opt"}>
          {inline ? null : <span className="lens-composer-model-opt-label">Plan mode</span>}
          <DropdownMenuCheckboxItem
            checked={planActive}
            disabled={Boolean(control.disabledReason || plan.disabledReason || (planActive && !exit))}
            aria-label="Plan mode"
            title={
              control.disabledReason ??
              plan.disabledReason ??
              (planActive && !exit
                ? "Choose a permission mode above to exit Plan mode"
                : plan.description)
            }
            // Stays open: the switch moving confirms the change.
            onSelect={(event) => event.preventDefault()}
            {...optionPressHandlers(gestureGuard, control, planTargetId)}
            onCheckedChange={(next) => {
              const target = next ? plan.id : exit?.id;
              if (!target || !gestureGuard.consumeOptionActivation(control, target)) return;
              pickModelOption(control, target);
            }}
            className="lens-composer-model-plan"
          >
            <span className="lens-composer-model-switch" data-on={planActive ? "true" : undefined} aria-hidden />
            <span className="u-truncate">{inline ? "Plan mode" : "Plans only, changes nothing"}</span>
          </DropdownMenuCheckboxItem>
        </div>
      ) : null}
      {triggerDisabledReason ? (
        <div className="lens-composer-model-options-reason" role="note">{triggerDisabledReason}</div>
      ) : null}
    </>
  );
}

/** Plan mode is a state of the composer, not a word on the chip: a bar on
 * top of the composer while it is on, with a way out. */
function PlanModeBar({
  confirmedPriorModeId,
  gestureGuard,
  onRequireExplicitModeChoice,
}: {
  confirmedPriorModeId?: string;
  gestureGuard: HeldOptionGestureGuard;
  onRequireExplicitModeChoice: () => void;
}) {
  const { addOns } = useChatContract();
  const framed = useComposerFrame() !== null;
  const state = planModeOf(
    addOns.profile.available ? addOns.profile.modelOptions : undefined,
    confirmedPriorModeId,
  );
  if (!state?.active) return null;
  const { control, exit, hasAlternative } = state;
  const exitDisabledReason =
    control.disabledReason ??
    (!hasAlternative ? "No other permission modes are available." : undefined);
  const exitTarget = exit?.id ?? "__choose__";
  return (
    <AuxNoticeStrip
      tone="neutral"
      className="lens-composer-plan-bar"
      role="status"
      data-testid="composer-plan-bar"
      icon={<ListChecks className="lens-composer-plan-bar-icon" aria-hidden />}
      label="Plan mode"
      detail={exitDisabledReason ?? "Plans only, changes nothing"}
      action={
        <button
          type="button"
          className="lens-composer-plan-bar-exit"
          disabled={Boolean(exitDisabledReason)}
          title={
            exitDisabledReason ??
            (exit
              ? `Leave plan mode for ${permissionCopy(exit).label}`
              : "Choose a permission mode to exit Plan mode")
          }
          {...optionPressHandlers(gestureGuard, control, exitTarget)}
          onClick={() => {
            if (exitDisabledReason) return;
            if (!gestureGuard.consumeOptionActivation(control, exitTarget)) return;
            if (exit) pickModelOption(control, exit.id);
            else onRequireExplicitModeChoice();
          }}
        >
          {framed ? "Leave" : "Exit"}
        </button>
      }
    />
  );
}

function formatModelLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}

// Real subscription utilization. Polls every 60s + on each turn
// (snapshot.episode change). Click opens a popover with the per-bucket
// breakdown. Last good result is cached per provider so transient backend
// unavailability doesn't make the button blink out.
export function UsageRing() {
  const { addOns } = useChatContract();
  return addOns.telemetry ? <TelemetryUsageRing /> : <SubscriptionUsageRing />;
}

/** How full the context is, around the send key of a small chat. The plus menu says it in words. */
function RoomAroundSend() {
  const left = useChatContract().addOns.telemetry?.context?.remainingPercent;
  if (left === undefined) return null;
  return (
    <svg className="lens-composer-room" viewBox="0 0 44 44" data-level={left <= 10 ? "danger" : left < 25 ? "warn" : undefined} aria-hidden="true">
      <circle cx="22" cy="22" r="20.5" />
      <circle cx="22" cy="22" r="20.5" pathLength={100} strokeDasharray={`${Math.max(0, Math.min(100, 100 - left))} 100`} transform="rotate(-90 22 22)" />
    </svg>
  );
}

/** In the framed composer the limits open from the plus menu, or from the words shown when little room is left. */
function FramedLimitsTrigger({ percent, of = "Context" }: { percent?: number; of?: "Context" | "Limit" }) {
  const low = percent !== undefined && percent < 25;
  const limits = useComposerControls()!.limits;
  return (
    <PopoverAnchor asChild>
      {low ? (
        <button type="button" className="lens-composer-word" data-odd="true" data-level={percent <= 10 ? "danger" : "warn"} title={`${of} left`}
          aria-haspopup="dialog" aria-expanded={limits.open} onClick={() => limits.setOpen(!limits.open)}>
          {percent}% {of === "Limit" ? "of the limit left" : "left"}
        </button>
      ) : <span className="lens-composer-limits-anchor" />}
    </PopoverAnchor>
  );
}

function UsageRingGlyph({ percent }: { percent?: number }) {
  const r = 6;
  const c = 2 * Math.PI * r;
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        opacity="0.25"
      />
      {percent !== undefined && (
        <circle
          cx="8"
          cy="8"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c - (Math.max(0, Math.min(percent, 100)) / 100) * c}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  );
}

function formatAccountUsageValue(window: UsageWindow): string {
  if (window.percent_left != null) return `${Math.round(window.percent_left)}%`;
  if (window.remaining_amount != null) return `${window.remaining_amount.toLocaleString()} left`;
  return "Unavailable";
}

function safeUnixSecondsIso(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds)) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function formatObservedAge(observedAtSeconds: number | null | undefined, nowMs: number): string | null {
  if (observedAtSeconds == null || !Number.isFinite(observedAtSeconds) || observedAtSeconds <= 0) {
    return null;
  }
  if (observedAtSeconds * 1000 > nowMs) {
    return null;
  }
  const deltaSec = Math.max(0, Math.floor((nowMs - observedAtSeconds * 1000) / 1000));
  if (deltaSec < 60) return "just now";
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function quotaAge(observedAtMs: number | undefined, nowMs: number) {
  return observedAtMs != null && nowMs - observedAtMs > 15 * 60_000
    ? formatObservedAge(observedAtMs / 1000, nowMs)
    : null;
}

function formatFallbackAccountFreshness(
  account: UsageAccount,
  quotaReadFailed: boolean,
  nowMs: number,
): string {
  const stale = account.stale || quotaReadFailed;
  const validObservedAt =
    account.observed_at != null && Number.isFinite(account.observed_at) && account.observed_at > 0
      ? account.observed_at
      : null;
  const observedIso = safeUnixSecondsIso(validObservedAt);
  const age = formatObservedAge(validObservedAt, nowMs);
  if (stale) {
    if (age && observedIso) {
      return age === "just now"
        ? `Last known · updated just now (${observedIso})`
        : `Last known · updated ${age} (${observedIso})`;
    }
    if (observedIso) {
      return `Last known · observed ${observedIso}`;
    }
    return "Last known";
  }
  if (age && observedIso) {
    return age === "just now"
      ? `Updated just now (${observedIso})`
      : `Updated ${age} (${observedIso})`;
  }
  if (observedIso) {
    return `Observed ${observedIso}`;
  }
  return "Signed in";
}

function UsageEvidenceTooltip({
  detail,
  descriptionPrefix,
  children,
}: {
  detail?: string;
  descriptionPrefix?: string;
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}) {
  const descriptionId = useId();
  if (!detail) return children;
  const trigger = cloneElement(children, {
    tabIndex: 0,
    title: detail,
    "aria-describedby": descriptionId,
  });
  return (
    <>
      <Tooltip className="lens-composer-usage-tooltip" label={detail}>
        {trigger}
      </Tooltip>
      <span id={descriptionId} className="lens-composer-sr-only">
        {descriptionPrefix ? `${descriptionPrefix}: ${detail}` : detail}
      </span>
    </>
  );
}

function matchingVendorAccounts(
  accounts: readonly UsageAccount[],
  usageVendor: string | undefined,
): UsageAccount[] {
  if (!usageVendor) return [];
  return accounts
    .filter(
      (account) =>
        account.enabled &&
        account.auth_state === "ok" &&
        account.provider === usageVendor &&
        account.windows.length > 0,
    )
    .sort((left, right) => left.slot - right.slot);
}

function UsageAccountLabel({ subscribe }: {
  subscribe: NonNullable<ChatTelemetryAddOnCapability["subscribeAccountLabel"]>;
}) {
  const [value, setValue] = useState<{ source: typeof subscribe; account: ChatUsageAccount }>();
  useEffect(() => subscribe((account) => setValue({ source: subscribe, account })), [subscribe]);
  if (!value || value.source !== subscribe) return null;
  const { label, unreported, note, warning } = value.account;
  return (
    <div className="lens-composer-usage-login" data-testid="composer-usage-login">
      <div className={unreported ? "lens-composer-muted" : undefined}>{label}</div>
      {note && <div className="lens-composer-usage-note">{note}</div>}
      {warning && <div className="lens-composer-usage-warning" role="status">{warning}</div>}
    </div>
  );
}

function TelemetryUsageRing() {
  const contract = useChatContract();
  const telemetry = contract.addOns.telemetry!;
  const compactAction = contract.core.composer.compactAction;
  const inspectBrief = contract.core.composer.inspectBrief;
  const usageStore = useUsage();
  const limits = useComposerControls()?.limits;
  const back = useBackToText();
  const [ownOpen, setOwnOpen] = useState(false);
  const open = limits?.open ?? ownOpen;
  const setOpen = limits?.setOpen ?? setOwnOpen;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { context, usage, usageVendor } = telemetry;
  const usageExhausted = usage.exhausted === true;
  const percent = context.remainingPercent;
  const ringPercent = usageExhausted ? 0 : percent;
  const title = usageExhausted
    ? usage.resetHint
      ? `Usage limit exhausted · resets ${usage.resetHint}`
      : "Usage limit exhausted"
    : `Context remaining${percent === undefined ? "" : ` · ${percent}%`} · ${context.state}`;
  const level = usageExhausted
    ? "danger"
    : percent === undefined
      ? undefined
      : percent <= 10
        ? "danger"
        : percent <= 30
          ? "warn"
          : "ok";
  const hasCanonicalWindows = usage.windows.length > 0;
  const vendorAccounts =
    hasCanonicalWindows || usageExhausted
      ? []
      : matchingVendorAccounts(usageStore.accounts, usageVendor);
  const fallbackActive = vendorAccounts.length > 0;
  const age = quotaAge(usage.observedAtMs, nowMs);
  const trackAge = hasCanonicalWindows
    ? usage.observedAtMs != null
    : vendorAccounts.some((account) => account.observed_at != null);
  const quotaReadFailed = Boolean(usageStore.readFailed);
  const allFallbackStale =
    fallbackActive && vendorAccounts.every((account) => account.stale || quotaReadFailed);
  let nextResetMs: number | null = null;
  for (const window of usage.windows) {
    if (!window.resetsAt) continue;
    const resetMs = Date.parse(window.resetsAt);
    if (resetMs > nowMs && (nextResetMs === null || resetMs < nextResetMs)) {
      nextResetMs = resetMs;
    }
  }
  if (fallbackActive) {
    for (const account of vendorAccounts) {
      for (const window of account.windows) {
        if (window.resets_at == null || !Number.isFinite(window.resets_at)) continue;
        const resetMs = window.resets_at * 1000;
        if (resetMs > nowMs && (nextResetMs === null || resetMs < nextResetMs)) {
          nextResetMs = resetMs;
        }
      }
    }
  }
  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setNowMs(Date.now());
    }
    setOpen(nextOpen);
  };
  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    if (!trackAge) return;
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [open, trackAge]);
  useEffect(() => {
    if (!open || nextResetMs === null) return;
    const delay = Math.min(Math.max(1, nextResetMs - Date.now()), 2_147_483_647);
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [open, nextResetMs, nowMs]);

  const usageScopeLabel = hasCanonicalWindows
    ? usage.scopeLabel
    : fallbackActive
      ? "Account-wide"
      : usage.scopeLabel;
  const usageStateLabel = usageExhausted
    ? usage.resetHint
      ? `Exhausted · resets ${usage.resetHint}`
      : "Exhausted"
    : hasCanonicalWindows
      ? usage.state === "Live"
        ? "Remaining"
        : usage.state
      : fallbackActive
        ? allFallbackStale
          ? "Last known"
          : "Remaining"
        : usage.state === "Live"
          ? "Remaining"
          : usage.state;
  const usagePlanTitle =
    usage.scope ??
    (fallbackActive
      ? "Account-wide fallback from Lens signed-in accounts (not per-agent attribution)"
      : undefined);
  const usageFreshnessTitle = hasCanonicalWindows
    ? [usage.state, usage.note].filter(Boolean).join(" · ")
    : fallbackActive
      ? vendorAccounts.length === 1
        ? formatFallbackAccountFreshness(vendorAccounts[0]!, quotaReadFailed, nowMs)
        : vendorAccounts
            .map(
              (account) =>
                `${account.label?.trim() || `Account ${account.slot}`}: ${formatFallbackAccountFreshness(account, quotaReadFailed, nowMs)}`,
            )
            .join(" · ")
      : [usage.state, usage.note].filter(Boolean).join(" · ");
  const contextFreshnessTitle = [context.state, context.summary, context.note]
    .filter(Boolean)
    .join(" · ");

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {limits ? (
        <FramedLimitsTrigger
          percent={ringPercent}
          of={usageExhausted ? "Limit" : "Context"}
        />
      ) : (
        <PopoverTrigger asChild>
          <IconButton
            type="button"
            title={title}
            variant="ghost"
            size="icon-sm"
            className="lens-composer-usage-ring"
            data-level={level}
          >
            <UsageRingGlyph percent={ringPercent} />
          </IconButton>
        </PopoverTrigger>
      )}
      <PopoverContent
        align="end"
        aria-label="Usage limits and context"
        className={limits ? "lens-composer-usage-popover lens-composer-telemetry lens-composer-pop" : "lens-composer-usage-popover lens-composer-telemetry"}
        side={limits ? "top" : undefined}
        {...back}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement) {
            event.currentTarget.focus();
          }
        }}
      >
        <TooltipProvider>
          <div className="lens-composer-usage-body u-stack u-gap-2">
            <div className="lens-composer-usage-head u-row">
              <UsageEvidenceTooltip detail={usagePlanTitle} descriptionPrefix="Scope">
                <span className="lens-composer-usage-plan">
                  Usage limits
                  {usageScopeLabel && (
                    <span className="lens-composer-usage-note"> · {usageScopeLabel}</span>
                  )}
                </span>
              </UsageEvidenceTooltip>
              <UsageEvidenceTooltip
                detail={usageFreshnessTitle || undefined}
                descriptionPrefix="Usage status"
              >
                <span className="lens-composer-muted">
                  {usageStateLabel}
                </span>
              </UsageEvidenceTooltip>
            </div>
            {hasCanonicalWindows && age && (
              <div className="lens-composer-usage-note">Updated {age}</div>
            )}
            {open && telemetry.subscribeAccountLabel && (
              <UsageAccountLabel subscribe={telemetry.subscribeAccountLabel} />
            )}
            {fallbackActive && (
              <div className="lens-composer-usage-note">
                Account-wide · not per agent
              </div>
            )}
            <div className="lens-composer-usage-buckets u-stack">
              {usage.windows.map((window) => {
                const winExhausted =
                  (window.remainingPercent !== undefined && window.remainingPercent <= 0) ||
                  (window.usedPercent !== undefined && window.usedPercent >= 100);
                const expired = window.resetsAt != null && Date.parse(window.resetsAt) <= nowMs;
                const valueLabel = expired
                  ? "Awaiting update"
                  : winExhausted
                    ? !window.resetsAt && usage.resetHint
                      ? `Exhausted · resets ${usage.resetHint}`
                      : "Exhausted"
                    : window.remainingPercent !== undefined
                      ? `${Math.round(window.remainingPercent)}%`
                      : window.usedPercent !== undefined
                        ? `${Math.round(window.usedPercent)}% used`
                        : window.summary;
                return (
                  <UsageBar
                    key={window.id}
                    label={window.label}
                    pct={expired ? null : window.remainingPercent ?? window.usedPercent ?? null}
                    remaining={window.remainingPercent !== undefined}
                    valueLabel={valueLabel}
                    hideUnknownTrack
                    compactReset
                    resetsAt={expired ? null : window.resetsAt ?? null}
                    title={expired ? undefined : window.summary}
                  />
                );
              })}
              {fallbackActive &&
                vendorAccounts.map((account) => {
                  const accountStale = account.stale || quotaReadFailed;
                  const accountAge = quotaAge((account.observed_at ?? 0) * 1000, nowMs);
                  const accountFreshnessTitle = formatFallbackAccountFreshness(
                    account,
                    quotaReadFailed,
                    nowMs,
                  );
                  return (
                    <UsageEvidenceTooltip
                      key={`${account.provider}:${account.slot}`}
                      detail={accountFreshnessTitle}
                      descriptionPrefix={account.label?.trim() || `Account ${account.slot}`}
                    >
                      <div className="lens-composer-usage-account u-stack">
                        {/* From Lens's own sign-ins, which cannot be matched to the
                            session's login, so they always carry their account's name. */}
                        <div className="lens-composer-usage-account-head">
                          <span>{account.label?.trim() || `Account ${account.slot}`}</span>
                          {accountStale && (
                            <span className="lens-composer-muted">Last known</span>
                          )}
                        </div>
                        {accountAge && (
                          <div className="lens-composer-usage-note">Updated {accountAge}</div>
                        )}
                        {account.windows.map((window) => {
                          const resetIso = safeUnixSecondsIso(window.resets_at);
                          const windowExpired =
                            window.resets_at != null &&
                            Number.isFinite(window.resets_at) &&
                            window.resets_at * 1000 <= nowMs;
                          return (
                            <UsageBar
                              key={`${account.slot}:${window.key}`}
                              label={window.label}
                              pct={windowExpired ? null : window.percent_left}
                              remaining
                              valueLabel={windowExpired ? "Awaiting" : formatAccountUsageValue(window)}
                              hideUnknownTrack
                              compactReset
                              resetsAt={windowExpired ? null : resetIso}
                            />
                          );
                        })}
                      </div>
                    </UsageEvidenceTooltip>
                  );
                })}
              {!hasCanonicalWindows && !fallbackActive && (
                <UsageEvidenceTooltip
                  detail={usageFreshnessTitle || undefined}
                  descriptionPrefix="Usage availability"
                >
                  <div className="lens-composer-usage-note">
                    {usage.state === "Not supported"
                      ? "Usage limits not supported by this harness"
                      : "No usage limits reported"}
                  </div>
                </UsageEvidenceTooltip>
              )}
            </div>
            <UsageBar
              label="Context"
              pct={percent ?? null}
              remaining
              valueLabel={
                percent === undefined ? context.state : `${context.state === "Estimated" ? "≈" : ""}${percent}%`
              }
              hideUnknownTrack
              resetsAt={null}
              title={contextFreshnessTitle}
            />
            {context.summary ? (
              <div className="lens-composer-usage-note" data-testid="composer-context-summary">
                {context.summary}
              </div>
            ) : null}
            {(compactAction || inspectBrief) ? (
              <div className="lens-composer-usage-actions" data-testid="composer-context-actions">
                {compactAction ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={Boolean(compactAction.disabledReason)}
                    title={compactAction.disabledReason ?? "Compact conversation context (keeps draft)"}
                    data-testid="composer-context-compact-btn"
                    onClick={() => {
                      if (compactAction.disabledReason) return;
                      setOpen(false);
                      void compactAction.run();
                    }}
                  >
                    <ChevronsDownUp className="lens-composer-icon-sm" aria-hidden="true" />
                    <span>{compactAction.label ?? "Compact"}</span>
                  </Button>
                ) : null}
                {inspectBrief ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="composer-context-open-brief-btn"
                    onClick={() => {
                      setOpen(false);
                      inspectBrief();
                    }}
                  >
                    <span>Open Brief</span>
                  </Button>
                ) : null}
              </div>
            ) : null}
            {compactAction?.disabledReason ? (
              <div
                className="lens-composer-usage-note"
                role="note"
                data-testid="composer-context-compact-reason"
              >
                {compactAction.disabledReason}
              </div>
            ) : null}
          </div>
        </TooltipProvider>
      </PopoverContent>
    </Popover>
  );
}

function SubscriptionUsageRing() {
  const contract = useChatContract();
  const providerPort = useProviderPort();
  const profile = contract.addOns.profile;
  const snapshot = contract.addOns.context.available
    ? contract.addOns.context.snapshot
    : null;
  const episode = snapshot?.episode ?? 0;
  const providerId =
    (profile.available ? profile.activeProfile?.bundle.provider : null) ?? "";
  const [usageState, setUsageState] = useState<UsageDisplayState | null>(null);
  const limits = useComposerControls()?.limits;
  const back = useBackToText();

  useEffect(() => {
    let cancelled = false;

    if (!providerId) {
      setUsageState(null);
      return () => {
        cancelled = true;
      };
    }

    if (!isSubscriptionUsageProvider(providerId)) {
      clearCachedUsage(providerId);
      setUsageState(null);
      return () => {
        cancelled = true;
      };
    }

    const cached = readCachedUsage(providerId);
    setUsageState(cached);

    const refresh = async () => {
      try {
        const u = await providerPort.getSubscriptionUsage(providerId);
        if (cancelled) return;
        if (isDisplayableUsage(u) && usageMatchesProvider(providerId, u)) {
          const next = writeCachedUsage(providerId, u);
          setUsageState(next);
          return;
        }
        clearCachedUsage(providerId);
        setUsageState((prev) =>
          prev ? { ...prev, cached: true, error: u.error } : null,
        );
      } catch (e) {
        if (!cancelled) {
          console.warn("[usage] fetch failed", e);
          setUsageState((prev) =>
            prev ? { ...prev, cached: true, error: String(e) } : null,
          );
        }
      }
    };
    refresh();
    return () => {
      cancelled = true;
    };
  }, [episode, providerId, providerPort]);

  if (!usageState) return limits ? (
    <Popover open={limits.open} onOpenChange={limits.setOpen}>
      <FramedLimitsTrigger />
      <PopoverContent align="end" side="top" className="lens-composer-usage-popover lens-composer-pop" {...back}>
        <div className="lens-composer-usage-note">No usage limits reported</div>
      </PopoverContent>
    </Popover>
  ) : null;

  const { usage } = usageState;
  const topPct = usage.buckets.reduce<number>((acc, b) => {
    const p = b.utilization_pct ?? 0;
    return p > acc ? p : acc;
  }, 0);
  const ringLevel = topPct >= 90 ? "danger" : topPct >= 70 ? "warn" : "ok";

  return (
    <Popover open={limits?.open} onOpenChange={limits?.setOpen}>
      {limits ? <FramedLimitsTrigger of="Limit" percent={Math.round(100 - topPct)} /> : <PopoverTrigger asChild>
        <IconButton
          type="button"
          title={`Subscription utilization · ${topPct.toFixed(0)}%${
            usageState.cached ? " · cached" : ""
          }`}
          variant="ghost"
          size="icon-sm"
          className="lens-composer-usage-ring"
          data-level={ringLevel}
        >
          <UsageRingGlyph percent={topPct} />
        </IconButton>
      </PopoverTrigger>}
      <PopoverContent align="end" side={limits ? "top" : undefined} className={limits ? "lens-composer-usage-popover lens-composer-pop" : "lens-composer-usage-popover"} {...back}>
        <div className="lens-composer-usage-body u-stack u-gap-2">
          <div className="lens-composer-usage-head u-row">
            <span className="lens-composer-usage-plan">
              {usage.plan ?? "Subscription"}
            </span>
            <span className="lens-composer-muted">{usage.provider}</span>
          </div>
          <div className="lens-composer-usage-buckets u-stack">
            {usage.buckets.map((b) => (
              <UsageBar
                key={b.label}
                label={b.label}
                pct={b.utilization_pct}
                resetsAt={b.resets_at}
              />
            ))}
          </div>
          {usage.fetched_at && (
            <div className="lens-composer-usage-note">
              fetched {new Date(usage.fetched_at).toLocaleTimeString()}
            </div>
          )}
          {usageState.cached && (
            <div className="lens-composer-usage-note">
              cached {new Date(usageState.cachedAt).toLocaleTimeString()}
            </div>
          )}
          {usageState.error && (
            <div className="lens-composer-usage-note">
              latest check failed: {usageState.error}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface UsageDisplayState {
  usage: ProviderUsageResult;
  cachedAt: string;
  cached: boolean;
  error?: string | null;
}

interface UsageCachePayload {
  providerId: string;
  cachedAt: string;
  usage: ProviderUsageResult;
}

const USAGE_CACHE_PREFIX = "lens.subscription_usage.";
const SUBSCRIPTION_USAGE_PROVIDERS = [
  "claude-code",
  "codex",
  "gemini-cli",
] as const;

function usageProviderRoot(providerId: string | null | undefined): string {
  return (providerId ?? "").split(":", 1)[0];
}

function isSubscriptionUsageProvider(providerId: string): boolean {
  const root = usageProviderRoot(providerId);
  return SUBSCRIPTION_USAGE_PROVIDERS.some((provider) => provider === root);
}

function isDisplayableUsage(usage: ProviderUsageResult): boolean {
  return usage.available && usage.buckets.length > 0;
}

function usageMatchesProvider(
  providerId: string,
  usage: ProviderUsageResult,
): boolean {
  return usage.provider === usageProviderRoot(providerId);
}

function usageCacheKey(providerId: string): string | null {
  return providerId
    ? `${USAGE_CACHE_PREFIX}${encodeURIComponent(providerId)}`
    : null;
}

function clearCachedUsage(providerId: string): void {
  const key = usageCacheKey(providerId);
  if (!key) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Cache cleanup is best-effort.
  }
}

function readCachedUsage(providerId: string): UsageDisplayState | null {
  const key = usageCacheKey(providerId);
  if (!key) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const cached = JSON.parse(raw) as Partial<UsageCachePayload>;
    if (
      cached.providerId !== providerId ||
      typeof cached.cachedAt !== "string" ||
      !cached.usage ||
      !isDisplayableUsage(cached.usage)
    ) {
      return null;
    }
    return {
      usage: cached.usage,
      cachedAt: cached.cachedAt,
      cached: true,
    };
  } catch {
    return null;
  }
}

function writeCachedUsage(
  providerId: string,
  usage: ProviderUsageResult,
): UsageDisplayState {
  const cachedAt = usage.fetched_at ?? new Date().toISOString();
  const state: UsageDisplayState = {
    usage,
    cachedAt,
    cached: false,
  };
  const key = usageCacheKey(providerId);
  if (!key) return state;
  try {
    const payload: UsageCachePayload = { providerId, cachedAt, usage };
    window.localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Cache is a UI nicety; quota display should never fail because storage did.
  }
  return state;
}

function UsageBar({
  label,
  pct,
  resetsAt,
  remaining = false,
  valueLabel,
  hideUnknownTrack = false,
  compactReset = false,
  title,
}: {
  label: string;
  pct: number | null;
  resetsAt: string | null;
  remaining?: boolean;
  valueLabel?: string;
  hideUnknownTrack?: boolean;
  compactReset?: boolean;
  title?: string;
}) {
  const value = pct ?? 0;
  const utilization = remaining ? 100 - value : value;
  const level =
    pct == null
      ? undefined
      : utilization >= 90
        ? "danger"
        : utilization >= 70
          ? "warn"
          : "ok";
  return (
    <UsageEvidenceTooltip detail={title || undefined} descriptionPrefix={label}>
      <div className="lens-composer-usage-bar u-stack">
        <div className="lens-composer-usage-bar-head">
          <span>{label}</span>
          <span className="lens-composer-muted" data-metric={pct != null ? "percent" : undefined}>
            {valueLabel ??
              (pct == null
                ? "Not reported"
                : `${value.toFixed(0)}%${remaining ? " remaining" : ""}`)}
          </span>
        </div>
        {(!hideUnknownTrack || pct != null) && (
          <div className="lens-composer-usage-track">
            <div
              className="lens-composer-usage-fill"
              data-level={level}
              style={{ width: `${Math.max(0, Math.min(value, 100))}%` }}
            />
          </div>
        )}
        {resetsAt && (
          <div className="lens-composer-usage-note">
            resets{" "}
            {Number.isNaN(new Date(resetsAt).getTime())
              ? resetsAt
              : compactReset
                ? new Date(resetsAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
                : new Date(resetsAt).toLocaleString()}
          </div>
        )}
      </div>
    </UsageEvidenceTooltip>
  );
}

const REASONING_OPTIONS: Array<{
  value: ReasoningEffort;
  label: string;
  hint: string;
}> = [
  { value: "auto", label: "Auto", hint: "Provider default thinking budget" },
  { value: "low", label: "Low", hint: "Lower reasoning budget" },
  { value: "medium", label: "Medium", hint: "Balanced reasoning budget" },
  { value: "high", label: "High", hint: "Higher reasoning budget" },
  {
    value: "xhigh",
    label: "Extra High",
    hint: "Maximum exposed reasoning budget",
  },
  {
    value: "minimal",
    label: "Minimal",
    hint: "Minimal reasoning where supported",
  },
  { value: "none", label: "None", hint: "Disable reasoning where supported" },
];

function ReasoningEffortSelect({ submenu = false }: { submenu?: boolean }) {
  const contract = useChatContract();
  const profile = contract.addOns.profile;
  const { inFlight } = contract.core.lifecycle;
  const activeModel = profile.available ? profile.activeModel : null;
  const provider = activeModel?.provider;
  const reasoningEffort = activeModel?.reasoningEffort ?? "auto";
  const selected = REASONING_OPTIONS.find(
    (option) => option.value === reasoningEffort,
  );
  const disabled = inFlight || !provider;
  const options = (
    <EffortSlider choices={REASONING_OPTIONS.map(({ value, label }) => ({ id: value, label }))}
      current={reasoningEffort} offer={provider} disabled={disabled}
      onPick={id => {
        const option = REASONING_OPTIONS.find(item => item.value === id);
        if (!provider || !option || !profile.available) return;
        fireUserAction(() => profile.setModel({ provider, reasoningEffort: option.value }), {
          area: "composer",
          action: "reasoning.change",
          details: { provider, reasoningEffort: option.value },
          message: `Could not change reasoning to ${option.label}.`,
        });
      }} />
  );
  if (submenu) return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>Effort: {selected?.label ?? reasoningEffort}</DropdownMenuSubTrigger>
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="lens-composer-effort-menu">
          {options}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          disabled={disabled}
          variant="ghost"
          size="sm"
          className="lens-composer-control lens-composer-chip lens-composer-effort"
          title={`Thinking budget · ${selected?.hint ?? reasoningEffort}`}
        >
          <span className="u-truncate">
            {selected?.label ?? reasoningEffort}
          </span>
          <ChevronDown className="lens-composer-icon-sm u-shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="lens-composer-effort-menu">
        <DropdownMenuLabel>Reasoning</DropdownMenuLabel>
        {options}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

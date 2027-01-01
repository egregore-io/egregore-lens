// One chip per kind, each with its peek and its click (
// "hover shows, click goes to where the thing lives"; "hover should work for
// every chip too"). References in text draw these, and so does every place
// in the app that shows a ticket, decision, channel, agent or file as a chip.
import { cloneElement, forwardRef, useCallback, useContext, useId, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactElement } from "react";
import { addressPathOf, pathOfAddress } from "@/files/paths";
import { usePhoneOverlay } from "@/lib/phoneHistory";
import { alternateLinkTarget, linkActivation } from "@/ui/design/utils/linkActivation";
import { RESTORE_PHONE_MENU, usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { AgentLaneOpened, InActionBoardHost, ReferenceRailAvailable, useReferenceScope } from "../ReferenceScope";
import { ProjectFleetLanes, useFleetLane, type FleetIdentity } from "../ProjectFleetLanes";
import { openAsTabInMain, useLayoutOnPress } from "@/stores/workbench/layout";
import { useNavigationOnPress } from "@/stores/workbench/navigation/NavigationProvider";
import { lensRuntimeVisitFor, useLensRuntimeOptional } from "@/runtime";
import { goToSource, openFileInApp, sourceLabel, type SourceTarget } from "./referenceSource";
import { openReferenceOverlay, type OverlayTarget } from "./referenceOverlay";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger, OpenMenuItems } from "@/ui/design/primitives";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { openTicketAnywhere } from "@/plugin/ticketOpenDoor";
import { openTaskInRail, openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { toast } from "@/stores/toasts";
import { ChatFileOpenContext, ChatFileSourceAgentContext, openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import {
  openProjectPageFromFilePath,
  parseProjectDataFilePath,
} from "@/ui/features/projects/projectPageLink";
import { projectDocumentOpenInput } from "@/ui/extensions/project-wiki/projectDocumentTabs";
import { mockupEntryPath } from "@/ui/features/mockups/mockupPaths";
import { MOCKUPS_SURFACE_TITLE } from "@/ui/features/mockups/mockupsSurface";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { ticketStage, ticketStatusLabel } from "./ticketStatus";
import {
  openReference,
  openScopedReference,
  resolveScopedName,
  scopedPeekKey,
  scopedReferenceStyle,
  subscribeScopedReferences,
  scopedReferencesRevision,
  type Reference,
  type ReferenceScope,
  type ScopedReferenceEntry,
} from "../references";
import { hasAgentPeekDraft, subscribeAgentPeekDraft } from "./agentPeekDrafts";
import { useChipActivation } from "./chipViewport";
import { documentPresentation, type DocumentChipProps } from "./documentChip";
import { isReferenceDataFresh, useReferenceData } from "./referenceData";
import {
  formatCommitLink,
  shortCommitLabel,
  type CommitLinkTarget,
} from "@/ui/features/projects/commitUri";
import {
  formatSymbolLink,
  shortSymbolLabel,
  type SymbolLinkTarget,
} from "@/ui/features/projects/symbolUri";
import {
  FILE_METADATA_TTL_MS,
  FILE_MISSING_TTL_MS,
  fileKey,
  fileLoaderWithCandidates,
  useAliasData,
  useCommitData,
  useSymbolData,
  type FileFacts,
} from "./referenceLoaders";
import {
  AgentMark,
  ChannelMark,
  CommitMark,
  DecisionMark,
  FileMark,
  fileChipLabel,
  fileMarkType,
  MessageMark,
  ReferenceChip,
  splitPeerAgentName,
  SymbolMark,
  TicketMark,
  type ChipState,
} from "./ReferenceChip";
import { dismissAllReferencePeeks, PhonePeekIdentity, PhonePeekTrigger, ReferencePeek, useInsidePeek } from "./ReferencePeek";

function useOpenContext() {
  const layout = useLayoutOnPress();
  const navigation = useNavigationOnPress();
  const runtime = useLensRuntimeOptional();
  const railAvailable = useContext(ReferenceRailAvailable);
  return {
    ...(layout && railAvailable ? { layout } : {}),
    ...(navigation ? { navigation } : {}),
    ...(runtime ? { runtime } : {}),
  };
}

/** Inside a card or a row: the chip opens its thing, nothing around it does. */
function clickOnly(open: (event: MouseEvent) => void) {
  return (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    open(event);
  };
}

/** Deliberate opens name a destination. Plain clicks keep their preview behavior. */
function referenceOpener(source: SourceTarget | null, { layout }: ReturnType<typeof useOpenContext>) {
  if (!layout) return null;
  if (source?.kind === "ticket") {
    return (rail: boolean) => rail ? openTaskInRail(layout, source.alias) : openTaskTab(layout, source.alias);
  }
  if (source?.kind === "scoped" && scopedReferenceStyle(source.reference.kind) !== "link") {
    return (rail: boolean) => openScopedReference(source.reference, source.entry, source.scope, rail ? "rail" : "main");
  }
  if (source?.kind === "file") {
    const entry = mockupEntryPath(source.path);
    if (!entry || !layout.openTab) {
      return (rail: boolean) => openChatFileInRail(source.path, {
        destination: rail ? "right" : "main", line: source.line, sourceAgent: source.sourceAgent,
      });
    }
    return (rail: boolean) => {
      const targetSurfaceId = layout.openTab?.(
        { kind: "mockups", title: MOCKUPS_SURFACE_TITLE },
        { target: rail ? "rail" : "main" },
      );
      if (targetSurfaceId) requestMockupOpen(entry, { targetSurfaceId, sourceAgent: source.sourceAgent ?? undefined });
    };
  }
  if (!layout.openTab) return null;
  if (source?.kind === "project-page") {
    return (rail: boolean) => layout.openTab?.(projectDocumentOpenInput(source.target), { target: rail ? "rail" : "main" });
  }
  return null;
}

export function ReferenceMenu({ source, beforeGoToSource, openChat, overlay, link, id, idLabel = "Copy id", children }: {
  source: SourceTarget | null;
  /** Optional synchronous guard before opening `source`; return false to defer until revalidated. */
  beforeGoToSource?: () => boolean;
  openChat?: () => void;
  overlay?: OverlayTarget;
  link: string;
  id?: string;
  idLabel?: string;
  children: ReactElement;
}) {
  const context = useOpenContext();
  const inside = useInsidePeek();
  const showPeek = useContext(PhonePeekTrigger);
  const phone = usePhoneLayout();
  const originRef = useRef<Element | null>(null);
  const previewId = useContext(PhonePeekIdentity);
  const menuId = !inside && phone && previewId ? `menu:${previewId}` : undefined;
  const triggerId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  usePhoneOverlay(!!menuId && menuOpen, () => {
    const trigger = document.querySelector<HTMLElement>(`[data-phone-reference-menu="${triggerId}"]`);
    if (!trigger || !menuId) return false;
    // Radix ContextMenu is uncontrolled. Reopen its existing trigger, never
    // activate the chip or replay the previously selected menu command.
    return !trigger.dispatchEvent(Object.assign(
      new window.MouseEvent("contextmenu", { button: 2, cancelable: true, bubbles: true }),
      { [RESTORE_PHONE_MENU]: true },
    ));
  }, menuId);
  if (inside) return children;
  const open = referenceOpener(source, context);
  const showSource = source && (!open || source.kind === "ticket" || source.kind === "project-page");
  const openAt = (rail: boolean) => {
    if (beforeGoToSource && !beforeGoToSource()) return;
    dismissAllReferencePeeks();
    open?.(rail);
  };
  const openTab = () => openAsTabInMain(() => openAt(false));
  const alternateClick = (event: MouseEvent) => {
    if (!open || !context.layout?.openTab || phone || !alternateLinkTarget(event)) return;
    event.preventDefault();
    event.stopPropagation();
    openTab();
  };
  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).catch((error: unknown) => toast({ kind: "error", message: `Could not copy ${text}. ${String(error)}` }));
  };
  const openOverlayFromMenu = () => {
    if (!overlay) return;
    if (!overlay.from && originRef.current) {
      void openReferenceOverlay({ ...overlay, from: originRef.current });
      return;
    }
    void openReferenceOverlay(overlay);
  };
  return (
    <ContextMenu onOpenChange={menuId ? setMenuOpen : undefined}>
      <ContextMenuTrigger
        asChild
        onClickCapture={alternateClick}
        onAuxClickCapture={(event) => { if (event.button === 1) alternateClick(event); }}
        data-phone-reference-menu={menuId ? triggerId : undefined}
        onContextMenu={(event) => {
          originRef.current = event.currentTarget;
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent data-phone-history-overlay={menuId ? "" : undefined}>
        {open && <OpenMenuItems onOpen={() => openAt(false)} onOpenInRail={() => openAt(true)} onOpenTab={openTab} />}
        {showPeek && <ContextMenuItem onSelect={() => {
          if (originRef.current instanceof HTMLElement) showPeek(originRef.current);
        }}>Peek</ContextMenuItem>}
        {openChat && <ContextMenuItem onSelect={openChat}>Open chat</ContextMenuItem>}
        {showSource && source ? (
          <ContextMenuItem
            onSelect={() => {
              if (beforeGoToSource && !beforeGoToSource()) return;
              void goToSource(source, context);
            }}
          >
            {sourceLabel(source)}
          </ContextMenuItem>
        ) : null}
        {overlay ? <ContextMenuItem onSelect={openOverlayFromMenu}>Open in overlay</ContextMenuItem> : null}
        {(showSource || overlay || showPeek || openChat) && <ContextMenuSeparator />}
        <ContextMenuItem onSelect={() => copy(link)}>Copy link</ContextMenuItem>
        {id ? <ContextMenuItem onSelect={() => copy(id)}>{idLabel}</ContextMenuItem> : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ---- ticket ----------------------------------------------------------------

const TicketChipTrigger = forwardRef<HTMLElement, {
  alias: string;
  written: string;
  referenceKind: string;
  status: string | null;
  scope: string;
  chipState: ChipState | null;
  description?: string;
  onBoard: boolean;
  onPointerEnter?: () => void;
  onFocus?: () => void;
  openRail: (from?: HTMLElement | null) => void;
  openPopup: (from?: HTMLElement | null) => void;
}>(function TicketChipTrigger({
  alias,
  written,
  referenceKind,
  status,
  scope,
  chipState,
  description,
  onBoard,
  openRail,
  openPopup,
  ...rest
}, ref) {
  return (
    <ReferenceChip
      ref={ref}
      {...rest}
      kind="ticket"
      written={written}
      label={alias}
      mark={<TicketMark status={status} scope={scope} />}
      state={chipState}
      description={description}
      referenceKind={referenceKind}
      className="lens-ref-link"
      {...linkActivation((alternate, from) => {
        dismissAllReferencePeeks();
        if (!onBoard) {
          openPopup(from ?? null);
          return;
        }
        if (alternate) {
          if (openTicketAnywhere(alias, "popup", from, "board") === "fallback") openPopup(from ?? null);
          return;
        }
        openRail(from);
      })}
    />
  );
});

export function TicketChip({ alias, written = alias, referenceKind = "ticket" }: { alias: string; written?: string; referenceKind?: string }) {
  const context = useOpenContext();
  const activation = useChipActivation();
  const state = useAliasData(alias, "task", {
    enabled: activation.active,
    priority: activation.engaged ? "high" : "normal",
    cancelIfQueued: true,
    retryNonce: activation.engageNonce,
  });
  const task = state?.status === "ready" && state.data.kind === "task" ? state.data.task : null;
  const stage = task ? ticketStage(task) : null;
  const chipState: ChipState | null =
    state?.status === "missing" ? "missing"
      : stage === "done" ? "done"
        : stage === "cancelled" ? "cancelled"
          : state?.status === "loading" ? "loading" : null;
  const reference: Reference = { kind: "ticket", text: written, value: alias, alias };
  const inActionBoard = useContext(InActionBoardHost);
  const railAvailable = useContext(ReferenceRailAvailable);
  const phone = usePhoneLayout();
  const onBoard = inActionBoard && railAvailable && !phone;
  const openPopup = (from?: HTMLElement | null) => {
    if (openReferenceOverlay({ kind: "ticket", alias, ...(onBoard ? { board: true } : {}), ...(from ? { from } : {}) })) return;
    if (openTicketAnywhere(alias, "popup", from ?? null, onBoard ? "board" : undefined) !== "fallback") return;
    if (!openReference(reference, context)) void goToSource({ kind: "ticket", alias }, context);
  };
  const source: SourceTarget = { kind: "ticket", alias };
  const openRailTicket = (from?: HTMLElement | null) => {
    activation.engage();
    if (openTicketAnywhere(alias, "rail", from ?? null) === "fallback") {
      if (context.layout) openTaskInRail(context.layout, alias);
      else openPopup(from ?? null);
    }
  };
  const chip = (
    <ReferenceMenu source={source} overlay={{ kind: "ticket", alias }} link={written} id={alias}>
      <TicketChipTrigger
        ref={activation.ref}
        alias={alias}
        written={written}
        referenceKind={referenceKind}
        status={task?.status ?? null}
        scope={task?.egregoreProjectId ?? ""}
        chipState={chipState}
        description={task ? ticketStatusLabel(task) : chipState === "missing" ? "not found" : undefined}
        onBoard={onBoard}
        onPointerEnter={activation.engage}
        onFocus={activation.engage}
        openRail={(from) => openRailTicket(from)}
        openPopup={(from) => {
          activation.engage();
          openPopup(from);
        }}
      />
    </ReferenceMenu>
  );
  if (inActionBoard) return chip;
  return (
    <ReferencePeek
      target={{ kind: "ticket", alias }}
      actions={{
        label: "Go to Action Board",
        open: () => void goToSource(source, context),
        openMain: () => openPopup(null),
        openRail: () => openRailTicket(null),
      }}
      label={`${alias} preview`}
      anchor="text"
    >
      {chip}
    </ReferencePeek>
  );
}

// ---- decision --------------------------------------------------------------

export function DecisionChip({ alias, written = alias, referenceKind = "decision" }: { alias: string; written?: string; referenceKind?: string }) {
  const context = useOpenContext();
  const activation = useChipActivation();
  const state = useAliasData(alias, "decision", {
    enabled: activation.active,
    priority: activation.engaged ? "high" : "normal",
    cancelIfQueued: true,
    retryNonce: activation.engageNonce,
  });
  const decision = state?.status === "ready" && state.data.kind === "decision" ? state.data.decision : null;
  const chipState: ChipState | null =
    state?.status === "missing" ? "missing"
      : decision?.state === "withdrawn" ? "withdrawn"
        : state?.status === "loading" ? "loading" : null;
  const reference: Reference = { kind: "decision", text: written, value: alias, alias };
  // A click opens its card over the window (answerable there); else its Decisions tab.
  const open = (event?: MouseEvent) => {
    activation.engage();
    const from = event?.currentTarget instanceof Element ? event.currentTarget : null;
    if (!openReferenceOverlay({ kind: "decision", alias, ...(from ? { from } : {}) })) openReference(reference, context);
  };
  const source: SourceTarget = { kind: "decision", alias };
  return (
    <ReferencePeek target={{ kind: "decision", alias }} actions={{ label: "Go to board", open: () => void goToSource(source, context) }} label={`${alias} preview`} anchor="text">
      <ReferenceMenu source={source} overlay={{ kind: "decision", alias }} link={written} id={alias}>
      <ReferenceChip
        ref={activation.ref}
        kind="decision"
        written={written}
        label={alias}
        mark={<DecisionMark state={decision?.state ?? null} />}
        state={chipState}
        description={decision ? decision.state : chipState === "missing" ? "not found" : undefined}
        referenceKind={referenceKind}
        className="lens-ref-link"
        onPointerEnter={activation.engage}
        onFocus={activation.engage}
        onClick={clickOnly(open)}
      />
      </ReferenceMenu>
    </ReferencePeek>
  );
}

// ---- file ------------------------------------------------------------------

export { openFileInApp } from "./referenceSource";

const EMPTY_CANDIDATES: readonly string[] = [];

/**
 * A local file: its name (and telling folder), a type mark, `:line` when one
 * is named; dashed when nothing is at the path now.
 */
export function FileChip({
  documentKind,
  reviewer,
  verdict,
  round,
  path,
  line,
  written,
  label,
  href,
  exactCandidates,
  rawTrailing,
  trailingPunct,
  className,
  onClick,
}: {
  path: string;
  line?: number;
  /** As written (the whole path, or an author's link text). */
  written: string;
  /** The author's own link text, when it is not the path itself. */
  label?: string;
  href?: string;
  exactCandidates?: readonly string[];
  rawTrailing?: string;
  trailingPunct?: string;
  className?: string;
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void;
} & DocumentChipProps) {
  const projectId = useReferenceScope()?.projectId ?? null;
  const navigation = useNavigationOnPress();
  const fromChat = useContext(ChatFileOpenContext);
  const sourceAgent = useContext(ChatFileSourceAgentContext);
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const activation = useChipActivation();
  const candidates = exactCandidates?.length ? exactCandidates : EMPTY_CANDIDATES;
  const cacheKey = visit !== null ? fileKey(path, candidates, visit) : null;
  const state = useReferenceData<FileFacts>(
    cacheKey,
    fileLoaderWithCandidates(path, candidates, runtime),
    {
      enabled: activation.active,
      priority: activation.engaged ? "high" : "normal",
      cancelIfQueued: true,
      retryNonce: activation.engageNonce,
      ttlMs: FILE_METADATA_TTL_MS,
      missingTtlMs: FILE_MISSING_TTL_MS,
      // A candidate-dependent result that fell back past one or more missing
      // higher-priority candidates expires with those misses (30s) and must
      // reacquire exact evidence before opening once expired.
      hideExpiredWhileRevalidating: candidates.length > 0,
      ...(candidates.length > 0
        ? {
            ttlForState: (resolved) =>
              resolved.status === "ready" && resolved.data.resolvedPath === candidates[0]
                ? FILE_METADATA_TTL_MS
                : FILE_MISSING_TTL_MS,
          }
        : {}),
    },
  );
  const hasRuntimeRead = Boolean(runtime?.workspace?.readFile);
  const pendingCandidates =
    candidates.length > 0 && hasRuntimeRead && (state === null || state.status === "loading");
  const unavailableCandidates =
    candidates.length > 0 && hasRuntimeRead && state?.status === "unavailable";
  const unresolvedCandidates = pendingCandidates || unavailableCandidates;
  const resolvedPath = state?.status === "ready" ? state.data.resolvedPath : undefined;
  const effectivePath = resolvedPath ?? path;
  const extraAfterPath =
    resolvedPath && effectivePath.startsWith(path) ? effectivePath.slice(path.length) : "";
  const afterRaw =
    rawTrailing && extraAfterPath.startsWith(rawTrailing)
      ? extraAfterPath.slice(rawTrailing.length)
      : extraAfterPath;
  const absorbedSuffix = trailingPunct && afterRaw && trailingPunct.startsWith(afterRaw) ? afterRaw : "";
  const remainingTrailingPunct = trailingPunct ? trailingPunct.slice(absorbedSuffix.length) : "";
  const effectiveWritten = absorbedSuffix && !written.endsWith(absorbedSuffix) ? `${written}${absorbedSuffix}` : written;
  const effectiveHref = resolvedPath
    ? addressPathOf(effectivePath)
    : href && candidates.includes(pathOfAddress(href))
      ? addressPathOf(path)
      : (href ?? addressPathOf(path));
  const missing = state?.status === "missing";
  const folder = state?.status === "ready" && state.data.folder;
  const doc = missing || folder ? null : documentPresentation(effectivePath, { documentKind, reviewer, verdict, round });
  // Synchronous expiry guard at action time (Enter, stationary click, peek Open, context menu):
  // never open a stale candidate fallback before revalidating under the shared four-slot cap.
  const isCandidateResolutionStale = () =>
    candidates.length > 0 &&
    hasRuntimeRead &&
    cacheKey !== null &&
    !isReferenceDataFresh(cacheKey);
  const open = () => {
    if (missing || unresolvedCandidates) return;
    if (isCandidateResolutionStale()) {
      activation.engage();
      return;
    }
    const fallbackOpen = () => {
      if (fromChat) openChatFileInRail(effectivePath, { sourceAgent });
      else openFileInApp(effectivePath);
    };
    if (navigation && parseProjectDataFilePath(effectivePath)) {
      void openProjectPageFromFilePath(effectivePath, {
        navigation,
        readDoc: runtime?.projects?.readDoc ?? null,
      }).then((opened) => {
        if (!opened) fallbackOpen();
      });
      return;
    }
    fallbackOpen();
  };
  const handleFileActivation = (event: MouseEvent<HTMLElement>) => {
    const stale = isCandidateResolutionStale();
    activation.engage();
    if (missing || unresolvedCandidates || stale) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onClick?.(event as MouseEvent<HTMLAnchorElement>);
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    open();
  };
  return (
    <>
      <ReferencePeek
        key={JSON.stringify([path, line, projectId])}
        target={{
          kind: "file",
          path: effectivePath,
          projectId,
          ...(line ? { line } : {}),
          ...(pendingCandidates ? { pending: true } : {}),
          ...(unavailableCandidates ? { unavailable: true } : {}),
        }}
        actions={missing || unresolvedCandidates ? {} : { open }}
        label={`${effectivePath} preview`}
        anchor="text"
      >
        <ReferenceMenu
          source={
            missing || unresolvedCandidates
              ? null
              : { kind: "file", path: effectivePath, ...(line ? { line } : {}), fromChat, sourceAgent }
          }
          beforeGoToSource={() => {
            if (isCandidateResolutionStale()) {
              activation.engage();
              return false;
            }
            return true;
          }}
          link={unresolvedCandidates ? `${written}${trailingPunct ?? ""}` : effectiveWritten}
          id={unresolvedCandidates ? undefined : effectivePath}
          idLabel="Copy path"
        >
        <ReferenceChip
          ref={activation.ref}
          as="a"
          kind="file"
          written={effectiveWritten}
          label={doc?.label ?? label ?? fileChipLabel(effectivePath)}
          data-document-kind={doc?.kind}
          data-verdict={doc?.verdict}
          {...(line && !label ? { suffix: `:${line}` } : {})}
          mark={doc ? <doc.icon className="lens-refchip-icon" aria-hidden="true" strokeWidth={1.75} /> :
            <FileMark type={missing ? "missing" : folder ? "folder" : fileMarkType(effectivePath)} />}
          state={missing ? "missing" : null}
          description={missing ? "not found" : doc?.label ?? doc?.description}
          className={["lens-markdown-link lens-markdown-link-local", className].filter(Boolean).join(" ")}
          data-lens-local-path-link="true"
          onPointerEnter={activation.engage}
          onFocus={activation.engage}
          onContextMenu={() => {
            if (isCandidateResolutionStale()) activation.engage();
          }}
          {...(missing
            ? { "aria-disabled": true }
            : unresolvedCandidates
              ? { tabIndex: 0 }
              : { href: effectiveHref })}
          onClick={handleFileActivation}
          onAuxClick={(event: MouseEvent<HTMLElement>) => {
            if (event.button === 1) handleFileActivation(event);
          }}
          onMouseDown={(event: MouseEvent<HTMLElement>) => {
            if (event.button === 1) event.preventDefault();
          }}
        />
        </ReferenceMenu>
      </ReferencePeek>
      {remainingTrailingPunct ? <>{remainingTrailingPunct}</> : null}
    </>
  );
}

// ---- agents, channels, Nexus links (a plugin's declared kinds) --------------

const AgentMentionChip = forwardRef<HTMLElement, {
  written: string;
  label: string;
  name: string;
  jobRole?: string | null;
  referenceKind: string;
  hasDraft: boolean;
  peer?: boolean;
  peerNode?: string | null;
  onOpen: () => void;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  title?: string;
  accessibleName?: string;
}>(function AgentMentionChip({
  written,
  label,
  name,
  jobRole,
  referenceKind,
  hasDraft,
  peer,
  peerNode,
  onOpen,
  onClick,
  title,
  accessibleName,
  ...rest
}, ref) {
  const jobRoles = useJobRoles();
  const resolvedRole = resolveJobRole(jobRoles, jobRole);
  const hoverTitle = resolvedRole ? `${name} · ${resolvedRole.label}` : (title ?? (peer ? name : undefined));
  return (
    <ReferenceChip
      ref={ref}
      {...rest}
      kind="agent"
      written={written}
      label={label}
      mark={<AgentMark name={name} />}
      referenceKind={referenceKind}
      hasDraft={hasDraft}
      peer={peer}
      peerNode={peerNode}
      className="lens-ref-link"
      aria-label={accessibleName}
      title={hoverTitle}
      onClick={(event: MouseEvent<HTMLElement>) => {
        onClick?.(event);
        event.preventDefault();
        event.stopPropagation();
        onOpen();
      }}
    />
  );
});

export function ScopedChip({
  reference,
  entry,
  scope,
  peek = true,
}: {
  reference: Reference;
  entry: ScopedReferenceEntry;
  scope: ReferenceScope | null;
  /** False for a person named by the app (an owner chip): no hover peek. */
  peek?: boolean;
}) {
  const laneOpened = useContext(AgentLaneOpened);
  const style = scopedReferenceStyle(reference.kind) ?? "link";
  const context = useOpenContext();
  const overlay: OverlayTarget | undefined = style === "link" ? { kind: "message", reference, entry, scope } : undefined;
  const source: SourceTarget = { kind: "scoped", reference, entry, scope };
  // A channel opens the channel, an agent its lane; a message opens over the
  // window with the messages around it (else where it was said).
  const open = (event?: MouseEvent) => {
    const from = event?.currentTarget instanceof Element ? event.currentTarget : null;
    if (overlay && openReferenceOverlay({ ...overlay, ...(from ? { from } : {}) })) return;
    if (openScopedReference(reference, entry, scope) && style === "agent") laneOpened?.();
  };
  const currentPeekKey = useCallback(() => scopedPeekKey(reference.kind, entry), [entry, reference.kind]);
  const peekKey = useSyncExternalStore(subscribeScopedReferences, currentPeekKey, currentPeekKey);
  const subscribeDraft = useCallback(
    (listener: () => void) => (style === "agent" ? subscribeAgentPeekDraft(peekKey, listener) : () => undefined),
    [peekKey, style],
  );
  const readDraft = useCallback(() => (style === "agent" ? hasAgentPeekDraft(peekKey) : false), [peekKey, style]);
  const hasDraft = useSyncExternalStore(subscribeDraft, readDraft, readDraft);
  const qualifiedAgent = style === "agent" && entry.label.includes("@") ? entry.label : null;
  const peerParts = qualifiedAgent ? splitPeerAgentName(qualifiedAgent) : null;
  const peerShortName = peerParts?.peerNode ? peerParts.displayName : null;
  const peerNode = peerParts?.peerNode ?? null;
  const name = qualifiedAgent ?? reference.value;
  const label = style === "link"
    ? `${reference.text.slice(0, reference.text.length - reference.value.length)}${name.slice(0, 8)}`
    : style === "agent"
      ? (peerShortName ?? name)
      : name;
  const menu = (
    <ReferenceMenu source={source} {...(overlay ? { overlay } : {})} link={reference.text} id={style === "link" ? reference.text : reference.value}>
      {style === "agent" ? (
        <AgentMentionChip
          written={reference.text}
          label={label}
          name={name}
          jobRole={entry.jobRole}
          accessibleName={qualifiedAgent ? `@${qualifiedAgent}` : undefined}
          peer={Boolean(peerNode)}
          peerNode={peerNode}
          referenceKind={reference.kind}
          hasDraft={hasDraft}
          onOpen={open}
          {...(peek ? {} : { title: name })}
        />
      ) : (
        <ReferenceChip
          kind={style === "channel" ? "channel" : "link"}
          written={reference.text}
          label={label}
          mark={style === "channel" ? <ChannelMark /> : <MessageMark />}
          referenceKind={reference.kind}
          className="lens-ref-link"
          onClick={clickOnly(open)}
        />
      )}
    </ReferenceMenu>
  );
  if (!peek) return menu;
  return (
    <ReferencePeek
      target={{ kind: "scoped", style, reference, entry, scope }}
      actions={{
        label: style === "agent" ? "Open chat" : style === "channel" ? "Open channel" : "Open",
        open,
        conversation: overlay ? () => void goToSource(source, context) : undefined,
      }}
      label={style === "channel" ? `#${name} preview` : qualifiedAgent ? `@${qualifiedAgent} preview` : `${reference.text} preview`}
      anchor="text"
    >
      {menu}
    </ReferencePeek>
  );
}

/**
 * (Operator): an agent's hover peek lives only in the rails (the Nexus rail
 * and the Projects rail Fleet rows show the details peek). Everywhere else a
 * person or agent the app names (an owner avatar, an Activity row, a comment
 * or message author, an owner chip inside a ticket or decision peek) gets no
 * hover peek, only its plain name as a tooltip. Clicks are unchanged. An
 * @mention chip written in text keeps its chat peek (ScopedChip).
 */
function withNameTooltip(element: ReactElement, name: string): ReactElement {
  const props = element.props as { title?: unknown } | null;
  if (props && props.title !== undefined) return element;
  return cloneElement(element as ReactElement<{ title?: string }>, { title: name });
}

/**
 * A person or agent named in a project. Where a Nexus owner knows the name in
 * this scope, its click opens that agent's lane (a chip or a lane button);
 * hovering shows only the name (no peek).
 */
export function ProjectPersonPeek({ identity, name, openOnClick, chip, children }: {
  identity: FleetIdentity; name: string; role?: string; openOnClick: boolean;
  anchor?: "inline" | "row"; chip?: boolean; children: ReactElement;
}) {
  const laneOpened = useContext(AgentLaneOpened);
  const lane = useFleetLane(identity);
  const phone = usePhoneLayout();
  useSyncExternalStore(subscribeScopedReferences, scopedReferencesRevision, scopedReferencesRevision);
  const preview = lane?.preview;
  const known = preview && resolveScopedName("agent", lane.name, preview.scope, preview.provider);
  const open = lane ? () => { if (lane.open()) laneOpened?.(); } : undefined;
  if (phone && chip && preview && known) {
    return <ScopedChip reference={known.reference} entry={known.entry} scope={preview.scope} />;
  }
  if (open && chip) {
    return (
      <ReferenceMenu
        source={known && preview ? { kind: "scoped", reference: known.reference, entry: known.entry, scope: preview.scope } : null}
        openChat={known ? undefined : open} link={`@${name}`} id={name}
      >
        <ReferenceChip kind="agent" written={`@${name}`} label={name} mark={<AgentMark name={name} />}
          referenceKind={known?.reference.kind} className="lens-ref-link" title={name} onClick={clickOnly(open)} />
      </ReferenceMenu>
    );
  }
  if (open && openOnClick) {
    return <button type="button" className="lens-agent-lane-trigger" aria-label={`Open ${name}’s lane`}
      title={name} onClick={clickOnly(open)}>{children}</button>;
  }
  return withNameTooltip(children, name);
}

function usePersonScope(projectId?: string | null, supplied?: ReferenceScope | null) {
  const ambient = useReferenceScope();
  if (supplied) return supplied;
  if (projectId && (ambient?.projectId !== projectId || ambient.gateway)) return { projectId };
  return ambient;
}

/** A person or agent chip (an owner, who answered): no hover peek, its name as the tooltip. */
export function PersonChip({ name, scope: supplied, role, projectId, agent = true }: {
  name: string; scope?: ReferenceScope | null; role?: string; projectId?: string | null; agent?: boolean;
}) {
  const scope = usePersonScope(projectId, supplied);
  const phone = usePhoneLayout();
  useSyncExternalStore(subscribeScopedReferences, scopedReferencesRevision, scopedReferencesRevision);
  const chip = <ReferenceChip as="span" kind="agent" written={name} label={name === "user" ? "you" : name} mark={<AgentMark name={name} />} title={name} />;
  if (agent && scope?.projectId && !scope.gateway) {
    return <ProjectFleetLanes projectId={scope.projectId}>
      <ProjectPersonPeek name={name} role={role} identity={{ name, links: scope.links }} openOnClick chip>{chip}</ProjectPersonPeek>
    </ProjectFleetLanes>;
  }
  const known = agent && resolveScopedName("agent", name, scope);
  if (known) return <ScopedChip reference={known.reference} entry={known.entry} scope={scope} peek={phone} />;
  // A name nothing more is known about still says whose it is.
  if (agent && name !== "user") return <ReferencePeek target={{ kind: "person", name, role, projectId }} actions={{}} label={`${name} preview`} anchor="text">{chip}</ReferencePeek>;
  return chip;
}

type NamedPerson = { name: string; role?: string; projectId?: string | null; state?: string };

function PersonReferencePeek({ person, scope: supplied, openOnClick, anchor, children }: {
  person: NamedPerson; scope?: ReferenceScope | null; openOnClick: boolean; anchor?: "inline" | "row"; children: ReactElement;
}) {
  const { name, role, projectId } = person;
  const scope = usePersonScope(projectId, supplied);
  const laneOpened = useContext(AgentLaneOpened);
  useSyncExternalStore(subscribeScopedReferences, scopedReferencesRevision, scopedReferencesRevision);
  if (scope?.projectId && !scope.gateway) {
    return <ProjectFleetLanes projectId={scope.projectId}>
      <ProjectPersonPeek name={name} role={role} identity={{ name, links: scope.links }}
        openOnClick={openOnClick} anchor={anchor}>{children}</ProjectPersonPeek>
    </ProjectFleetLanes>;
  }
  const known = resolveScopedName("agent", name, scope);
  if (!known || !openOnClick) return withNameTooltip(children, name);
  const open = () => {
    if (openScopedReference(known.reference, known.entry, scope)) laneOpened?.();
  };
  return (
    <button type="button" className="lens-agent-lane-trigger" aria-label={`Open ${name}’s lane`} title={name}
      onClick={clickOnly(open)}>{children}</button>
  );
}

/**
 * The peek alone, around an element the app already draws (an assignee
 * avatar, a menu button, a recipient chip): it keeps its own look and click;
 * hovering or focusing it shows the peek after the delay.
 */
export function PeekFor({
  ticket,
  decision,
  file,
  person,
  agent,
  channel,
  scope = null,
  openOnClick = false,
  anchor,
  children,
}: {
  ticket?: string;
  decision?: string;
  file?: { path: string; line?: number };
  /** `projectId`: the project whose Nexus agents may know this name (read when the peek opens). */
  person?: NamedPerson;
  /** Exact scoped agent, including the peer node for a linked agent. */
  agent?: string;
  /** Make a passive agent face a lane button. Controls with their own click keep it. */
  openOnClick?: boolean;
  /** A channel by name, read as a plugin's channel in `scope` (its latest messages). */
  channel?: string;
  scope?: ReferenceScope | null;
  /** The element is another popup's trigger (a menu button, a context-menu row). */
  anchor?: "inline" | "row";
  children: ReactElement;
}) {
  const context = useOpenContext();
  const ambientScope = useReferenceScope();
  const fromChat = useContext(ChatFileOpenContext);
  const sourceAgent = useContext(ChatFileSourceAgentContext);
  const inActionBoard = useContext(InActionBoardHost);
  if (ticket) {
    if (inActionBoard) return children;
    return (
      <ReferencePeek anchor={anchor} target={{ kind: "ticket", alias: ticket }}
        actions={{ label: "Go to Action Board", open: () => void goToSource({ kind: "ticket", alias: ticket }, context) }}
        label={`${ticket} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  if (decision) {
    return (
      <ReferencePeek anchor={anchor} target={{ kind: "decision", alias: decision }}
        actions={{ label: "Go to board", open: () => void goToSource({ kind: "decision", alias: decision }, context) }}
        label={`${decision} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  if (file) {
    const projectId = (scope ?? ambientScope)?.projectId ?? null;
    const open = () => {
      if (fromChat) openChatFileInRail(file.path, { sourceAgent });
      else openFileInApp(file.path);
    };
    return (
      <ReferencePeek key={JSON.stringify([file.path, file.line, projectId])} anchor={anchor} target={{ kind: "file", ...file, projectId }} actions={{ open }} label={`${file.path} preview`}>
        {children}
      </ReferencePeek>
    );
  }
  const effectiveScope = scope ?? ambientScope;
  const name = agent ?? channel;
  if (name) {
    const style = agent ? "agent" : "channel";
    const known = resolveScopedName(style, name, effectiveScope);
    if (!known) return children;
    return (
      <ReferencePeek
          anchor={anchor}
        target={{ kind: "scoped", style, reference: known.reference, entry: known.entry, scope: effectiveScope }}
        actions={{ label: agent ? "Open chat" : "Open channel", open: () => void openScopedReference(known.reference, known.entry, effectiveScope) }}
        label={`${agent ? "@" : "#"}${name} preview`}
      >
        {children}
      </ReferencePeek>
    );
  }
  if (person) return <PersonReferencePeek person={person} scope={effectiveScope} anchor={anchor} openOnClick={openOnClick}>{children}</PersonReferencePeek>;
  return children;
}

// ---- commit -------------------------------------------------------

const RAW_COMMIT_TEXT_RE = /^(?:lens:\/\/project\/|commit:)/i;

export function CommitReferenceChip({
  commit: target,
  written,
  href,
  className,
  trailingPunct,
  onClick,
  onAuxClick,
  onMouseDown,
}: {
  commit: CommitLinkTarget;
  written: string;
  href?: string;
  className?: string;
  trailingPunct?: string;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  onAuxClick?: (event: MouseEvent<HTMLElement>) => void;
  onMouseDown?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const scope = useReferenceScope();
  const activation = useChipActivation();
  const effectiveProjectId = target.projectId ?? scope?.projectId ?? null;
  const resolvedTarget: CommitLinkTarget = effectiveProjectId
    ? { ...target, projectId: effectiveProjectId }
    : target;
  const canonical = formatCommitLink(resolvedTarget);
  const state = useCommitData(resolvedTarget, effectiveProjectId, {
    enabled: activation.active && Boolean(effectiveProjectId),
    priority: activation.engaged ? "high" : "normal",
    cancelIfQueued: true,
    retryNonce: activation.engageNonce,
  });
  const found = state?.status === "ready" ? state.data : null;
  const chipState: ChipState | null =
    state?.status === "missing"
      ? "missing"
      : state?.status === "loading"
        ? "loading"
        : null;
  const isRawRef = RAW_COMMIT_TEXT_RE.test(written.trim()) || written.trim().toLowerCase() === target.sha.toLowerCase();
  const defaultLabel = shortCommitLabel({
    repo: target.repo ?? found?.repo,
    sha: found?.oid ?? target.sha,
  });
  const displayLabel = !isRawRef && written.trim() ? written.trim() : defaultLabel;
  const tooltip = found
    ? `${found.subject} · ${found.repo} · ${found.date}`
    : state?.status === "missing"
      ? `Commit ${shortCommitLabel(target)} not found in linked repositories`
      : `Commit ${shortCommitLabel(target)}`;

  const openCommitDiff = (event: MouseEvent<HTMLElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    dismissAllReferencePeeks();
    openReferenceOverlay({
      kind: "commit",
      target: resolvedTarget,
      projectId: effectiveProjectId,
      from: event.currentTarget,
    });
  };

  return (
    <>
      <ReferencePeek
        target={{ kind: "commit", commit: resolvedTarget, projectId: effectiveProjectId }}
        actions={{ open: () => openReferenceOverlay({ kind: "commit", target: resolvedTarget, projectId: effectiveProjectId }) }}
        label={`Commit ${shortCommitLabel(target)} preview`}
        anchor="text"
      >
      <ReferenceMenu
        source={null}
        overlay={{ kind: "commit", target: resolvedTarget, projectId: effectiveProjectId }}
        link={canonical}
        id={found?.oid ?? target.sha}
        idLabel="Copy SHA"
      >
        <ReferenceChip
          as="a"
          kind="commit"
          written={written}
          label={displayLabel}
          mark={<CommitMark />}
          state={chipState}
          description={tooltip}
          referenceKind="commit"
          data-lens-commit-link={canonical}
          className={["lens-ref-link lens-markdown-link-commit", className].filter(Boolean).join(" ")}
          href={href ?? canonical}
          onPointerEnter={activation.engage}
          onFocus={activation.engage}
          onClick={openCommitDiff}
          onAuxClick={(event) => {
            onAuxClick?.(event);
            if (event.button === 1) openCommitDiff(event);
          }}
          onMouseDown={(event) => {
            onMouseDown?.(event);
            if (event.button === 1) event.preventDefault();
          }}
        />
      </ReferenceMenu>
      </ReferencePeek>
      {trailingPunct}
    </>
  );
}

// ---- symbol -------------------------------------------------------

const RAW_SYMBOL_TEXT_RE = /^(?:lens:\/\/project\/|symbol:)/i;

export function SymbolReferenceChip({
  symbol: target,
  written,
  href,
  className,
  trailingPunct,
  onClick,
  onAuxClick,
  onMouseDown,
}: {
  symbol: SymbolLinkTarget;
  written: string;
  href?: string;
  className?: string;
  trailingPunct?: string;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  onAuxClick?: (event: MouseEvent<HTMLElement>) => void;
  onMouseDown?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const scope = useReferenceScope();
  const layout = useLayoutOnPress();
  const runtime = useLensRuntimeOptional();
  const fromChat = useContext(ChatFileOpenContext);
  const sourceAgent = useContext(ChatFileSourceAgentContext);
  const activation = useChipActivation();
  const effectiveProjectId = target.projectId ?? scope?.projectId ?? null;
  const resolvedTarget: SymbolLinkTarget = effectiveProjectId
    ? { ...target, projectId: effectiveProjectId }
    : target;
  const canonical = formatSymbolLink(resolvedTarget);
  const state = useSymbolData(resolvedTarget, effectiveProjectId, {
    enabled: activation.active && Boolean(effectiveProjectId),
    priority: activation.engaged ? "high" : "normal",
    cancelIfQueued: true,
    retryNonce: activation.engageNonce,
  });
  const found = state?.status === "ready" ? state.data : null;
  const chipState: ChipState | null =
    state?.status === "missing"
      ? "missing"
      : state?.status === "loading"
        ? "loading"
        : null;
  const isRawRef = RAW_SYMBOL_TEXT_RE.test(written.trim()) || written.trim() === target.name;
  const displayLabel = !isRawRef && written.trim() ? written.trim() : shortSymbolLabel(target);
  const tooltip = found
    ? `${found.kind} ${found.name} · ${found.relative_path}:${found.line}`
    : state?.status === "missing"
      ? `Symbol ${target.name} not found in linked repositories`
      : `Symbol ${target.name}`;

  const openMatch = (path: string, line: number) => {
    if (fromChat) openChatFileInRail(path, { sourceAgent, line });
    else openFileInApp(path, layout, line);
  };
  const openDefinition = (event: MouseEvent<HTMLElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    dismissAllReferencePeeks();
    if (found) {
      openMatch(found.path, found.line);
      return;
    }
    if (!effectiveProjectId || !runtime?.projects?.resolveSymbols) {
      toast({ kind: "error", message: `Could not locate definition for ${target.name}.` });
      return;
    }
    void runtime.projects
      .resolveSymbols(effectiveProjectId, [
        {
          name: target.name,
          ...(target.repo ? { repo: target.repo } : {}),
          ...(target.path ? { path: target.path } : {}),
        },
      ])
      .then((rows) => {
        const match = rows.find((row) => row.name === target.name) ?? rows[0] ?? null;
        if (match) openMatch(match.path, match.line);
        else toast({ kind: "error", message: `Symbol ${target.name} was not found in this project's linked repositories.` });
      })
      .catch(() => {
        toast({ kind: "error", message: `Could not locate definition for ${target.name}.` });
      });
  };

  return (
    <>
      <ReferencePeek
        target={{ kind: "symbol", symbol: resolvedTarget, projectId: effectiveProjectId }}
        actions={{ open: found ? () => openMatch(found.path, found.line) : undefined }}
        label={`${target.name} preview`}
        anchor="text"
      >
      <ReferenceMenu
        source={
          found
            ? { kind: "file", path: found.path, line: found.line, fromChat, sourceAgent }
            : null
        }
        link={canonical}
        id={found ? `${found.relative_path}:${found.line}` : target.name}
        idLabel={found ? "Copy location" : "Copy symbol"}
      >
        <ReferenceChip
          as="a"
          kind="symbol"
          written={written}
          label={displayLabel}
          mark={<SymbolMark />}
          state={chipState}
          description={tooltip}
          referenceKind="symbol"
          data-lens-symbol-link={canonical}
          className={["lens-ref-link lens-markdown-link-symbol", className].filter(Boolean).join(" ")}
          href={href ?? canonical}
          onPointerEnter={activation.engage}
          onFocus={activation.engage}
          onClick={openDefinition}
          onAuxClick={(event) => {
            onAuxClick?.(event);
            if (event.button === 1) openDefinition(event);
          }}
          onMouseDown={(event) => {
            onMouseDown?.(event);
            if (event.button === 1) event.preventDefault();
          }}
        />
      </ReferenceMenu>
      </ReferencePeek>
      {trailingPunct}
    </>
  );
}

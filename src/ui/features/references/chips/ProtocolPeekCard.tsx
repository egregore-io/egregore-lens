// Shared Peek Protocol Host Card.
// Renders both "description" (host-drawn validated sections) and "custom" (plugin Body
// inside a crash-isolated ErrorBoundary) modes inside the single PeekShell frame,
// reusing 's ThemeScope and ProjectThemeScope for isolated theme scoping.
import { humanDisplayName, humanizeEnumToken, isOpaqueInternalId } from "@/lib/humanLabels";
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ErrorInfo,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Check,
  Copy,
  FileText,
  Hash,
  Info,
  MessageSquare,
  Music,
  Pause,
  Pin,
  PinOff,
  Play,
  Sparkles,
  SquareArrowOutUpRight,
  User,
  Briefcase,
  CircleDot,
  GitBranch,
} from "lucide-react";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { ProjectThemeScope } from "@/ui/extensions/projects-dashboard/ProjectThemeScope";
import { TaskDescription } from "@/ui/extensions/action-board/ActionBoardTaskOpen";
import { PriorityGlyph } from "@/ui/extensions/action-board/ActionBoardShared";
import { PRIORITY_LABEL } from "@/ui/extensions/action-board/actionBoardModel";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PersonChip } from "./kindChips";
import { TicketMark } from "./ReferenceChip";
import { CopyPeekRef, PeekFoot, PeekHeaderTools } from "./PeekFoot";
import { PeekShell } from "./PeekShell";
import { usePeekPin, type PeekActions } from "./ReferencePeek";
import type { ReferenceScope } from "../references";
import { lensRuntimeVisit } from "@/runtime";
import { onReferenceDataResetForTests } from "./referenceData";
import {
  KNOWN_PEEK_PRIORITIES,
  onPeekProtocolInvalidate,
  peekRegistryRevision,
  resolvePeekOwner,
  resolvePeekProjectThemeTab,
  resolvePeekThemeAttributes,
  subscribePeekRegistry,
  validatePeekView,
  type PeekIconKey,
  type PeekPriorityKey,
  type PeekProtocolTarget,
  type PeekSection,
  type PeekStatusKey,
  type PeekView,
  type PeekVisit,
  type RegisteredPeekEntry,
  type ValidatedPeekView,
} from "../peekProtocol";
import "./protocolPeek.css";

const EMPTY_SCOPE: ReferenceScope = Object.freeze({});
const PROTOCOL_PEEK_CACHE_MAX = 64;
const PROTOCOL_PEEK_CACHE_TTL_MS = 5 * 60_000;

type CachedProtocolView = Readonly<{
  entry: RegisteredPeekEntry;
  pluginId: string;
  rawView: PeekView;
  validated: ValidatedPeekView;
  at: number;
}>;

const protocolPeekCache = new Map<string, CachedProtocolView>();

onPeekProtocolInvalidate((pluginId) => {
  if (pluginId === null) {
    protocolPeekCache.clear();
    return;
  }
  for (const [key, value] of [...protocolPeekCache.entries()]) {
    if (value.pluginId === pluginId) protocolPeekCache.delete(key);
  }
});

onReferenceDataResetForTests(() => {
  protocolPeekCache.clear();
});

function protocolScopeKey(scope: ReferenceScope | null): string {
  if (!scope) return "";
  const gateway = scope.gateway ?? "";
  const projectId = scope.projectId ?? "";
  const agentLinksProject = scope.agentLinks?.projectId ?? "";
  const roster = scope.allowAgentRosterLookup === true ? "1" : "";
  return `${gateway}\x1f${projectId}\x1f${agentLinksProject}\x1f${roster}`;
}

function protocolPeekCacheKey(
  entry: RegisteredPeekEntry,
  target: PeekProtocolTarget,
  scope: ReferenceScope | null,
): string {
  return `${lensRuntimeVisit()}\0${entry.key}\0${target.plugin}\0${target.kind}\0${target.id}\0${target.nodeId ?? ""}\0${protocolScopeKey(scope)}`;
}

function readCachedProtocolView(
  key: string,
  entry: RegisteredPeekEntry,
): CachedProtocolView | null {
  const hit = protocolPeekCache.get(key);
  if (!hit) return null;
  if (hit.entry !== entry || Date.now() - hit.at > PROTOCOL_PEEK_CACHE_TTL_MS) {
    protocolPeekCache.delete(key);
    return null;
  }
  protocolPeekCache.delete(key);
  protocolPeekCache.set(key, hit);
  return hit;
}

function writeCachedProtocolView(
  key: string,
  entry: RegisteredPeekEntry,
  rawView: PeekView,
  validated: ValidatedPeekView,
): void {
  protocolPeekCache.delete(key);
  protocolPeekCache.set(key, {
    entry,
    pluginId: entry.pluginId,
    rawView,
    validated,
    at: Date.now(),
  });
  while (protocolPeekCache.size > PROTOCOL_PEEK_CACHE_MAX) {
    const oldest = protocolPeekCache.keys().next().value;
    if (oldest === undefined) break;
    protocolPeekCache.delete(oldest);
  }
}

const ICON_COMPONENTS: Record<PeekIconKey, typeof Info> = {
  ticket: CircleDot,
  decision: GitBranch,
  document: FileText,
  agent: User,
  channel: Hash,
  file: FileText,
  job: Briefcase,
  discussion: MessageSquare,
  music: Music,
  play: Play,
  pause: Pause,
  copy: Copy,
  open: SquareArrowOutUpRight,
  check: Check,
  pin: Pin,
  sparkle: Sparkles,
  message: MessageSquare,
  info: Info,
};

const STATUS_LABELS: Record<PeekStatusKey, string> = {
  todo: "To do",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  blocked: "Blocked",
  cancelled: "Cancelled",
  open: "Open",
  decided: "Decided",
  online: "Online",
  working: "Working",
  offline: "Offline",
  error: "Error",
};

function ProtocolIcon({ name, size = 14 }: { name?: string; size?: number }) {
  if (!name || !(name in ICON_COMPONENTS)) return null;
  const Icon = ICON_COMPONENTS[name as PeekIconKey];
  return <Icon size={size} aria-hidden="true" />;
}

function StatusBadge({ statusKey, fallbackText }: { statusKey?: PeekStatusKey; fallbackText?: string }) {
  if (statusKey) {
    const isBoardStage =
      statusKey === "todo" ||
      statusKey === "in_progress" ||
      statusKey === "in_review" ||
      statusKey === "done" ||
      statusKey === "blocked" ||
      statusKey === "cancelled";
    return (
      <span className="lens-proto-peek-status" data-status-key={statusKey}>
        {isBoardStage ? <TicketMark status={statusKey} /> : null}
        <span>{STATUS_LABELS[statusKey]}</span>
      </span>
    );
  }
  if (fallbackText) {
    return (
      <span className="lens-proto-peek-status lens-proto-peek-status--neutral" data-status-neutral="true">
        {fallbackText}
      </span>
    );
  }
  return null;
}

class PeekBodyErrorBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Contained within the peek body; host frame and Close control remain operable.
  }

  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render(): ReactNode {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

function DescribedSections({
  sections,
  actionsById,
  runningActionId,
  onInvoke,
}: {
  sections: readonly PeekSection[];
  actionsById: ReadonlyMap<string, { label: string; disabledReason?: string }>;
  runningActionId: string | null;
  onInvoke: (actionId: string) => void;
}) {
  if (sections.length === 0) return null;
  return (
    <div className="lens-proto-peek-sections" data-peek-sections="">
      {sections.map((section, idx) => {
        if (section.type === "text") {
          return (
            <div key={`sec-text-${idx}`} className="lens-proto-peek-section lens-proto-peek-text">
              {section.text}
            </div>
          );
        }
        if (section.type === "markdown") {
          return (
            <div key={`sec-md-${idx}`} className="lens-proto-peek-section lens-proto-peek-md">
              <TaskDescription text={section.source} />
            </div>
          );
        }
        if (section.type === "fields") {
          return (
            <dl key={`fields-${idx}`} className="lens-proto-peek-section lens-proto-peek-fields">
              {section.rows.map((row, rowIdx) => (
                <div key={`${row.label}-${rowIdx}`} className="lens-proto-peek-field">
                  <dt className="lens-proto-peek-field-label">{row.label}</dt>
                  <dd className="lens-proto-peek-field-value">
                    {row.value.kind === "text" ? (
                      <span>{row.value.text}</span>
                    ) : row.value.kind === "priority" ? (
                      KNOWN_PEEK_PRIORITIES.has(row.value.key) ? (
                        <span className="lens-proto-peek-priority" data-priority-key={row.value.key}>
                          <PriorityGlyph priority={row.value.key as PeekPriorityKey} />
                          <span>{PRIORITY_LABEL[row.value.key as PeekPriorityKey] ?? row.value.key}</span>
                        </span>
                      ) : (
                        <span className="lens-proto-peek-priority-neutral" data-priority-neutral="true">
                          {row.value.key}
                        </span>
                      )
                    ) : row.value.kind === "person" ? (
                      (() => {
                        const fallback = row.value.target.kind === "agent" ? "Agent" : "Person";
                        const rawId = row.value.target.id;
                        const isFallback = !rawId.trim() || isOpaqueInternalId(rawId);
                        return (
                          <PersonChip
                            name={humanDisplayName(rawId, fallback)}
                            agent={!isFallback}
                          />
                        );
                      })()
                    ) : (
                      <span
                        className="lens-refchip lens-proto-peek-ref-chip"
                        data-peek-ref={`${row.value.target.plugin}:${row.value.target.kind}:${row.value.target.id}`}
                      >
                        {humanDisplayName(
                          row.value.target.id,
                          humanizeEnumToken(row.value.target.kind, "Reference"),
                        )}
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          );
        }
        if (section.type === "list") {
          return (
            <ul key={`list-${idx}`} className="lens-proto-peek-section lens-proto-peek-list">
              {section.rows.map((row, rowIdx) => {
                const action = row.actionId ? actionsById.get(row.actionId) : undefined;
                const disabled = Boolean(action?.disabledReason || (row.actionId && runningActionId === row.actionId));
                return (
                  <li key={`${row.label}-${rowIdx}`} className="lens-proto-peek-list-row">
                    {row.actionId && action ? (
                      <button
                        type="button"
                        className="lens-proto-peek-list-btn"
                        disabled={disabled}
                        title={action.disabledReason}
                        onClick={() => onInvoke(row.actionId!)}
                      >
                        <span>{row.label}</span>
                      </button>
                    ) : (
                      <span className="lens-proto-peek-list-label">{row.label}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          );
        }
        return (
          <ol
            key={`${section.type}-${idx}`}
            className="lens-proto-peek-section lens-proto-peek-stream"
            data-peek-stream-type={section.type}
          >
            {section.rows.map((row) => (
              <li key={row.id} className="lens-proto-peek-stream-row" data-stream-row-id={row.id}>
                <span className="lens-proto-peek-stream-text">{row.text}</span>
                {row.at ? <time className="lens-proto-peek-stream-at">{row.at}</time> : null}
              </li>
            ))}
          </ol>
        );
      })}
    </div>
  );
}

function ProtocolViewFrame({
  entry,
  target,
  rawView,
  validated,
  actions,
  expanded,
  onExpand,
  onClose,
  runningActionId,
  actionError,
  onActionClick,
  customBody,
  refreshing = false,
}: {
  entry: RegisteredPeekEntry;
  target: PeekProtocolTarget;
  rawView: PeekView;
  validated: ValidatedPeekView;
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
  runningActionId: string | null;
  actionError: string | null;
  onActionClick: (actionId: string) => void;
  customBody?: ReactNode;
  refreshing?: boolean;
}) {
  const phone = usePhoneLayout();
  const pin = usePeekPin();

  const actionsById = useMemo(() => {
    const map = new Map<string, { label: string; disabledReason?: string }>();
    for (const action of validated.actions) {
      map.set(action.id, {
        label: action.label,
        disabledReason: refreshing ? (action.disabledReason ?? "Refreshing…") : action.disabledReason,
      });
    }
    return map;
  }, [validated, refreshing]);

  const isNexusIdentity =
    entry.pluginId === "lens.nexus" || target.kind === "agent" || target.kind === "channel";
  const projectId = !isNexusIdentity ? validated.theme?.projectId ?? null : null;
  const projectTab = validated.theme?.tab ?? resolvePeekProjectThemeTab(target.kind);
  const pluginThemeAttrs = resolvePeekThemeAttributes(entry, target, rawView);

  const pinButton =
    !phone && pin ? (
      <button
        type="button"
        className="lens-peek-action"
        aria-label={pin.pinned ? "Unpin preview" : "Pin preview"}
        title={pin.pinned ? "Unpin" : "Pin"}
        aria-pressed={pin.pinned}
        onClick={pin.togglePin}
      >
        {pin.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
      </button>
    ) : null;

  const head = (
    <div className="lens-proto-peek-head">
      <div className="lens-proto-peek-bar">
        {validated.header.mark ? (
          <span className="lens-proto-peek-mark">
            <ProtocolIcon name={validated.header.mark} size={14} />
          </span>
        ) : null}
        {validated.header.copyValue ? (
          <CopyPeekRef value={validated.header.copyValue} inline />
        ) : null}
        <StatusBadge
          statusKey={validated.header.statusKey}
          fallbackText={validated.header.statusFallbackText}
        />
        <span className="lens-proto-peek-bar-space" aria-hidden="true" />
        {pinButton}
        <PeekHeaderTools expanded={expanded} onExpand={onExpand} onClose={onClose} />
      </div>
      <div className="lens-proto-peek-title">{validated.header.title}</div>
      {validated.header.subtitle ? (
        <div className="lens-proto-peek-subtitle">{validated.header.subtitle}</div>
      ) : null}
    </div>
  );

  const pluginFooterControls =
    validated.actions.length > 0 ? (
      <span className="lens-proto-peek-actions" role="group" aria-label="Peek actions">
        {validated.actions.map((action) => {
          const disabledReason = refreshing
            ? (action.disabledReason ?? "Refreshing…")
            : action.disabledReason;
          return (
            <button
              key={action.id}
              type="button"
              className="lens-proto-peek-action-btn"
              disabled={Boolean(disabledReason) || runningActionId === action.id}
              title={disabledReason ?? action.label}
              aria-label={action.label}
              data-peek-action-id={action.id}
              onClick={() => onActionClick(action.id)}
            >
              {action.icon ? <ProtocolIcon name={action.icon} size={13} /> : null}
              <span>{action.label}</span>
            </button>
          );
        })}
      </span>
    ) : null;

  const foot = (
    <PeekFoot
      actions={actions}
      expanded={expanded}
      onExpand={onExpand}
      onClose={onClose}
      controls={pluginFooterControls}
    />
  );

  const describedFallback =
    validated.sections.length > 0 ? (
      <DescribedSections
        sections={validated.sections}
        actionsById={actionsById}
        runningActionId={runningActionId}
        onInvoke={onActionClick}
      />
    ) : (
      <div className="lens-proto-peek-unavailable">Preview body unavailable.</div>
    );

  const shell: ReactElement = (
    <PeekShell
      head={head}
      foot={foot}
      className="lens-proto-peek-shell"
      data-peek-protocol="v1"
      data-peek-mode={entry.declaration.mode}
      data-peek-cached={refreshing ? "true" : undefined}
    >
      {actionError ? (
        <div className="lens-proto-peek-error" role="alert">
          {actionError}
        </div>
      ) : null}
      {customBody ?? describedFallback}
    </PeekShell>
  );

  if (projectId) {
    return (
      <ProjectThemeScope projectId={projectId} tab={projectTab}>
        {shell}
      </ProjectThemeScope>
    );
  }
  return <ThemeScope value={pluginThemeAttrs}>{shell}</ThemeScope>;
}

function VisitView({
  entry,
  target,
  cacheKey,
  visit,
  visitSignal,
  actions,
  expanded,
  onExpand,
  onClose,
}: {
  entry: RegisteredPeekEntry;
  target: PeekProtocolTarget;
  cacheKey: string;
  visit: PeekVisit;
  visitSignal: AbortSignal;
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
}) {
  const rawView = useSyncExternalStore(visit.subscribe, visit.read, visit.read);
  const validated = useMemo(() => validatePeekView(rawView), [rawView]);
  const [runningActionId, setRunningActionId] = useState<string | null>(null);
  const runningRef = useRef<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (validated) {
      writeCachedProtocolView(cacheKey, entry, rawView, validated);
    } else {
      protocolPeekCache.delete(cacheKey);
    }
  }, [cacheKey, entry, rawView, validated]);

  const invoke = useCallback(
    async (actionId: string): Promise<void> => {
      if (!validated || !validated.allowedActionIds.has(actionId)) {
        const message = `Action "${actionId}" is not declared for this peek.`;
        setActionError(message);
        throw new Error(message);
      }
      const declared = validated.actions.find((a) => a.id === actionId);
      if (declared?.disabledReason) {
        setActionError(declared.disabledReason);
        return;
      }
      if (runningRef.current === actionId) return;
      runningRef.current = actionId;
      setRunningActionId(actionId);
      setActionError(null);
      try {
        await visit.run(actionId, visitSignal);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setActionError(msg || "Action failed.");
        throw error;
      } finally {
        if (runningRef.current === actionId) {
          runningRef.current = null;
          setRunningActionId(null);
        }
      }
    },
    [validated, visit, visitSignal],
  );

  const handleActionClick = useCallback(
    (actionId: string) => {
      void invoke(actionId).catch(() => undefined);
    },
    [invoke],
  );

  const actionsById = useMemo(() => {
    const map = new Map<string, { label: string; disabledReason?: string }>();
    if (!validated) return map;
    for (const action of validated.actions) {
      map.set(action.id, { label: action.label, disabledReason: action.disabledReason });
    }
    return map;
  }, [validated]);

  if (!validated) {
    return (
      <UnavailableProtocolShell
        title={humanDisplayName(target.id, humanizeEnumToken(target.kind, "Item"))}
        message="Preview data is invalid or unavailable."
        actions={actions}
        expanded={expanded}
        onExpand={onExpand}
        onClose={onClose}
      />
    );
  }

  const CustomBody = entry.declaration.mode === "custom" ? entry.owner.peekProvider.Body : undefined;
  const resetKey = `${entry.key}:${target.id}:${target.nodeId ?? ""}`;
  const describedFallback =
    validated.sections.length > 0 ? (
      <DescribedSections
        sections={validated.sections}
        actionsById={actionsById}
        runningActionId={runningActionId}
        onInvoke={handleActionClick}
      />
    ) : (
      <div className="lens-proto-peek-unavailable">Preview body unavailable.</div>
    );

  return (
    <ProtocolViewFrame
      entry={entry}
      target={target}
      rawView={rawView}
      validated={validated}
      actions={actions}
      expanded={expanded}
      onExpand={onExpand}
      onClose={onClose}
      runningActionId={runningActionId}
      actionError={actionError}
      onActionClick={handleActionClick}
      customBody={
        CustomBody ? (
          <PeekBodyErrorBoundary resetKey={resetKey} fallback={describedFallback}>
            <CustomBody view={rawView} signal={visitSignal} expanded={expanded} invoke={invoke} />
          </PeekBodyErrorBoundary>
        ) : undefined
      }
    />
  );
}

function UnavailableProtocolShell({
  title,
  message,
  actions,
  expanded,
  onExpand,
  onClose,
}: {
  title: string;
  message: string;
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
}) {
  return (
    <ThemeScope value={null}>
      <PeekShell
        className="lens-proto-peek-shell"
        data-peek-protocol="v1"
        data-peek-unavailable="true"
        head={
          <div className="lens-proto-peek-head">
            <div className="lens-proto-peek-bar">
              <span className="lens-proto-peek-title">{title}</span>
              <span className="lens-proto-peek-bar-space" aria-hidden="true" />
              <PeekHeaderTools expanded={expanded} onExpand={onExpand} onClose={onClose} />
            </div>
          </div>
        }
        foot={
          <PeekFoot
            actions={actions}
            expanded={expanded}
            onExpand={onExpand}
            onClose={onClose}
            hideExpand
          />
        }
      >
        <div className="lens-proto-peek-unavailable">{message}</div>
      </PeekShell>
    </ThemeScope>
  );
}

type VisitState =
  | { status: "loading"; gen: number }
  | { status: "ready"; gen: number; cacheKey: string; entry: RegisteredPeekEntry; visit: PeekVisit; signal: AbortSignal }
  | { status: "unavailable"; gen: number; cacheKey: string; reason: string };

export function ProtocolPeekCard({
  target,
  scope,
  actions,
  expanded,
  onExpand,
  onClose,
}: {
  target: PeekProtocolTarget;
  scope: ReferenceScope | null;
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
}) {
  const regRev = useSyncExternalStore(subscribePeekRegistry, peekRegistryRevision, peekRegistryRevision);
  const entry = useMemo(
    () => resolvePeekOwner(target.plugin, target.kind),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target.plugin, target.kind, regRev],
  );

  const cacheKey = entry ? protocolPeekCacheKey(entry, target, scope) : "";
  const [visitState, setVisitState] = useState<VisitState>({ status: "loading", gen: 0 });
  const genRef = useRef(0);

  useEffect(() => {
    const gen = ++genRef.current;
    if (!entry) {
      setVisitState({ status: "unavailable", gen, cacheKey, reason: "Preview provider is unavailable." });
      return;
    }
    const controller = new AbortController();
    let activeVisit: PeekVisit | null = null;
    let disposed = false;

    const disposeOnce = (visit: PeekVisit | null) => {
      if (!visit || disposed) return;
      disposed = true;
      try {
        visit.dispose();
      } catch {
        // Disposal failure must never crash the host frame.
      }
    };

    setVisitState({ status: "loading", gen });
    const effectiveScope = scope ?? EMPTY_SCOPE;
    Promise.resolve()
      .then(() => entry.owner.peekProvider.resolve(target, effectiveScope, controller.signal))
      .then(
        (resolved) => {
          if (controller.signal.aborted || gen !== genRef.current) {
            if (resolved) {
              try {
                resolved.dispose();
              } catch {
                // ignore stale visit disposal error
              }
            }
            return;
          }
          if (!resolved) {
            // Dispatch once: null result ends the visit without secondary lookup.
            protocolPeekCache.delete(cacheKey);
            setVisitState({ status: "unavailable", gen, cacheKey, reason: "Preview unavailable." });
            return;
          }
          activeVisit = resolved;
          setVisitState({ status: "ready", gen, cacheKey, entry, visit: resolved, signal: controller.signal });
        },
        () => {
          if (controller.signal.aborted || gen !== genRef.current) return;
          protocolPeekCache.delete(cacheKey);
          setVisitState({ status: "unavailable", gen, cacheKey, reason: "Preview unavailable." });
        },
      );

    return () => {
      controller.abort();
      disposeOnce(activeVisit);
    };
  }, [cacheKey, entry, target.plugin, target.kind, target.id, target.nodeId, scope]);

  if (!entry) {
    return (
      <UnavailableProtocolShell
        title={humanDisplayName(target.id, humanizeEnumToken(target.kind, "Item"))}
        message="Preview unavailable."
        actions={actions}
        expanded={expanded}
        onExpand={onExpand}
        onClose={onClose}
      />
    );
  }

  if (visitState.status === "loading" || visitState.cacheKey !== cacheKey) {
    const cached = readCachedProtocolView(cacheKey, entry);
    if (cached) {
      return (
        <ProtocolViewFrame
          entry={entry}
          target={target}
          rawView={cached.rawView}
          validated={cached.validated}
          actions={actions}
          expanded={expanded}
          onExpand={onExpand}
          onClose={onClose}
          runningActionId={null}
          actionError={null}
          onActionClick={() => undefined}
          refreshing
        />
      );
    }
    return (
      <ThemeScope value={null}>
        <PeekShell
          className="lens-proto-peek-shell"
          data-peek-protocol="v1"
          data-peek-loading="true"
          head={
            <div className="lens-proto-peek-head">
              <div className="lens-proto-peek-bar">
                <span className="lens-proto-peek-title">{humanDisplayName(target.id, humanizeEnumToken(target.kind, "Item"))}</span>
                <span className="lens-proto-peek-bar-space" aria-hidden="true" />
                <PeekHeaderTools expanded={expanded} onExpand={onExpand} onClose={onClose} />
              </div>
            </div>
          }
        >
          <div className="lens-peek-loading" aria-hidden="true" />
        </PeekShell>
      </ThemeScope>
    );
  }

  if (visitState.status === "unavailable") {
    return (
      <UnavailableProtocolShell
        title={humanDisplayName(target.id, humanizeEnumToken(target.kind, "Item"))}
        message={visitState.reason}
        actions={actions}
        expanded={expanded}
        onExpand={onExpand}
        onClose={onClose}
      />
    );
  }

  return (
    <VisitView
      entry={visitState.entry}
      target={target}
      cacheKey={visitState.cacheKey}
      visit={visitState.visit}
      visitSignal={visitState.signal}
      actions={actions}
      expanded={expanded}
      onExpand={onExpand}
      onClose={onClose}
    />
  );
}

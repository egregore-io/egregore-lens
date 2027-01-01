import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuietLayout } from "@/lib/lensTheme";
import { humanErrorMessage } from "@/lib/humanErrors";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { missingHarnessHint } from "../harnesses";
import { useNexusSnapshot } from "../hooks";
import { isLivePresence, suggestAgentName, type HarnessModel, type LaunchableHarness, type NexusAgentLaunchArgs, type NexusAgentLaunchResult } from "../model";
import { confirmedLateLaunch, type LateLaunch } from "../lateLaunch";
import { checkAfterLaunch, firstChatPrompt, freshAgents, type ChatProject } from "../firstChatLaunch";
import { useLensRuntimeOptional } from "@/runtime";
import { requestProjectsHomeRefresh } from "@/stores/extensions/extensionRuntime";
import type { FirstMessage } from "../firstMessage";
import { NativeModelSwitchOutcomeError, type NexusSessionLaneAuthority, type NexusUi } from "../runtime";
import { isRosterCurrentForAuthority, type NexusSnapshot } from "../store";
import { isRemoteLensClient, sameHarness, signInHostFromUi } from "../accountSignIn";
import { isBridgeOnlyAuthority } from "../bridgeAgents";
import { isLocalGateway } from "./GatewaySettings";
import { AccountSignInDialog } from "./AccountSignIn";
import { formatHarnessLabel } from "./HarnessMark";
import { useProgramInstall } from "../programInstall";
import { FirstChatView } from "./FirstChatView";
import { NewAgentModal } from "./NewAgentModal";
import { AgentSetupCard, type SetupProgram } from "./AgentSetupCard";
import { chosenTools, finishStart, isChanged, NO_SETUP, startParts, type AfterStart, type AgentSetup } from "../agentSetup";
import { chatMentionControl } from "../chatMentions";
import { formatNexusAttachmentBody } from "../chatContract";
import { attachPlainActionError, formatAgentActionError } from "../lifecycleErrors";
import { useSetupTools } from "../setupTools";
import { FirstChatOpening, type OpeningChat } from "./FirstChatOpening";
import { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { handDraftToSession, returnDraftToSession } from "./Conversation";
import { canRetryLimit, launchLimit, type LaunchLimit } from "./firstChatLimit";
import { refusedModel, useFirstModel } from "../harnessModels";
import { announceKeyChange, connectOwed, oweConnect, useOpenCodeKeys } from "../opencodeKeys";
import { createNexusManagerClient } from "../nexusManagerApi";
import { RefusalNotice } from "./RefusalNotice";
import { OpenCodeConnect, type ConnectReason } from "./OpenCodeConnect";
import { refusalText, signInRefusal, type SignInRefusal } from "../signInRefusal";
import { limitText, plainReason, usageLimit, type UsageLimit } from "../usageLimit";
import { errorWithoutKeys } from "../keyText";
import { readRefusal, sayRefusal } from "../refusal";

type Harness = {
  kind: LaunchableHarness;
  installed: boolean;
  launchable: { headed: boolean; headless: boolean };
  signedInState: "signed_in" | "signed_out" | "unknown";
};
/** Launched, but its session is not in the agent list yet. */
type Running = { name: string; sessionId: string; gateway: string; viewer: string | null; first: FirstMessage };
type Attempt = Pick<Running, "name" | "gateway" | "viewer"> & { kind: LaunchableHarness; late?: LateLaunch; refusedBeforeStart?: boolean; after?: AfterStart };
/** A start that was sent. Whatever becomes of this page, its answer belongs to somebody. */
type Flight = Omit<Running, "sessionId"> & {
  kind: LaunchableHarness; viewer: string | null; source: string; intent: string; limited: LaunchLimit | null;
  answer: Promise<NexusAgentLaunchResult>;
  /** What waits for the agent itself. */
  after: AfterStart;
  /** The page that looks after it. */
  page: object;
};
type Early = { gateway?: string | null; generation?: string | null };
/** What a page left behind when it went away. A page that takes its place at once goes on with it. */
type Left = { chat: OpeningChat | null; early: Early | null; flight: Flight | null; at: number };
const left = new WeakMap<NexusUi, Left>();
const viewerOf = (snapshot: NexusSnapshot) => snapshot.status?.localOperatorName ?? null;
type Availability = { checkedAtMs?: number; harnesses: Harness[] } | null;
const legacy: LaunchableHarness[] = ["claude", "codex", "agy", "opencode", "hermes"];

/** `intent` ends with the model: that alone may differ, and only when it was switched after the refusal. */
function sameMessage(refused: string, now: string, switched: boolean) {
  const all = (intent: string) => JSON.stringify((JSON.parse(intent) as unknown[]).slice(0, 6));
  return refused === now || (switched && all(refused) === all(now));
}

function names(snapshot: NexusSnapshot) {
  return [...snapshot.members, ...snapshot.runtimes].flatMap(row => row.name ? [row.name] : []);
}

function offlineReservation(roster: NexusSnapshot, name: string, kind: LaunchableHarness) {
  const matches = (row: { name?: string | null }) => row.name?.toLowerCase() === name.toLowerCase();
  const members = roster.members.filter(matches);
  const member = members[0];
  return members.length === 1 && member?.presence === "offline" &&
    !member.remote && member.agent === kind && !roster.runtimes.some(row =>
      matches(row) || (!!member.agentId && row.agentId === member.agentId) ||
      (!!member.sessionId && row.runtimeId === member.sessionId));
}

/** Which Nexus this is, and as whom: anything read under another one is not shown. */
export function source(snapshot: NexusSnapshot) {
  return JSON.stringify([snapshot.sourceEpoch, snapshot.status?.gatewayUrl, snapshot.status?.sourceGeneration]);
}

/** Only on this computer, for its own operator. */
export function canInstallPrograms({ status }: NexusSnapshot) {
  return !!status?.sourceGeneration && status.writeAuthenticated === true &&
    !isRemoteLensClient() && isLocalGateway(status.gatewayUrl);
}

export function FirstChat({ ui, landing = false, install, onInstall }: {
  ui: NexusUi;
  landing?: boolean;
  /** The person asked for this program elsewhere: get it at once if it is not here. */
  install?: LaunchableHarness;
  /** It was asked for once; the page must not ask again when it is opened again. */
  onInstall?(): void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const key = source(snapshot);
  const projectRuntime = useLensRuntimeOptional()?.projects;
  const [projects, setProjects] = useState<ChatProject[]>([]);
  const [projectId, setProject] = useState("");
  const [role, setRole] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState<Attempt | null>(null);
  const [limit, setLimit] = useState<LaunchLimit | null>(null);
  const [retrySource, setRetrySource] = useState<string | null>(null);
  const [running, setRunning] = useState<Running | null>(null);
  const namedByUser = useRef(false);
  const earlyGreeting = landing && !!window.lensElectron && !isRemoteLensClient();
  const provisionalName = useRef(earlyGreeting);
  const [found] = useState(() => {
    const before = left.get(ui);
    left.delete(ui);
    return before && Date.now() - before.at < 1000 ? before : null;
  });
  const [name, setName] = useState(() => {
    if (found?.flight || found?.chat) return found.flight?.name ?? found.chat!.name;
    if (!earlyGreeting) return "";
    const suggestion = suggestAgentName(names(snapshot));
    return suggestion.charAt(0).toUpperCase() + suggestion.slice(1);
  });
  const [text, setText] = useState(found?.flight?.first.text ?? found?.chat?.text ?? "");
  const [early, hold] = useState<Early | null>(found?.early ?? null);
  const [chosen, setChosen] = useState<LaunchableHarness | null>(found?.flight?.kind ?? null);
  const [discovered, setDiscovered] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState(0);
  const [choices, setChoices] = useState<LaunchableHarness[]>([]);
  const [missing, setMissing] = useState<LaunchableHarness[]>([]);
  const [rows, setRows] = useState<Harness[]>([]);
  const [attempt, retry] = useState(0);
  const [checking, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [problemDetails, setProblemDetails] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<{ source: string; harness: LaunchableHarness; resume?: string; automatic?: boolean } | null>(null);
  const [cancelledLogin, setCancelledLogin] = useState<{ source: string; kind: LaunchableHarness } | null>(null);
  const [choosingAgain, setChoosingAgain] = useState(false);
  const [refusal, setRefusal] = useState<{ kind: LaunchableHarness; why: SignInRefusal } | null>(null);
  const [advanced, setAdvanced] = useState<string | null>(null);
  /** Obsidian Deco has a card for the setup; the other designs have today's window. */
  const deco = useQuietLayout();
  const [card, setCard] = useState<{ openAt?: "project" } | null>(null);
  const [setup, setSetup] = useState<AgentSetup>(NO_SETUP);
  const changeSetup = useCallback((change: Partial<AgentSetup>) => setSetup(old => ({ ...old, ...change })), []);
  /** The skills are looked up, and go with the start, from the moment the card has shown them. */
  const [setupSeen, setSetupSeen] = useState(false);
  /** A program that was picked on the card and is not here yet. */
  const [wantedKind, setWantedKind] = useState<LaunchableHarness | null>(null);
  const [files] = useState(() => new ComposerDraft());
  const attached = useSyncExternalStore(files.subscribe, files.getSnapshot, files.getSnapshot).attachments;
  useEffect(() => {
    if (!projectRuntime || checking) return;
    let disposed = false;
    let timer = 0;
    let tries = 0;
    const load = () => {
      void projectRuntime.list().then(result => {
        if (disposed) return;
        setProjects(old => [...result.projects, ...old.filter(p => !result.projects.some(r => r.id === p.id))]);
      }).catch(err => {
        if (disposed) return;
        const raw = err instanceof Error ? err.message : String(err ?? "");
        const timedOut = isBackendTimeoutError(err) || /timed out/i.test(raw);
        if (timedOut && tries < 2) {
          tries += 1;
          timer = window.setTimeout(load, 2_000);
          return;
        }
        // Background project loading must never greet a new user with a cold-start timeout.
        if (timedOut) return;
        setError(humanErrorMessage(err, "Could not load projects."));
      });
    };
    load();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [projectRuntime, checking]);

  async function createProject(value: string) {
    if (!projectRuntime || creatingRef.current) throw new Error("Project creation is unavailable.");
    creatingRef.current = true;
    setCreating(true);
    try {
      const created = await projectRuntime.create(value);
      setProjects(old => [...old.filter(p => p.id !== created.id), created]);
      setProject(created.id);
      requestProjectsHomeRefresh();
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [checkingPending, setCheckingPending] = useState(false);
  const [opening, setOpening] = useState<OpeningChat | null>(found?.chat ?? null);
  /** Images added to a chat whose start was refused; the next start has them again. */
  const images = useRef<ReturnType<ComposerDraft["takeAttachments"]>>([]);
  const typed = useRef(text);
  typed.current = text;
  // Unbound messages belong to this one launch. Keep them separate from
  // the unsent draft across refusal, late acceptance and explicit retry.
  const held = useRef<OpeningChat | null>(found?.chat ?? null);
  const flying = useRef<Flight | null>(null);
  // An answer longer than the wait is no failed start: the chat goes on as it was until that is known.
  const checkingLate = !!pending?.late && Date.now() < pending.late.deadline;
  const follow = useCallback(async (message: string) => {
    const chat = held.current;
    if (!chat || (error && !busy && !checkingLate)) throw new Error("The chat is not ready to send.");
    held.current = { ...chat, following: [...chat.following, message] };
    setOpening(held.current);
  }, [error, busy, checkingLate]);
  const chooseNext = useCallback((next: HarnessModel) => {
    const chat = held.current;
    if (!chat) return;
    held.current = { ...chat, next: next.id === chat.model?.current?.id ? undefined : next };
    setOpening(held.current);
  }, []);
  const mounted = useRef(false);
  const gateway = snapshot.status?.gatewayUrl;
  /** The program's own computer is another one, or this is a phone. Lens signs in to nothing there. */
  const signInElsewhere = isRemoteLensClient() || !isLocalGateway(gateway);
  const signInHost = useMemo(() => signInElsewhere ? null : signInHostFromUi(ui), [ui, signInElsewhere]);
  const generation = snapshot.status?.sourceGeneration;
  const ready = !!gateway?.trim() && isRosterCurrentForAuthority(snapshot);
  const loading = checking || (ready && discovered !== key);
  const kind = chosen && choices.includes(chosen) ? chosen :
    rows.find(h => h.signedInState === "signed_in")?.kind ??
    rows.find(h => h.signedInState === "unknown")?.kind ?? choices[0] ?? "claude";
  const sameSource = () => !ui.store.replacingPublishedAuthority && source(ui.store.getSnapshot()) === key;
  const current = () => mounted.current && sameSource();
  /** The same Nexus and person as when something was sent there, however often it has renewed itself since. */
  const still = ({ gateway, viewer }: Pick<Flight, "gateway" | "viewer">) => {
    const now = ui.store.getSnapshot();
    return !ui.store.replacingPublishedAuthority && now.status?.gatewayUrl === gateway && (!viewer || !viewerOf(now) || viewerOf(now) === viewer);
  };

  const away = (sent: Pick<Flight, "gateway" | "viewer">) =>
    !ui.store.replacingPublishedAuthority && !!ui.store.getSnapshot().status?.gatewayUrl && !still(sent);
  /** Something was sent to a Nexus, or for a person, that Lens has left since. Say so; what was not sent stays here. */
  function leaveBehind(sent: Pick<Flight, "name" | "gateway" | "viewer">, started: boolean) {
    const chat = held.current;
    const rest = [...chat?.following ?? [], chat?.draft.getSnapshot().text].filter(Boolean).join("\n\n");
    images.current = chat?.draft.takeAttachments(chat.draft.getSnapshot().attachments.map(item => item.id)) ?? [];
    startOver();
    setPending(null);
    setText(rest);
    const sentHost = isBridgeOnlyAuthority(sent.gateway)
      ? "this computer"
      : (() => { try { return new URL(sent.gateway).host || sent.gateway; } catch { return sent.gateway; } })();
    const where = ui.store.getSnapshot().status?.gatewayUrl === sent.gateway ? `for ${sent.viewer}` : `on ${sentHost}`;
    setError(started ? `${sent.name} was started ${where} and answers there.`
      : `Your message went to ${sent.name} ${where}. Look there before you send it again.`);
  }

  const holding = useRef(early);
  holding.current = early;
  useEffect(() => {
    mounted.current = true;
    if (found?.flight) void settle(found.flight);
    return () => {
      mounted.current = false;
      if (held.current?.waiting || flying.current) left.set(ui, { chat: held.current, early: holding.current, flight: flying.current, at: Date.now() });
    };
  }, []);

  useEffect(() => {
    if (flying.current) return;
    const sent = pending ?? running;
    if (sent) {
      if (away(sent)) leaveBehind(sent, !!running);
      return;
    }
    const chat = held.current;
    if (chat && chat.source !== key && !chat.waiting) {
      setSent(false);
      setText([chat.text, ...chat.following, chat.draft.getSnapshot().text].filter(Boolean).join("\n\n"));
      images.current = chat.draft.takeAttachments(chat.draft.getSnapshot().attachments.map(item => item.id));
      held.current = null;
      setOpening(null);
    }
  }, [key]);

  useEffect(() => {
    if (!ready && !earlyGreeting) return;
    if (name) {
      if (!ready || !provisionalName.current) return;
      provisionalName.current = false;
      if (namedByUser.current || !names(snapshot).some(entry => entry.toLowerCase() === name.toLowerCase())) return;
    }
    provisionalName.current = !ready;
    const suggestion = suggestAgentName(names(snapshot));
    setName(suggestion.charAt(0).toUpperCase() + suggestion.slice(1));
  }, [ready, earlyGreeting, name, snapshot]);

  useEffect(() => {
    let cancelled = false;
    setAdvanced(null);
    setLimit(null);
    setRetrySource(null);
    setLogin(null);
    setRefusal(null);
    setSpent(null);
    setCancelledLogin(null);
    setChoosingAgain(false);
    if (!ready) return;
    setLoading(true);
    setProblem(null);
    setProblemDetails(null);
    const discoverDeadline = window.setTimeout(() => {
      if (cancelled) return;
      cancelled = true;
      const snap = ui.store.getSnapshot();
      const reason = "Timed out after 2 minutes while checking installed programs.";
      setProblem(reason);
      setProblemDetails([
        reason,
        snap.status?.gatewayUrl ? `Gateway: ${snap.status.gatewayUrl}` : "",
        snap.localStartupDetails ?? "",
      ].filter(Boolean).join("\n"));
      setDiscovered(key);
      setLoading(false);
    }, 120_000);
    async function discover() {
      const result = typeof ui.readHarnessAvailability === "function"
        ? await ui.readHarnessAvailability<Availability>()
        : await ui.ctx.backend.invoke<Availability>("harness_availability", {});
      if (cancelled) return;
      const available = result === null ? [] : result.harnesses.filter(h =>
        h.installed && (h.launchable.headless || h.launchable.headed));
      const options = result === null ? legacy : available.map(h => h.kind);
      setMissing(result?.harnesses.filter(h => !h.installed && legacy.includes(h.kind) && h.kind !== "hermes").map(h => h.kind) ?? []);
      setRows(available);
      setCheckedAt(result?.checkedAtMs ?? 0);
      setChoices(options);
    }
    // A first local read can race the bridge enrollment even when the
    // roster is ready. Retry discovery once, never a launch or send.
    let discoveryRetry = 0;
    void discover().catch(err => {
      if (cancelled || !window.lensElectron || !isLocalGateway(gateway)) throw err;
      return new Promise<void>((resolve, reject) => {
        discoveryRetry = window.setTimeout(() => {
          if (cancelled || source(ui.store.getSnapshot()) !== key) return resolve();
          discover().then(resolve, reject);
        }, 2100);
      });
    }).catch(err => {
      if (!cancelled) {
        const msg = humanErrorMessage(err, "Could not check installed harnesses.");
        setProblem(msg);
        setProblemDetails(msg);
      }
    }).finally(() => {
      window.clearTimeout(discoverDeadline);
      if (!cancelled) { setDiscovered(key); setLoading(false); }
    });
    return () => { cancelled = true; window.clearTimeout(discoveryRetry); window.clearTimeout(discoverDeadline); };
  }, [ui, ready, attempt, key]);

  // The bundled service can take a while on first boot. Do not extend the
  // window on each discovery update, or overlap refreshes on a slow machine.
  const localStarting = Boolean(snapshot.localStarting && isLocalGateway(gateway));
  const localFirstStart = Boolean(snapshot.localFirstStart && isLocalGateway(gateway));
  const localFailure = isLocalGateway(gateway) ? (snapshot.localFailure ?? null) : null;
  const localOlderDaemon = isLocalGateway(gateway) ? (snapshot.localOlderDaemon ?? null) : null;
  const localIncompatibleStore = isLocalGateway(gateway) ? (snapshot.localIncompatibleStore ?? null) : null;
  const canQuitApp = typeof window !== "undefined" && typeof window.lensElectron?.quitApp === "function";
  const gatewayAuthError =
    snapshot.status?.connected === true &&
    snapshot.status?.writeAuthenticated === false &&
    !localStarting &&
    (/sign in|not logged in|401|unauthorized|authentication/i.test(snapshot.status?.error ?? "") ||
      /sign in|not logged in|401|unauthorized|authentication/i.test(snapshot.errors.members ?? ""))
      ? (snapshot.status?.error && /sign in/i.test(snapshot.status.error)
          ? snapshot.status.error
          : "Sign in to Nexus to continue.")
      : null;
  const localStartingRef = useRef(localStarting);
  localStartingRef.current = localStarting;

  useEffect(() => {
    if (ready) return;
    if (localOlderDaemon) {
      setProblem(null);
      setProblemDetails(localOlderDaemon.details);
      setDiscovered(source(ui.store.getSnapshot()));
      setLoading(false);
      return;
    }
    if (localIncompatibleStore) {
      setProblem(null);
      setProblemDetails(localIncompatibleStore.details);
      setDiscovered(source(ui.store.getSnapshot()));
      setLoading(false);
      return;
    }
    if (localFailure) {
      setProblem(localFailure.reason);
      setProblemDetails(localFailure.details);
      setDiscovered(source(ui.store.getSnapshot()));
      setLoading(false);
      return;
    }
    if (gatewayAuthError) {
      setProblem(gatewayAuthError);
      setProblemDetails([
        gatewayAuthError,
        snapshot.status?.gatewayUrl ? `Gateway: ${snapshot.status.gatewayUrl}` : "",
        snapshot.errors.members ? `Members: ${snapshot.errors.members}` : "",
      ].filter(Boolean).join("\n"));
      setDiscovered(source(ui.store.getSnapshot()));
      setLoading(false);
      return;
    }
    setLoading(true);
    setProblem(null);
    setProblemDetails(null);
    let stopped = false;
    let poll = 0;
    let deadline = 0;
    const startedAt = Date.now();
    const failConnect = () => {
      const targetMs = localStartingRef.current ? 120_000 : 60_000;
      const remaining = startedAt + targetMs - Date.now();
      if (remaining > 0) {
        deadline = window.setTimeout(failConnect, remaining);
        return;
      }
      stopped = true;
      window.clearTimeout(poll);
      const snap = ui.store.getSnapshot();
      const errorLines = Object.entries(snap.errors)
        .filter(([, value]) => Boolean(value))
        .map(([scope, value]) => `${scope}: ${value}`);
      const detailParts = [
        snap.localStartupDetails ?? "",
        snap.status?.gatewayUrl ? `Gateway: ${snap.status.gatewayUrl}` : "",
        ...errorLines,
      ].filter(Boolean);
      const fallbackMessage = "Lens could not connect. Try again.";
      const reason = snap.localFailure?.reason || fallbackMessage;
      setProblem(reason);
      setProblemDetails(detailParts.length > 0 ? detailParts.join("\n") : reason);
      setDiscovered(source(snap));
      setLoading(false);
    };
    deadline = window.setTimeout(failConnect, localStartingRef.current ? 120_000 : 60_000);
    async function refresh() {
      try { await (ui.store.refreshForMount?.() ?? ui.store.refresh()); } catch { /* Retry while the service starts. */ }
      if (!stopped) poll = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => {
      stopped = true;
      window.clearTimeout(poll);
      window.clearTimeout(deadline);
    };
  }, [ui, ready, attempt, localFailure, localOlderDaemon, localIncompatibleStore, gatewayAuthError]);

  const launchSource = {
    expectedGatewayUrl: gateway ?? undefined,
    ...(generation ? { expectedSourceGeneration: generation } : {}),
  };

  const here = (sent: Pick<Flight, "gateway" | "viewer">) => mounted.current && still(sent);

  async function verify(attempt: Attempt, reason: string, auth = false) {
    try {
      const found = await checkAfterLaunch(ui, attempt.name, attempt.gateway);
      if (!here(attempt)) return;
      if (attempt.late && !auth) {
        const late = attempt.late;
        const authority = found && await confirmedLateLaunch(ui, attempt.name, attempt.gateway, late);
        if (!here(attempt)) return;
        if (authority) {
          if (attempt.after) void finishStart(ui, attempt.name, authority, attempt.after);
          await applyNext(attempt, authority);
          if (!here(attempt)) return;
          const original = late.first.text;
          const value = typed.current;
          const unsent = value.trim() === original ? "" :
            value.startsWith(original + "\n\n") ? value.slice(original.length + 2) : value;
          const draft = new ComposerDraft();
          draft.restoreAttachments(images.current);
          openChat({ ...attempt, sessionId: authority.sessionId, first: late.first }, authority, draft, unsent, true);
          images.current = [];
          setPending(null);
          startOver();
          return;
        }
        if (Date.now() < late.deadline || found) {
          setPending(attempt);
          setError(`Lens is checking whether ${attempt.name} started.`);
          return;
        }
      }
      if (auth) {
        setPending(null);
        setError(reason);
      } else if (found) {
        // A rejected executable lookup can leave a reserved name without a session.
        // Do not infer failure from offline presence alone or replace a user's name.
        const roster = ui.store.getSnapshot();
        if (attempt.refusedBeforeStart && offlineReservation(roster, attempt.name, attempt.kind)) {
          setPending(null);
          if (namedByUser.current) {
            setError(`Lens could not start ${attempt.name}. Choose another name.`);
            return;
          }
          const next = suggestAgentName(names(roster));
          setName(next.charAt(0).toUpperCase() + next.slice(1));
          setRetrySource(key);
          setError(`Lens could not start ${attempt.name}.`);
          return;
        }
        setPending(attempt);
        setError(`${attempt.name} now exists, but Lens could not confirm the chat.`);
      } else {
        setPending(null);
        setRetrySource(key);
        setError(/different agent name/i.test(reason) ? "Choose another agent name." : `Lens could not start ${attempt.name}.${reason && " " + reason}`);
      }
    } catch {
      if (!here(attempt)) return;
      setPending(attempt);
      setError(`Lens could not check whether ${attempt.name} started.`);
    }
  }

  /** The launched session itself, by id and on the Gateway it was launched on. Never by name. */
  function exactly(agent: Running): NexusSessionLaneAuthority | null {
    const now = ui.store.getSnapshot();
    if (now.status?.gatewayUrl !== agent.gateway) return null;
    const agentId = now.members.find(row => row.sessionId === agent.sessionId)?.agentId;
    return agentId ? { agentId, sessionId: agent.sessionId, gatewayUrl: agent.gateway } : null;
  }

  function openChat(agent: Running, authority: NexusSessionLaneAuthority, draft: ComposerDraft, unsent: string, focus: boolean, gathered = false) {
    ui.rememberFirstMessage(agent.name, authority, agent.first);
    const chat = held.current;
    handDraftToSession(ui, authority, chat ? chat.draft.getSnapshot().text : unsent,
      chat?.draft ?? draft, focus, (gathered || !!chat) && mounted.current,
      // The picker says the same until the session has named its model.
      { program: chat?.next?.name ?? chat?.model?.current?.name ?? "Default model", when: agent.first.when });
    // The chat takes this page's place as it stands, so nothing beside it may move it.
    if (mounted.current) ui.openAgentSession(agent.name, authority);
    held.current = null;
    if (chat?.following.length) void deliverFollowing(agent, authority, chat.following);
  }

  async function deliverFollowing(agent: Running, authority: NexusSessionLaneAuthority, messages: readonly string[]) {
    const lane = ui.sessionLaneKey(agent.name, authority);
    for (const [index, message] of messages.entries()) {
      const clientMessageId = ui.createSessionMessageId(agent.name);
      try {
        if (!still(agent)) throw new Error("The connection changed.");
        await ui.send("session", agent.name, message, { clientMessageId, sessionAuthority: authority });
      } catch {
        // A message already projected into the session has its own Retry.
        if (!ui.sessionOutgoing.hasProjected(lane, clientMessageId)) {
          // Do not let the tail overtake a message that never left.
          returnDraftToSession(ui, authority, messages.slice(index).join("\n\n"), "");
          break;
        }
      }
    }
  }

  /** Puts the session on the model chosen while its first answer ran. The chat itself
   * says how that ended; it opens even when a program takes long over it. */
  async function applyNext(agent: Pick<Running, "name">, authority: NexusSessionLaneAuthority) {
    const next = held.current?.next;
    if (!next) return;
    const apply = async () => {
      const { acpCatalog, catalog } = await ui.refreshSessionModelCatalog(agent.name, authority);
      const choice = acpCatalog?.choices.find(row => row.id === next.id || row.resolvedModelId === next.id);
      if (choice) return ui.configureSessionModel(agent.name, choice, undefined, authority);
      if (!catalog?.models?.some(row => row.id === next.id) ||
          !ui.setDesiredSessionModel(agent.name, { catalogRevision: catalog.catalogRevision, modelId: next.id }, authority)) {
        throw new Error(`${agent.name} does not offer ${next.name}. It stays on the model it has.`);
      }
    };
    await Promise.race([
      apply().catch(err => { if (!(err instanceof NativeModelSwitchOutcomeError)) ui.ctx.fail("nexus.session_model", err); }),
      new Promise(done => window.setTimeout(done, 5000)),
    ]);
  }

  /** This page may stay behind the chat: leave it ready for the next one. */
  function startOver() {
    held.current = null;
    setOpening(null);
    setLimit(null);
    setRunning(null);
    setError(null);
    setText("");
    namedByUser.current = false;
    setName("");
    setRole(null);
    setSent(false);
    setSetup(NO_SETUP);
    setSetupSeen(false);
    for (const file of files.getSnapshot().attachments) files.removeAttachment(file.id);
  }

  function keepHere(agent: Running) {
    setRunning(agent);
    setError("Lens could not open the chat yet.");
  }

  async function findRunning(agent: Running) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      await freshAgents(ui, agent.gateway);
      const authority = here(agent) ? exactly(agent) : null;
      if (!authority) return keepHere(agent);
      await applyNext(agent, authority);
      if (!here(agent)) return;
      const draft = new ComposerDraft();
      draft.restoreAttachments(images.current);
      images.current = [];
      openChat(agent, authority, draft, typed.current, true);
      startOver();
    } catch {
      keepHere(agent);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const limited = limit?.source === key && limit.kind === kind && limit.name === name.trim() ? limit : null;
  const selected = rows.find(h => h.kind === kind);
  // Legacy Gateways lack discovery but support an explicit ACP request.
  const runs = selected?.launchable ?? { headed: true, headless: true };
  const headless = runs.headless && !(runs.headed && setup.terminal);
  const retryLogin = cancelledLogin?.source === key && cancelledLogin.kind === kind;
  const [signIns, setSignIns] = useState<Partial<Record<LaunchableHarness, number>>>({});
  const model = useFirstModel(ui, kind, key, snapshot.status?.launchModelAvailable === true && ready && !loading && !problem && choices.includes(kind),
    signIns[kind] ?? 0);
  const [owed, setOwed] = useState(connectOwed);
  // Lens has just installed OpenCode, and the page waits for how to use it.
  // Asked for after a refusal: this visit only, and also when OpenCode has a key already.
  const [asking, setAsking] = useState<{ source: string; why: ConnectReason } | null>(null);
  const reason = asking?.source === key ? asking.why : null;
  const connecting = (!!reason || (!!owed && owed === gateway)) && ready && !loading && !problem && !opening && !isRemoteLensClient() &&
    kind === "opencode" && choices.includes(kind) && snapshot.status?.launchModelAvailable === true;
  const keys = useOpenCodeKeys(ui.ctx.backend, key, kind === "opencode" && (connecting || !!model), connecting ? 5 : 0);
  /** Whether Nexus can sign in to OpenCode with a page or a code. A terminal is not offered here. */
  const [accountSignIn, setAccountSignIn] = useState<boolean>();
  const refused = refusal?.kind === kind ? refusal.why : null;
  /** The provider takes no more for now. */
  const [spent, setSpent] = useState<{ kind: LaunchableHarness } & UsageLimit | null>(null);
  const full = spent?.kind === kind ? spent : null;
  /** The model was changed after the refusal; the message is still the same one. */
  const switched = useRef(false);
  const canAddKey = kind === "opencode" && keys.state === "ready";
  const checkAccount = connecting || (canAddKey && !!refused);
  useEffect(() => {
    if (!checkAccount) return;
    let stopped = false;
    void createNexusManagerClient(ui.ctx.backend).loginHarnesses().then(({ harnesses }) => harnesses.some(row =>
      sameHarness(row.harness, "opencode") && row.modes.some(mode => mode === "browser" || mode === "device_code")), () => false)
      .then(can => { if (!stopped) setAccountSignIn(can); });
    return () => { stopped = true; };
  }, [ui, checkAccount]);
  function connected() {
    oweConnect(null);
    setOwed(null);
    setAsking(null);
    setRefusal(null);
    setSpent(null);
    refusedSend.current = null;
    switched.current = false;
    refusedAgent.current = null;
    setChosen("opencode");
  }
  // Nothing to ask: an older Nexus, no permission, or OpenCode was used here before.
  const nothingToAsk = connecting && !reason && keys.state !== "reading" && (keys.state !== "ready" || keys.connected);
  const asked = useRef(false);
  useEffect(() => {
    if (!connecting) asked.current = false;
    else if (keys.state === "ready" && !keys.connected) asked.current = true;
    else if (nothingToAsk && !asked.current) connected();
  });
  const needsLogin = retryLogin || (!!refused && refused !== "no_credit") || !!model?.current?.requiresSignIn || (kind !== "opencode" && selected?.signedInState === "signed_out");
  const offerLogin = needsLogin || selected?.signedInState === "signed_out" || model?.list.status === "sign_in_required";

  const project = projects.find(p => p.id === projectId);

  const setupTools = useSetupTools(ui, setupSeen && ready && !loading && choices.includes(kind)
    ? { source: key, kind, project: project?.name ?? "", folder: setup.folder.trim() } : null);
  const tools = chosenTools(setupTools, setup, projectId, role);
  const start = startParts(setup, tools);
  const message = formatNexusAttachmentBody(text.trim(), attached);

  const intent = JSON.stringify([key, kind, name, projectId, role, setup === NO_SETUP && !attached.length ? text : [text, setup, attached.map(item => item.path)], model?.launch]);
  const refusedAgent = useRef<string | null>(null);
  const refusedSend = useRef<string | null>(null);
  const liveIntent = useRef(intent);
  liveIntent.current = intent;
  /** Puts what was written in the opened chat back into the page's box, as one message to edit. */
  function giveBack() {
    switched.current = false;
    const chat = held.current;
    if (!chat) return;
    if (chat.next) model?.choose({ model: chat.next.id });
    setText([text, ...chat.following, chat.draft.getSnapshot().text].filter(Boolean).join("\n\n"));
    images.current = chat.draft.takeAttachments(chat.draft.getSnapshot().attachments.map(item => item.id));
    held.current = null;
    setOpening(null);
    // An older Nexus keeps the name of the agent it refused. Nobody chose it, so take another.
    if (!namedByUser.current && names(ui.store.getSnapshot()).some(entry => entry.toLowerCase() === name.trim().toLowerCase())) setName("");
  }

  function addKey() {
    giveBack();
    setLimit(null);
    setError(null);
    setAsking({ source: key, why: refused ?? (full ? "free_limit" : "sign_in") });
  }

  /** Sends the refused message again. A chat that stays open must have sent it or say why not. */
  async function sendAgain() {
    if (!await send(true) && mounted.current && !pending && !running) giveBack();
  }

  /** False: nothing was sent, and nothing was said about it. */
  async function send(signedIn = false, mayBeEmpty = false): Promise<boolean> {
    if (sent || pending || running || creatingRef.current || sending.current || loading || (!message && !mayBeEmpty) || !choices.includes(kind) || problem) return false;
    if (!signedIn && headless && needsLogin && (canAddKey || signInHost)) {
      if (canAddKey) addKey();
      else setLogin({ source: key, harness: kind, resume: intent });
      return true;
    }
    let clean = name.trim();
    let keepsName = false;
    if (signedIn && gateway && refusedSend.current && sameMessage(refusedSend.current, intent, switched.current)) {
      refusedSend.current = null;
      switched.current = false;
      sending.current = true;
      setBusy(true);
      try {
        const roster = await freshAgents(ui, gateway);
        if (!current() || liveIntent.current !== intent) return false;
        const matches = (row: {name?: string | null}) => row.name?.toLowerCase() === clean.toLowerCase();
        const members = roster.members.filter(matches);
        if (members.length || roster.runtimes.some(matches)) {
          const member = members[0];
          // A revived session can change its session ID. Require the durable
          // identity observed after refusal and use the fresh session only.
          if (members.length === 1 && member?.agentId && member.agentId === refusedAgent.current
              && member.sessionId && !member.remote && member.agent === kind && isLivePresence(member.presence)) {
            const chat = held.current;
            const draft = chat?.draft ?? new ComposerDraft();
            if (!chat) draft.restoreAttachments(images.current);
            const authority = { gatewayUrl: gateway, agentId: member.agentId, sessionId: member.sessionId };
            const unsent = [text, ...(chat?.following ?? []), draft.getSnapshot().text].filter(Boolean).join("\n\n");
            handDraftToSession(ui, authority, unsent, draft, true);
            ui.openAgentSession(member.name, authority);
            images.current = [];
            startOver();
            return true;
          }
          // An older Nexus keeps the agent it could not start. Unless a sign-in stands between, that very one is asked again.
          const same = !refused && offlineReservation(roster, clean, kind) && members[0]?.agentId === refusedAgent.current;
          if (!same && (!offlineReservation(roster, clean, kind) || namedByUser.current)) {
            setError(refused || full ? `${clean} is still in the list from the first try, so please choose another name.`
              : `You are signed in. ${clean} is still in the list from the first try, so please choose another name.`);
            return true;
          }
          if (same) keepsName = true;
          else {
            const suggestion = suggestAgentName(names(roster));
            clean = suggestion.charAt(0).toUpperCase() + suggestion.slice(1);
            setName(clean);
          }
        }
      } catch {
        if (current()) {
          setPending({ name: clean, gateway, kind, viewer: viewerOf(snapshot) });
          setError("Check the agent list before sending again.");
        }
        return true;
      } finally {
        sending.current = false;
        setBusy(false);
      }
    }
    const latest = ui.store.getSnapshot();
    if (!ready || !gateway || !current() || !isRosterCurrentForAuthority(latest) || latest.status?.writeAuthenticated === false) {
      setError("Reconnect to Nexus with permission to launch agents.");
      return true;
    }
    if (!clean || clean.length > 24) {
      setError("Choose a name of 1 to 24 characters.");
      return true;
    }
    if (!limited && !keepsName && names(latest).some(entry => entry.toLowerCase() === clean.toLowerCase())) {
      setError("That name is taken. Choose another name.");
      return true;
    }
    refusedSend.current = null;
    refusedAgent.current = null;
    switched.current = false;
    setRefusal(null);
    setSpent(null);
    sending.current = true;
    setBusy(true);
    setRetrySource(null);
    setError(null);
    // Without a message there is no chat to show yet; the agent opens when it runs.
    if (ui.ctx.chatPlane && message) {
      held.current = openedChat(clean);
      setOpening(held.current);
      setCard(null);
    }
    let prompt: Awaited<ReturnType<typeof firstChatPrompt>>;
    try {
      prompt = await firstChatPrompt(project, role, message, start.skills);
      if (!current() || !isRosterCurrentForAuthority(ui.store.getSnapshot())) throw new Error("Nexus changed before your message was sent. Send it again.");
      if (limited) {
        // A name can be reassigned while the rate-limit message is on screen.
        const roster = await freshAgents(ui, gateway);
        if (!current() || !canRetryLimit(roster, limited)) {
          throw new Error("Lens could not verify this agent. Check its name before trying again.");
        }
      }
    } catch (err) {
      sending.current = false;
      setBusy(false);
      const plain = humanErrorMessage(err, "");
      const formatted = formatAgentActionError({
        action: "start",
        agentName: clean || undefined,
        error: err,
      });
      const isOwnMessage =
        plain.startsWith("Lens could not verify this agent") ||
        plain.startsWith("Nexus changed before your message was sent");
      setError(isOwnMessage ? plain : formatted.message);
      ui.ctx.fail(
        "nexus.agent_launch",
        attachPlainActionError(err, isOwnMessage ? { ...formatted, message: plain } : formatted),
      );
      return true;
    }
    setLimit(null);
    const returnWhenStarting =
      headless && latest.status?.returnWhenStartingAvailable === true;
    await settle({
      name: clean, kind, gateway, viewer: viewerOf(latest), source: key, intent, limited, page: mounted,
      first: { prompt: prompt.initialPrompt, text: message, when: held.current?.when ?? Date.now() },
      after: start.after,
      answer: (typeof ui.launchAgent === "function"
        ? ui.launchAgent({
            kind, name: clean, ...launchSource,
            ...(headless && { headless: true }),
            ...(returnWhenStarting && { returnWhenStarting: true }),
            ...model?.launch,
            ...start.args,
            ...prompt,
          } satisfies NexusAgentLaunchArgs)
        : ui.ctx.backend.invoke<NexusAgentLaunchResult>("agent_launch", {
            kind, name: clean, ...launchSource,
            ...(headless && { headless: true }),
            ...(returnWhenStarting && { returnWhenStarting: true }),
            ...model?.launch,
            ...start.args,
            ...prompt,
          } satisfies NexusAgentLaunchArgs)),
    });
    return true;
  }

  /** The message as the first one of an open chat. */
  function openedChat(name: string, waiting?: true): OpeningChat {
    const before = held.current;
    const draft = before?.draft ?? new ComposerDraft();
    if (!before) draft.restoreAttachments(images.current);
    images.current = [];
    return {
      name, source: key, text: text.trim(), when: before?.waiting ? before.when : Date.now(), draft, waiting,
      program: formatHarnessLabel(kind) ?? kind, project: project?.name ?? null,
      following: before?.following ?? [], model, noModels, next: before?.next,
    };
  }

  /** The refused message goes to this model. */
  function switchModel(next: HarnessModel) {
    model?.choose({ model: next.id });
    switched.current = true;
    if (!held.current) return;
    held.current = { ...held.current, next: undefined };
    setOpening(held.current);
  }

  /** Until the programs are known, the message waits in the chat it will open. */
  function holdMessage() {
    hold({ gateway, generation });
    const found = Object.values(presence);
    if (!ui.ctx.chatPlane || !preparing || !name || (found.length && found.every(there => there === false)) ||
        (pick && presence[pick.kind] === false)) return;
    held.current = openedChat(name.trim(), true);
    setOpening(held.current);
  }

  /** The agent's own session, once the list has it: a Nexus that is renewing itself shows it a moment later. */
  async function arrived(agent: Running, from: string) {
    for (let tries = 0; ; tries++) {
      const renewed = () => ui.store.replacingPublishedAuthority || source(ui.store.getSnapshot()) !== from;
      await ui.store.refresh().catch(err => { if (!renewed() || tries >= 20) throw err; });
      const authority = exactly(agent);
      if (authority || !renewed() || away(agent) || tries >= 20) return authority;
      await new Promise(done => window.setTimeout(done, 500));
    }
  }

  /** Looks after a start that was sent, until the person has its chat or knows what became of it. */
  async function settle(flight: Flight) {
    // A page that took this one's place goes on with it instead.
    const mine = () => flight.page === mounted;
    flight.page = mounted;
    flying.current = flight;
    sending.current = true;
    setBusy(true);
    const { name: clean, gateway, viewer, limited } = flight;
    let launched: Running | null = null;
    try {
      const result = await flight.answer;
      if (!mine()) return;
      launched = { name: result.name, sessionId: result.sessionId, gateway, viewer, first: flight.first };
      setSent(true);
      if (!held.current) setText("");
      let authority: NexusSessionLaneAuthority | null;
      if (result.state === "starting" && result.agentId && result.sessionId) {
        ui.store.seedStartingMember?.({
          name: result.name,
          agentId: result.agentId,
          sessionId: result.sessionId,
          agent: flight.kind,
          project: project?.name ?? null,
          role: role ?? null,
          gatewayUrl: gateway,
        });
        authority = { agentId: result.agentId, sessionId: result.sessionId, gatewayUrl: gateway };
        void ui.store.refresh().catch(() => {});
        void finishStart(ui, launched.name, authority, flight.after);
      } else {
        authority = await arrived(launched, flight.source).finally(() =>
          void finishStart(ui, launched!.name, exactly(launched!), flight.after));
      }
      if (!mine()) return;
      if (away(launched)) return leaveBehind(launched, true);
      if (!held.current) {
        // Someone who left this page keeps what they wrote in the agent's chat; it does not open by itself.
        if (!mounted.current) throw new Error("Nexus changed while the agent started.");
        if (authority) ui.openAgentSession(launched.name, authority);
        else ui.openAgentSession(launched.name);
        setCard(null);
        if (!flight.first.text) startOver();
        return;
      }
      if (!authority) return keepHere(launched);
      await applyNext(launched, authority);
      if (!mine()) return;
      openChat(launched, authority, held.current.draft, "", !!document.activeElement?.matches(".nx-first-chat textarea"), true);
      window.setTimeout(() => { if (mounted.current) startOver(); }, 1000);
    } catch (err) {
      if (!mine()) return;
      for (let tries = 0; !launched && !still(flight) && !away(flight) && tries < 20; tries++) {
        await new Promise(done => window.setTimeout(done, 500));
      }
      if (!mine()) return;
      if (!launched && away(flight)) return leaveBehind(flight, false);
      const kind = flight.kind;
      const reason = missingHarnessHint(err, kind) ?? humanErrorMessage(err, "Could not launch agent.");
      if (launched) keepHere(launched);
      else {
        const raw = err instanceof Error ? err.message : "";
        const stop = usageLimit(raw, !!model?.current?.free);
        const refusal = launchLimit(err, key, clean, kind, limited, !!model?.current?.free);
        if (stop && here(flight)) {
          setSpent({ kind, ...stop });
          // What was chosen for the next message is what this one goes to now.
          const next = held.current?.next;
          if (next) switchModel(next);
        }
        if (refusal && here(flight)) {
          setLimit(refusal);
          setError(refusal.message);
          // The next explicit retry checks the fresh roster again before sending.
          await ui.store.refresh().catch(() => {});
          return;
        }
        const half = refusedModel(err);
        if (half && here(flight)) {
          // Refused before anything started: the message is back in the box, the name is free.
          setError(half === "model"
            ? `${formatHarnessLabel(kind)} does not take ${model?.current?.name ?? "this model"} right now. Choose another model.`
            : `${model?.current?.name ?? "This model"} does not take this effort. Choose another one.`);
          await ui.store.refresh().catch(() => {});
          return;
        }
        const why = stop ? null : signInRefusal(raw) ?? signInRefusal(reason);
        const read = readRefusal(raw);
        const cutOff = !stop && !why && read.kind === "no-connection";
        const auth = why !== null || stop !== null || cutOff;
        const timedOut = !stop && /timed? out|timeout/i.test(reason) ||
          // The answer was lost on its way. Only a connection that never came about proves that nothing was sent.
          (/gateway unreachable/i.test(raw) && !/attempts failed|refused/i.test(raw));
        const message = why ? refusalText(why, formatHarnessLabel(kind) ?? kind, "start", canAddKey)
          : stop ? limitText(stop, kind)
            : cutOff ? sayRefusal(read, { program: kind, name: clean })
              : plainReason(/operator action required/i.test(raw) ? raw : reason);
        const refusedBeforeStart = !timedOut && err instanceof Error &&
          /executable was not found on PATH|manifest\.json does not match the running Nexus binary/i.test(err.message);
        const late = timedOut && !auth ? { kind, source: key, deadline: Date.now() + 90_000, first: flight.first } : undefined;
        const attempt = { name: clean, gateway, viewer, kind, refusedBeforeStart, late, after: flight.after };
        if (late) {
          // Only check for acceptance. Never repeat an uncertain launch.
          setPending(attempt);
          setError(`Lens is checking whether ${clean} started.`);
        } else await verify(attempt, message, auth);
        if (here(flight) && auth) {
          if (why) setRefusal({ kind, why });
          // Only the explicit Send may continue. Never send an edited or merged draft.
          if (headless && !timedOut && !/setup/i.test(reason)) {
            refusedSend.current = flight.intent;
            const candidates = ui.store.getSnapshot().members.filter(row =>
              row.name.toLowerCase() === clean.toLowerCase() && row.agent === kind && !row.remote);
            refusedAgent.current = candidates.length === 1 ? candidates[0]?.agentId ?? null : null;
          }
        }
      }
      const cleanErr = errorWithoutKeys(err);
      const formatted = formatAgentActionError({
        action: "start",
        agentName: clean || undefined,
        error: cleanErr,
      });
      ui.ctx.fail(
        launched ? "nexus.open_agent_session" : "nexus.agent_launch",
        attachPlainActionError(cleanErr, formatted),
      );
    } finally {
      if (mine()) {
        flying.current = null;
        if (left.get(ui)?.flight === flight) left.delete(ui);
        sending.current = false;
        setBusy(false);
      }
    }
  }

  async function checkPending(attempt: Attempt) {
    if (sending.current || !here(attempt)) return;
    sending.current = true;
    setCheckingPending(true);
    try { await verify(attempt, ""); }
    finally {
      sending.current = false;
      setCheckingPending(false);
    }
  }

  useEffect(() => {
    if (!pending?.late || !ready || !here(pending)) return;
    let cancelled = false;
    let timer = 0;
    async function poll(attempt: Attempt) {
      await checkPending(attempt);
      if (!cancelled && here(attempt) && attempt.late && Date.now() < attempt.late.deadline) {
        timer = window.setTimeout(() => void poll(attempt), 1500);
      }
    }
    void poll(pending);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [pending, key, ready]);

  const [presence, setPresence] = useState<Record<string, boolean | null>>({});
  const [pick, setPick] = useState<{ kind: LaunchableHarness; rechecked?: boolean; gateway?: string | null; generation?: string | null } | null>(null);
  const picking = !isRemoteLensClient() && isLocalGateway(gateway) && !!window.lensElectron?.firstPrograms;
  useEffect(() => {
    if (!picking || discovered) return;
    let cancelled = false;
    void window.lensElectron?.firstPrograms?.().then(result => {
      if (!cancelled && result) setPresence(result);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [picking, discovered]);
  const canInstall = canInstallPrograms(snapshot);
  const wanted = useRef(install);
  useEffect(() => {
    if (!wanted.current || !ready || loading || problem || !canInstall) return;
    const kind = wanted.current;
    wanted.current = undefined;
    onInstall?.();
    if (choices.includes(kind)) setChosen(kind);
    else setPick({ kind, gateway, generation, rechecked: true });
  }, [ready, loading, problem, canInstall, choices, gateway, generation]);
  // Presence is a hint only. Hold an early choice until the same local
  // authority can distinguish an existing program from an installation.
  const needsInstall = !!pick && !choices.includes(pick.kind);
  const confirmed = discovered === key && !problem;
  const verifyPick = confirmed && pick && !pick.rechecked && needsInstall && presence[pick.kind] === true;
  // Nexus caches this probe for five seconds. Only a contradiction needs
  // another read. Keep the selection editable until the cached answer expires.
  useEffect(() => {
    if (!verifyPick || !pick || !ready || loading || !generation) return;
    const timer = window.setTimeout(() => {
      if (!current()) return;
      setPick({ ...pick, rechecked: true });
      setLoading(true);
      retry(n => n + 1);
    }, Math.max(0, Math.min(5000, checkedAt + 5000 - Date.now())));
    return () => window.clearTimeout(timer);
  }, [verifyPick, pick, ready, loading, generation, checkedAt, key]);
  const installer = useProgramInstall(ui, ready && !loading && !problem && !verifyPick && (!choices.length || needsInstall || choosingAgain));
  useEffect(() => {
    if (installer.job) setChoosingAgain(false);
  }, [installer.job]);
  const firstPaint = !discovered && !installer.remote && isLocalGateway(gateway);
  const preparing = firstPaint && loading;
  const remoteReady = installer.remote && installer.job?.state === "ready";
  useEffect(() => {
    if (remoteReady) retry(n => n + 1);
  }, [remoteReady]);
  const [probe, checkAgain] = useState(0);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const completed = !installer.remote && installer.job?.state === "ready" ? installer.job : null;
  const afterInstall = useRef<{ source: string; kind: LaunchableHarness; text: string; queued: boolean; installedHere?: boolean } | null>(null);
  const canSignInHere = () => {
    const latest = ui.store.getSnapshot();
    return sameSource() && !isRemoteLensClient() && !!gateway && isLocalGateway(gateway)
      && !!generation && latest.status?.writeAuthenticated === true && isRosterCurrentForAuthority(latest);
  };
  // Readiness may precede the availability cache. The job owns the editable
  // message until this source actually reports the program as launchable.
  useEffect(() => {
    setUnconfirmed(false);
    const target = installer.watching ?? completed?.kind;
    if (!ready || loading || !target) return;
    let cancelled = false;
    let timer = 0;
    let reads = 0;
    async function confirm() {
      const result = await (
        typeof ui.readHarnessAvailability === "function"
          ? ui.readHarnessAvailability<Availability>()
          : ui.ctx.backend.invoke<Availability>("harness_availability", {})
      ).catch(() => null);
      if (cancelled || !current()) return;
      const available = result?.harnesses.filter(h => h.installed && (h.launchable.headless || h.launchable.headed)) ?? [];
      if (!available.some(h => h.kind === target)) {
        if (installer.watching || ++reads < 11) timer = window.setTimeout(confirm, installer.watching ? 2000 : 1000);
        else setUnconfirmed(true);
        return;
      }
      const message = installer.watching
        ? { kind: installer.watching, text: installer.text, queued: installer.queued, installedHere: true }
        : installer.consumeReady();
      if (installer.watching) installer.acceptDetected?.();
      if (!message) return;
      setMissing(result?.harnesses.filter(h => !h.installed && legacy.includes(h.kind) && h.kind !== "hermes").map(h => h.kind) ?? []);
      setRows(available);
      setChoices(available.map(h => h.kind));
      setChosen(message.kind);
      setText(message.text);
      setProblem(null);
      afterInstall.current = { ...message, source: key };
      // A Nexus without model lists has no keys either, and must not ask after an update.
      if (message.installedHere && message.kind === "opencode" && gateway && snapshot.status?.launchModelAvailable) {
        oweConnect(gateway);
        setOwed(gateway);
      }
    }
    void confirm();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [ready, loading, key, completed?.jobId, completed?.kind, installer.consumeReady, installer.watching, installer.watching && installer.text, installer.watching && installer.queued, probe]);
  const pendingInventory = needsInstall && !installer.job && !installer.error &&
    !installer.unsupported && (verifyPick || loading || installer.available === undefined);
  const installation = !pendingInventory && !remoteReady && (!opening || opening.waiting) && ready &&
    (installer.job || (!problem && !loading && (!choices.length || needsInstall || choosingAgain || installer.unsupported || installer.busy || installer.error)))
    ? completed ? {
      ...installer,
      retryAvailability: unconfirmed ? () => checkAgain(n => n + 1) : undefined,
    } : installer : undefined;
  const waitingForChoice = !!installation && !installation.job && !installation.remote &&
    (landing || choosingAgain || (!choices.length && installer.available !== false && !installer.unsupported));
  useEffect(() => {
    // The page has something to ask after all, or the message may not leave by itself.
    if (opening?.waiting && (!early || problem || pendingInventory || installation || (ready && !loading && !choices.length))) {
      giveBack();
      return;
    }
    if (pick) {
      if ((!picking && !canInstall) || problem || installer.remote || (pick.gateway && pick.gateway !== gateway) ||
          (pick.generation && pick.generation !== generation)) {
        setPick(null);
        hold(null);
        return;
      }
      if (loading || !ready || !current()) return;
      if (!needsInstall) {
        setChosen(pick.kind);
        setPick(null);
        return;
      }
      if (!generation || installer.job || installer.unsupported || installer.error) {
        setPick(null);
        hold(null);
        return;
      }
      if (verifyPick || installer.available === undefined || installer.busy) return;
      if (!canSignInHere() || !installer.harnesses.some(h => h.kind === pick.kind)) {
        setPick(null);
        hold(null);
        setError("Lens cannot set up this program here.");
        return;
      }
      setPick(null);
      installer.start(pick.kind);
    }
    if (!installation && !loading && !installer.job && !installer.remote && installer.text && choices.length && current()) {
      // A cancelled install may return to a different, already installed program.
      setText(installer.text);
      installer.setText("");
      hold(null);
      return;
    }
    if (!early && !text) return;
    if (early && (problem || !isLocalGateway(gateway) || installer.remote ||
        (early.gateway && early.gateway !== gateway) || (early.generation && early.generation !== generation))) {
      hold(null);
      if (!problem) setError("Nexus changed before your message was sent. Send it again.");
      return;
    }
    if (loading || !ready || !current()) return;
    if (installation && !installation.remote && !installation.text && text && (landing || choosingAgain || !choices.length || needsInstall || installation.job) && generation) {
      installation.setText(text);
      if (early) installation.queue();
      hold(null);
      setText("");
      return;
    }
    if (!early || !name || installation || !choices.length) return;
    hold(null);
    if (selected && (generation || (chosen === kind && early.gateway === gateway)) && !login) void send();
  });

  useEffect(() => {
    const message = afterInstall.current;
    // A message sent during the installation leaves after the question, on the model it brought.
    if (!message || loading || installation || connecting || model?.settling) return;
    afterInstall.current = null;
    if (message.source !== key || message.text !== text || message.kind !== kind ||
        problem || !ready || !selected || !name || !current()) return;
    if (message.installedHere && selected.signedInState !== "signed_in" &&
        (kind === "claude" || kind === "codex" || kind === "agy")) {
      if (signInHost && canSignInHere()) {
        setLogin({ source: key, harness: kind, automatic: true, resume: message.queued ? intent : undefined });
      }
      return;
    }
    if (message.queued && !needsLogin) void send();
  });

  const program = formatHarnessLabel(kind) ?? kind;
  const noModels = loading || !ready ? "Lens is still finding out what is on this computer."
    : !choices.includes(kind) || installation || pendingInventory ? "Choose a program first. Its models come with it."
      : snapshot.status?.launchModelAvailable !== true ? `${program} uses its own model. There is no list to choose from yet.`
        : model === null ? `Lens could not read the models. ${program} uses its own default.`
          : `Lens is still asking ${program} for its models.`;
  const refusedNow = !!error && !busy && !running && !pending;
  const rename = (value: string) => { namedByUser.current = true; setLimit(null); setName(value); setRunning(null); setError(null); };
  const writeText = (value: string) => {
    setText(value);
    if (!value.trim()) hold(null);
    if (value) setSent(false);
  };
  const signInHere = !limited && signInHost && offerLogin
    ? () => { if (current()) setLogin({ source: key, harness: kind, automatic: retryLogin || undefined, resume: refused ? refusedSend.current ?? undefined : undefined }); } : undefined;
  const getProgram = (value: LaunchableHarness) => {
    setWantedKind(null);
    setPick({ kind: value, gateway, generation, rechecked: true });
  };
  const setupPrograms: SetupProgram[] = [
    ...choices.map((value): SetupProgram => {
      const row = rows.find(item => item.kind === value);
      const label = formatHarnessLabel(value) ?? value;
      const own = value === kind;
      const signedOut = own ? needsLogin : value !== "opencode" && row?.signedInState === "signed_out";
      const offered = own && canAddKey && offerLogin;
      return {
        kind: value, runs: row?.launchable ?? { headed: true, headless: true },
        ...(offered ? { need: { text: signedOut ? `${label} needs a key or an account before it can answer.` : `${label} works without an account. You can use a key of your own.`,
          action: "Add a key", run: addKey, stops: signedOut } }
          : signedOut ? { need: { text: `You are not signed in to ${label}.`, action: "Sign in", run: signInHere, stops: true } } : {}),
      };
    }),
    ...(canInstall ? missing : []).map((value): SetupProgram => ({
      kind: value, runs: { headed: true, headless: true },
      need: { text: `${formatHarnessLabel(value) ?? value} is not on this computer.`, action: "Install", run: () => getProgram(value), stops: true },
    })),
  ];
  return <>
    <FirstChatView connect={connecting && <OpenCodeConnect keys={keys} why={reason} looking={keys.state !== "ready" || accountSignIn === undefined}
      onSignIn={accountSignIn && signInHost && canSignInHere() ? () => setLogin({ source: key, harness: "opencode" }) : undefined}
      onDone={connected} />}
      model={model} noModels={noModels} keys={kind === "opencode" ? keys : undefined} localStarting={localStarting} localFirstStart={localFirstStart}
      ownerNotice={!isRemoteLensClient() && isLocalGateway(gateway ?? snapshot.status?.offlineGatewayUrl)
        ? snapshot.localOwnerNotice : null}
      olderDaemon={localOlderDaemon ?? undefined}
      incompatibleStore={localIncompatibleStore ? {
        summary: localIncompatibleStore.summary,
        storePath: localIncompatibleStore.storePath,
        reason: localIncompatibleStore.reason,
      } : undefined}
      onQuit={canQuitApp ? () => { void window.lensElectron?.quitApp?.(); } : undefined}
      copyDetails={problemDetails}
      retryLabel={localFailure || localOlderDaemon || localIncompatibleStore ? "Try again" : undefined}
      pageReady={!!problem || !!localOlderDaemon || !!localIncompatibleStore || (ready && confirmed && !loading && !!name &&
      (!!choices.length || installer.available !== undefined || !!installer.unsupported || !!installer.error || installer.remote))}
      programs={canInstall ? [...new Set([...choices, ...missing])] : choices}
      earlyPrograms={picking && (preparing || pendingInventory ||
        (waitingForChoice && !choices.length && !installer.unsupported &&
          (installer.available === undefined || !!installer.error || installer.harnesses.length > 0))) ? {
      installer,
      programs: installer.available === undefined ? ["agy", "claude", "codex", "opencode"] : installer.harnesses.map(h => h.kind),
      presence: confirmed ? Object.fromEntries(legacy.map(k => [k, choices.includes(k)])) : presence,
      selected: pick?.kind,
      select: kind => {
        if (installation && installer.available !== undefined) installer.start(kind);
        else setPick({kind, gateway, generation});
      },
    } : undefined} installation={installation} sent={sent} role={role} onRole={setRole} project={projectId} projects={projects}
      creating={creating} onProject={setProject} onCreateProject={projectRuntime ? createProject : undefined}
      providerLimited={!!limited && !pending && !running}
      retryLaunch={retrySource === key && !pending && !running}
      checkAgents={running ? () => void findRunning(running)
        : pending ? () => void checkPending(pending) : undefined}
      landing={landing} name={name} onName={rename}
      kind={kind} choices={pendingInventory || installation || problem || loading || !ready ? [] : choices} onKind={value => {
        if (!current() || busy || pending || running || loading) return;
        if (limited && value === kind) return;
        if (limited) {
          setLimit(null);
          if (!namedByUser.current && names(snapshot).some(n => n.toLowerCase() === limited.name.toLowerCase())) setName("");
        }
        setError(null);
        if (choices.includes(value)) setChosen(value);
        else if (canInstall && missing.includes(value)) setPick({ kind: value, gateway, generation, rechecked: true });
      }}
      earlyQueued={!!early} canQueue={preparing || pendingInventory || waitingForChoice}
      text={installation?.text || text} onText={installation ? installation.setText : writeText} onSend={installation ? installation.queue : () => {
        if (preparing || pendingInventory) holdMessage();
        else void send();
      }} settingsChanged={deco && (isChanged(setup) || attached.length > 0)} onAdvanced={openAt => {
        if (ready && current() && !creatingRef.current && !pending && !running && choices.length && !problem) {
          if (!deco) return setAdvanced(key);
          files.restoreAttachments(images.current);
          images.current = [];
          setSetupSeen(true);
          setCard({ openAt });
        }
        else setError("Connect to Nexus to open launch settings.");
      }}
      onRefresh={() => {
        if (localFailure || localOlderDaemon || localIncompatibleStore) {
          void window.lensElectron?.restartNexus?.("user-retry").catch(() => {});
        }
        retry(n => n + 1);
      }} busy={busy} loading={loading} opening={opening}
      chat={opening && <FirstChatOpening ui={ui} chat={refusedNow ? { ...opening, model } : opening} onSubmit={follow} onModel={refusedNow ? switchModel : chooseNext}
        notice={error && !busy && !checkingLate ? <RefusalNotice
          text={error + (!!refused && refused !== "no_credit" && signInElsewhere && !canAddKey ? " Do that on the computer Nexus runs on, then try again." : "")}
          disabled={loading || checkingPending}
          onAddKey={!running && !pending && canAddKey && (refused || full?.free) ? addKey : undefined}
          onModel={!running && !pending && full && (model?.list.models.filter(row => !row.requiresSignIn).length ?? 0) > 1 ? opening.draft.askForModels : undefined}
          onSignIn={!running && !pending && !!refused && refused !== "no_credit" && signInHost && (!canAddKey || accountSignIn)
            ? () => { if (current()) setLogin({ source: key, harness: kind, resume: refusedSend.current ?? undefined }); } : undefined}
          onRetry={() => {
            if (running) void findRunning(running);
            else if (pending) void checkPending(pending);
            else if (!limited && refusedSend.current) void sendAgain();
            else void send();
          }}
          other={limited && !full?.free ? "Choose another" : "Edit message"}
          onOther={running || pending ? undefined : () => {
            giveBack();
            if (limited && !full?.free) {
              setChoosingAgain(true);
              setError(null);
            }
          }} /> : (snapshot.gatewayOffline || snapshot.status?.connected === false) && !opening.waiting ? <div className="nx-first-signin-actions nx-first-refused">
            <span role="status">{sent ? `Nexus is offline. Your message was sent, and Lens opens ${opening.name} when Nexus is back.`
              : `Nexus is offline. When it is back, Lens checks whether ${opening.name} got your message.`}</span>
          </div> : undefined} />}
      keepComposer={!connecting && !localOlderDaemon && !localIncompatibleStore && (preparing || pendingInventory || waitingForChoice || (!!text && landing && !installation) || (installation ? !!installation.job && !installation.remote : choices.length > 0))} unavailable={!!problem || !!localOlderDaemon || !!localIncompatibleStore} error={problem ?? error}
      onChooseAnother={retryLogin ? () => setChoosingAgain(true) : undefined}
      signInRequired={needsLogin}
      onSignIn={signInHere}
      onAddKey={!limited && canAddKey && (offerLogin || refused) ? addKey : undefined} />
    {login?.source === key && ready && signInHost && <AccountSignInDialog host={signInHost}
      automatic={login.automatic ? { kind: login.harness, current: canSignInHere } : undefined}
      target={{ harness: login.harness }} onClose={() => {
        if (login.automatic && current()) setCancelledLogin({source:key,kind:login.harness});
        setLogin(null);
      }}
      onSignedIn={() => {
        if (!current() || (login.automatic && !canSignInHere())) return;
        setCancelledLogin(null);
        setSignIns(old => ({ ...old, [login.harness]: (old[login.harness] ?? 0) + 1 }));
        setChosen(login.harness);
        setLogin(null);
        if (connecting) {
          announceKeyChange("opencode");
          connected();
        }
        if (!pending && !running) setError(null);
        const resume = login.resume === intent && login.resume === liveIntent.current && login.harness === kind && gateway && !pending && !running;
        if (login.automatic || resume) {
          setRows(old => old.map(row => row.kind === login.harness ? { ...row, signedInState: "signed_in" } : row));
        }
        if (resume) {
          setRefusal(null);
          void sendAgain();
        } else {
          if (!login.automatic) retry(n => n + 1);
          if (!pending && !running) giveBack();
        }
      }} />}
    {card && deco && !opening && !installation && !pick && !connecting && !login && <AgentSetupCard
      name={name} onName={rename} onAnotherName={() => {
        const next = suggestAgentName([...names(snapshot), name]);
        setName(next.charAt(0).toUpperCase() + next.slice(1));
        setLimit(null);
        setError(null);
      }}
      programs={setupPrograms} kind={wantedKind ?? kind} onKind={next => {
        const here = choices.includes(next);
        setWantedKind(here ? null : next);
        setError(null);
        if (next === kind && here) return;
        changeSetup({ terminal: false });
        if (here) setChosen(next);
      }}
      project={projectId} projects={projects} onProject={setProject} onCreateProject={projectRuntime ? createProject : undefined}
      role={role} onRole={setRole} model={wantedKind ? undefined : model} keys={kind === "opencode" ? keys : undefined}
      noModels={wantedKind ? "The models come with the program." : noModels} onSignIn={signInHere}
      setup={setup} onSetup={changeSetup} tools={setupTools} chosen={tools}
      channels={snapshot.threads.filter(thread => !ui.archivedThreadNames().has(thread.name)).map(thread => thread.name)}
      text={text} onText={writeText} files={files} mentions={chatMentionControl(snapshot)}
      error={error} busy={busy} ready={ready && !loading && !pending && !running} here={!wantedKind} openAt={card.openAt}
      onStart={() => void send(false, true)} onClose={() => { setCard(null); setWantedKind(null); }} />}
    {advanced === key && ready && !loading && !problem && choices.length > 0 && <NewAgentModal ui={ui} source={launchSource} availability={rows.length ? rows : undefined} initialProject={project} projects={projects} initialRole={role} initialName={name} initialKind={kind} initialPrompt={text}
      onClose={() => setAdvanced(null)} onLaunched={(target, authority) => {
        setAdvanced(null);
        setSent(true);
        setText("");
        if (current()) {
          if (authority) ui.openAgentSession(target, authority);
          else ui.openAgentSession(target);
        }
      }} />}
  </>;
}

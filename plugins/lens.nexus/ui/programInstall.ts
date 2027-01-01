import { useEffect, useMemo, useSyncExternalStore } from "react";
import { openSignInPage, signInUrl } from "@/lib/signInPage";
import { isRemoteLensClient, withoutSecrets } from "./accountSignIn";
import { LOCAL_BRIDGE_AUTHORITY } from "./bridgeAgents";
import type { LaunchableHarness } from "./model";
import type { NexusUi } from "./runtime";
import { isRosterCurrentForAuthority } from "./store";

export type InstallSupport = { kind: LaunchableHarness; supported: boolean; reason?: string | null };
export type InstallJob = {
  jobId: string;
  kind: LaunchableHarness;
  revision: number;
  state: "downloading" | "checking" | "signing_in" | "ready" | "failed" | "cancelled";
  doneBytes: number;
  totalBytes: number | null;
  reason?: string | null;
  phase?: "preparing" | "downloading" | "checking" | "installing" | "finding";
  percent?: number | null;
  version?: string | null;
  output?: string | null;
  signInCode?: string;
};
const makerSites: Record<LaunchableHarness, string> = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://developers.openai.com/codex/cli/",
  agy: "https://antigravity.google/download",
  opencode: "https://opencode.ai/docs/",
  hermes: "https://hermes-agent.nousresearch.com/docs/getting-started/installation",
};

type Snapshot = {
  unsupported?: LaunchableHarness;
  retried?: boolean;
  watching?: LaunchableHarness;
  showPage?: boolean;
  /** Whether this window's browser took the sign-in page; unset while nobody asked it to. */
  opened?: boolean;
  /** False only after the local bridge proves the inventory route is absent. */
  available?: boolean;
  harnesses: InstallSupport[];
  job: InstallJob | null;
  busy: boolean;
  remote: boolean;
  error: string | null;
  text: string;
  queued: boolean;
};
export type InstallController = Snapshot & {
  start(kind: LaunchableHarness): void;
  cancel(): void;
  retry(): void;
  submitCode(code: string): void;
  reopen(): void;
  visitMaker?(): void;
  pageUrl?(): string | null;
  hidePage?(): void;
  /** The sign-in page, to copy. Never part of what is drawn or kept. */
  signInLink?(): string | null;
  acceptDetected?(): void;
  chooseAnother(): void;
  setText(text: string): void;
  queue(): void;
  retryAvailability?: () => void;
  recheck?(): void;
  consumeReady(): {kind: LaunchableHarness; text: string; queued: boolean; installedHere?: boolean} | null;
  refresh(): void;
};

type LocalJob = InstallJob & { signIn?: { url: string; code?: string | null } | null };
type Inventory = { harnesses: InstallSupport[]; jobs: LocalJob[] };
const controllers = new WeakMap<NexusUi, ReturnType<typeof createInstaller>>();
const initial: Snapshot = { harnesses: [], job: null, busy: false, remote: false, error: null, text: "", queued: false };

function source(ui: NexusUi) {
  const snapshot = ui.store.getSnapshot();
  return JSON.stringify([snapshot.sourceEpoch, snapshot.status?.gatewayUrl, snapshot.status?.sourceGeneration]);
}

function projection(job: LocalJob, remote: boolean): InstallJob {
  const { jobId, kind, revision, state, doneBytes, totalBytes, phase, percent, version } = job;
  const shared = { jobId, kind, revision, state, doneBytes, totalBytes, phase, percent, version };
  if (remote) return shared;
  return {
    ...shared,
    reason: withoutSecrets(job.reason),
    output: withoutSecrets(job.output),
    signInCode: state === "signing_in" ? job.signIn?.code ?? undefined : undefined,
  };
}

function createInstaller(ui: NexusUi, key: string) {
  const { gatewayUrl, sourceGeneration, recordingMode } = ui.store.getSnapshot().status ?? {};
  const remote = isRemoteLensClient();
  const installGatewayUrl = !remote && recordingMode === "bridge"
    ? LOCAL_BRIDGE_AUTHORITY
    : gatewayUrl;
  const scope = { expectedGatewayUrl: installGatewayUrl, expectedSourceGeneration: sourceGeneration };
  const listeners = new Set<() => void>();
  let snapshot = { ...initial, remote };
  let disposed = false;
  let reading = false;
  let mutation = 0;
  let dirty = false;
  let browser: string | null = null;
  let dismissed: string | null = null;
  // A resumed external job or one that handled sign-in itself must not
  // trigger a second Accounts flow.
  let installedHere: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let missingSourceTimer: ReturnType<typeof setTimeout> | undefined;
  const current = () => !disposed && !ui.store.replacingPublishedAuthority && source(ui) === key &&
    isRosterCurrentForAuthority(ui.store.getSnapshot());
  const local = () => current() && !remote && !isRemoteLensClient() && !!installGatewayUrl && !!sourceGeneration;
  const update = (patch: Partial<Snapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const next of listeners) next();
  };

  // Keep following installer progress if fleet events are coalesced. Other
  // jobs only need a safety read in case the final event was lost.
  function watch() {
    clearTimeout(timer);
    const state = snapshot.job?.state;
    if (local() && (state === "downloading" || state === "checking" || state === "signing_in")) {
      const phased = snapshot.job?.phase && state !== "signing_in";
      timer = setTimeout(refresh, phased ? 300 : 5000);
    }
  }

  function apply(job: LocalJob): void {
    const prev = snapshot.job;
    if (remote && prev?.state === "ready" && prev.jobId !== job.jobId) {
      update({ job: null });
      return apply(job);
    }
    if (prev && (job.kind !== prev.kind || job.jobId !== prev.jobId || job.revision < prev.revision)) return;
    if (job.state === "signing_in" || job.state === "cancelled") installedHere = null;
    const next = remote || job.state !== "signing_in" ? null : signInUrl(job.signIn?.url);
    const another = next !== browser;
    browser = next;
    if (job.state === "cancelled") dismissed = job.jobId;
    update({
      showPage: false,
      ...(another ? { opened: undefined } : {}),
      job: job.state === "cancelled" ? null : projection(job, remote),
      error: !remote && job.state === "signing_in" && job.signIn && !next
        ? "This sign-in link could not be verified." : null,
      ...(job.state === "cancelled" && { queued: false, retried: false }),
    });

    watch();
  }

  function openPage() {
    const page = browser;
    if (page) void openSignInPage(page).then(opened => { if (page === browser) update({ opened }); });
  }

  function armMissingSource(forceRetry = false) {
    const snap = ui.store.getSnapshot();
    if (
      !current() ||
      remote ||
      isRemoteLensClient() ||
      snap.status?.connected !== true ||
      snapshot.available !== undefined
    ) return;
    if (forceRetry) {
      clearTimeout(missingSourceTimer);
      missingSourceTimer = undefined;
      if (snapshot.error) update({ error: null });
      const refreshStore = (ui.store as { refresh?: () => unknown }).refresh;
      if (typeof refreshStore === "function") {
        void Promise.resolve(refreshStore.call(ui.store)).catch(() => {});
      }
    } else if (snapshot.error || missingSourceTimer) {
      return;
    }
    missingSourceTimer = setTimeout(() => {
      missingSourceTimer = undefined;
      if (!local() && current() && !remote && !isRemoteLensClient() &&
          snapshot.available === undefined && !snapshot.error) {
        if ((ui.store as { statusInFlight?: boolean }).statusInFlight === true) {
          // Do not surface a missing-source error while a live status read is still in flight.
          armMissingSource(false);
          return;
        }
        update({ error: "Could not check this computer right now." });
      }
    }, 2_500);
  }

  async function refresh() {
    if (!local()) {
      armMissingSource(false);
      return;
    }
    clearTimeout(missingSourceTimer);
    missingSourceTimer = undefined;
    if (reading || snapshot.busy) { dirty = true; return; }
    reading = true;
    const before = mutation;
    let lookupTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        ui.ctx.backend.invoke<Inventory | null>("harness_installations", scope),
        new Promise<never>((_, reject) => {
          lookupTimeout = setTimeout(() => reject(new Error("installation_lookup_timeout")), 8_000);
        }),
      ]);
      if (!local() || before !== mutation) return;
      if (result === null) {
        update({ available: false, harnesses: (Object.keys(makerSites) as LaunchableHarness[])
          .filter(kind => kind !== "hermes").map(kind => ({ kind, supported: false })), error: null });
        return;
      }
      if (!Array.isArray(result?.harnesses) || !Array.isArray(result.jobs)) throw new Error();
      update({ available: true, harnesses: result.harnesses, error: null });
      const job = snapshot.job;
      const found = job
        ? result.jobs.find(j => j.jobId === job.jobId && j.kind === job.kind)
        : result.jobs.find(j => j.jobId !== dismissed && j.state !== "ready" && j.state !== "cancelled");
      if (found) apply(found);
    } catch (err) {
      const timedOut = err instanceof Error && err.message === "installation_lookup_timeout";
      if (local() && before === mutation) {
        update({
          error: timedOut
            ? "Could not check this computer right now."
            : "Could not check the installation.",
        });
      }
    } finally {
      clearTimeout(lookupTimeout);
      reading = false;
      if (dirty && !snapshot.busy) { dirty = false; void refresh(); }
      else watch();
    }
  }

  async function act(action: "start" | "retry" | "cancel" | "code", kind?: LaunchableHarness, code?: string) {
    const { job, busy, harnesses } = snapshot;
    if (busy || !local()) return;
    if (action === "start") {
      const entry = harnesses.find(h => h.kind === kind);
      if (job || !entry || snapshot.unsupported) return;
      if (!entry.supported) {
        update({ unsupported: kind });
        return;
      }
    } else if (!job || (action === "retry" && job.state !== "failed") ||
      (action === "cancel" && !["downloading", "checking", "signing_in"].includes(job.state)) ||
      (action === "code" && (job.state !== "signing_in" || !code || code.length > 8192))) return;
    const target = job?.kind ?? kind;
    mutation++;
    update({ busy: true, error: null, showPage: false, watching: undefined });
    try {
      const result = await ui.ctx.backend.invoke<LocalJob>("harness_install_action", {
        ...scope, kind: target, action, ...(job && { jobId: job.jobId }), ...(code && { code }),
      });
      if (!local()) return;
      if (result.kind !== target || (job && result.jobId !== job.jobId)) throw new Error();
      if (action === "start") installedHere = result.jobId;
      if (action === "retry" && job && result.revision > job.revision) update({ retried: true });
      apply(result);
    } catch {
      // Reconcile a lost answer by reading only. Never replay a mutation or code.
      if (local()) { dirty = true; update({ error: "Could not confirm this step." }); }
    } finally {
      update({ busy: false });
      if (dirty) { dirty = false; void refresh(); }
    }
  }

  const actions = {
    refresh,
    recheck: () => {
      if (!local()) armMissingSource(true);
      else void refresh();
    },
    start: (kind: LaunchableHarness) => void act("start", kind),
    cancel: () => void act("cancel"),
    retry: () => void act("retry"),
    submitCode: (code: string) => void act("code", undefined, code.trim()),
    reopen: () => { if (local()) openPage(); },
    signInLink: () => (local() ? browser : null),
    hidePage: () => update({ showPage: false }),
    pageUrl: () => local() && snapshot.showPage && snapshot.watching ? makerSites[snapshot.watching] : null,
    visitMaker: () => {
      if (!local() || snapshot.busy || navigator.onLine === false) return;
      const { unsupported, job, retried } = snapshot;
      const kind = unsupported ?? (job?.state === "failed" && retried &&
        !/internet|network|could not reach/i.test(job.reason ?? "") ? job.kind : undefined);
      if (!kind || !makerSites[kind]) return;
      update({ watching: kind, showPage: true });
    },
    acceptDetected: () => {
      if (!local() || !snapshot.watching) return;
      if (snapshot.job) dismissed = snapshot.job.jobId;
      update({ ...initial, available: snapshot.available, harnesses: snapshot.harnesses,
        unsupported: undefined, retried: false, showPage: false, watching: undefined });
    },
    chooseAnother: () => {
      if (!local() || snapshot.busy || (!snapshot.unsupported && snapshot.job?.state !== "failed")) return;
      if (snapshot.job) dismissed = snapshot.job.jobId;
      update({ job: null, error: null, queued: false, unsupported: undefined, retried: false, showPage: false, watching: undefined });
    },
    setText: (text: string) => {
      if (local()) update({ text, queued: snapshot.queued && !!text.trim() });
    },
    queue: () => {
      if (local() && snapshot.text.trim()) update({ queued: true });
    },
    consumeReady: () => {
      const { job, text, queued } = snapshot;
      if (!local() || job?.state !== "ready") return null;
      dismissed = job.jobId;
      update({ job: null, queued: false, text: "", error: null });
      const fresh = installedHere === job.jobId;
      installedHere = null;
      return { kind: job.kind, text, queued, ...(fresh && { installedHere: true }) };
    },
  };
  return {
    key, actions, getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    event: (payload: { gatewayUrl?: string; job?: InstallJob }) => {
      if (!current() || (payload.gatewayUrl !== gatewayUrl && payload.gatewayUrl !== installGatewayUrl)) return;
      const { job } = payload;
      if (remote) { if (job) apply(job); return; }
      if (!snapshot.job && !snapshot.busy && !listeners.size) return;
      if (job && snapshot.job && job.jobId === snapshot.job.jobId &&
        job.kind === snapshot.job.kind && job.revision <= snapshot.job.revision) return;
      void refresh();
    },
    dispose: () => { disposed = true; browser = null; clearTimeout(timer); clearTimeout(missingSourceTimer); listeners.clear(); },
  };
}

function installer(ui: NexusUi) {
  const key = source(ui);
  const prev = controllers.get(ui);
  if (prev?.key === key) return prev;
  prev?.dispose();
  const next = createInstaller(ui, key);
  controllers.set(ui, next);
  return next;
}

export function installEvent(ui: NexusUi, payload: { gatewayUrl?: string; job?: InstallJob }) {
  if (controllers.has(ui) || isRemoteLensClient()) installer(ui).event(payload);
}
export function disposeInstaller(ui: NexusUi) {
  controllers.get(ui)?.dispose();
  controllers.delete(ui);
}

export function useProgramInstall(ui: NexusUi, enabled: boolean): InstallController {
  const controller = installer(ui);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    if (enabled || controller.getSnapshot().job) void controller.actions.refresh();
  }, [controller, enabled]);
  return useMemo(() => ({ ...snapshot, ...controller.actions }), [snapshot, controller]);
}

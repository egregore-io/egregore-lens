import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { formatHarnessLabel } from "@/ui/features/references/chips/HarnessIcon";
import { Gauge } from "lucide-react";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { PhoneGroup, PhoneRow } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useUsageClock } from "@/ui/extensions/projects-dashboard/usage/usagePresentation";
import { UsageAllowanceTrack } from "@/ui/extensions/projects-dashboard/usage/UsageAllowanceBars";
import "@/ui/extensions/projects-dashboard/usage/usage.css";
import { accountMeterLabel } from "../accountMeterLabel";
export { accountMeterLabel } from "../accountMeterLabel";
import type { NexusRuntime } from "../model";
import type { NexusUi } from "../runtime";
import {
  ACCOUNTS_CHANGED,
  MANAGER_PREFS_CHANGED,
  createNexusManagerClient,
  loadNexusManagerPreferences,
  stripAccountRefs,
  type AccountView,
} from "../nexusManagerApi";
import {
  canonicalUsageProvider,
  mergeRuntimeQuotaByAccountRef,
} from "../usageRuntimeQuota";
import { ProviderMark, accountReadings } from "./NexusUsageReadings";
import { NexusUsageQuickView } from "./NexusUsageQuickView";
import { emitNexusPluginLog } from "../chatStreamLog";

const EMPTY_RUNTIMES: readonly NexusRuntime[] = [];
const PROBEABLE_USAGE_PROVIDERS = new Set(["antigravity", "codex"]);

function runtimeQuotaSignature(runtimes: readonly NexusRuntime[]): string {
  let sig = "";
  for (let i = 0; i < runtimes.length; i += 1) {
    const rt = runtimes[i];
    if (!rt) continue;
    const raw = (rt as { modelReport?: { telemetry?: { quota?: unknown } } }).modelReport?.telemetry?.quota;
    if (!raw) continue;
    sig += `${rt.runtimeId ?? i}:${(rt as { node?: string | null }).node ?? ""}:${JSON.stringify(raw)}|`;
  }
  return sig;
}

function useLiveRuntimes(ui: NexusUi): readonly NexusRuntime[] {
  const store = ui?.store;
  const cacheRef = useRef<{ sig: string; list: readonly NexusRuntime[] }>({
    sig: "",
    list: EMPTY_RUNTIMES,
  });
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!store || typeof store.subscribe !== "function") return () => {};
      return store.subscribe(listener);
    },
    [store],
  );
  const getSnapshot = useCallback(() => {
    if (!store || typeof store.getSnapshot !== "function") return EMPTY_RUNTIMES;
    const next = store.getSnapshot().runtimes ?? EMPTY_RUNTIMES;
    const sig = runtimeQuotaSignature(next);
    if (sig === cacheRef.current.sig) return cacheRef.current.list;
    cacheRef.current = { sig, list: next };
    return next;
  }, [store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// Number the full provider roster by immutable ID, independent of display order,
// label edits, disabled accounts and the user's current pin selection.
export function numberAccounts(accounts: AccountView[]) {
  const providers = new Map<string, string[]>();
  for (const a of accounts) {
    const provider = canonicalUsageProvider(a.harness);
    const ids = providers.get(provider) ?? [];
    ids.push(a.id);
    providers.set(provider, ids);
  }
  const numbers = new Map<string, number>();
  for (const ids of providers.values()) {
    if (ids.length > 1) ids.sort().forEach((id, i) => numbers.set(id, i + 1));
  }
  return accounts.map((a) => ({ ...a, number: numbers.get(a.id) }));
}

/** What is left in the window that ends first. */
const lowest = (layers: readonly { value?: number | null }[] = []) => layers.reduce<number | null>((least, { value }) => value == null ? least : Math.min(least ?? value, value), null);

function roster(accounts: AccountView[]) {
  return numberAccounts(accounts).map((a) => ({
    ...a,
    meterLabel: accountMeterLabel(a, true),
    label: a.number ? `${formatHarnessLabel(a.harness) ?? a.harness} ${a.number} · ${a.label}` : a.label,
  }));
}

export function makeNexusUsageStrip(ui: NexusUi) {
  // Shared by rail mounts. Antigravity (`agy usage --json`) and Codex (local
  // rollout `rate_limits`) support explicit provider probes; other harnesses
  // receive observed windows via Gateway runtime/proxy telemetry.
  const nextProbe = new Map<string, number>();
  // The rail unmounts and remounts this strip on navigation. Keep the last
  // good accounts so the strip does not disappear for a first read.
  let lastAccounts: AccountView[] | null = null;
  return function NexusUsageStrip() {
    const client = useMemo(() => createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) }), []);
    const runtimes = useLiveRuntimes(ui);
    const [rows, setAccounts] = useState<AccountView[]>(() => lastAccounts ?? []);
    const mergedRows = useMemo(
      () => mergeRuntimeQuotaByAccountRef(rows, runtimes),
      [rows, runtimes],
    );
    const accounts = useMemo(() => roster(mergedRows), [mergedRows]);
    const [failed, setFailed] = useState(false);
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const [prefs, setPrefs] = useState(() => loadNexusManagerPreferences());
    const descriptionId = useId();
    const phone = usePhoneLayout();
    const now = useUsageClock();

    useEffect(() => {
      let generation = 0;
      let retryTimer: number | null = null;
      const load = async () => {
        const request = ++generation;
        if (retryTimer !== null) {
          window.clearTimeout(retryTimer);
          retryTimer = null;
        }
        try {
          const res = await client.listAccounts();
          if (request !== generation) return;
          const listed = res.providerAvailable && Array.isArray(res.accounts) ? res.accounts : [];
          lastAccounts = listed;
          setAccounts(listed);
          for (const a of listed) {
            const provider = canonicalUsageProvider(a.harness);
            const needsProbe = a.usage.stale || !a.usage.windows.length;
            if (
              !PROBEABLE_USAGE_PROVIDERS.has(provider) ||
              a.status !== "active" ||
              !needsProbe ||
              document.hidden ||
              Date.now() < (nextProbe.get(a.id) ?? 0)
            )
              continue;
            nextProbe.set(a.id, Date.now() + 300000);
            void client
              .refreshUsage(a.id)
              .then((updated) => {
                if (
                  request !== generation ||
                  updated?.id !== a.id ||
                  canonicalUsageProvider(updated.harness) !== provider ||
                  !Array.isArray(updated.usage?.windows) ||
                  !updated.usage.windows.length
                )
                  return;
                setAccounts((current) =>
                  current.map((row) => (row.id === a.id ? { ...row, usage: updated.usage } : row)),
                );
              })
              .catch((error: unknown) => {
                // An unavailable provider should not hide the other accounts.
                emitNexusPluginLog({
                  component: "lens.nexus.accounts",
                  event: "accounts.usage_probe.failed",
                  level: "warn",
                  outcome: "fail",
                  summary: `usage probe failed for ${provider} (${a.id}): ${error instanceof Error ? error.message : String(error)}`,
                  data: { account_ref: a.id, provider },
                });
              });
          }
          setFailed(false);
        } catch (error) {
          emitNexusPluginLog({
            component: "lens.nexus.accounts",
            event: "accounts.list.failed",
            level: "warn",
            outcome: "fail",
            summary: `accounts list load failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          if (request === generation) {
            setFailed(true);
            if (retryTimer === null) {
              retryTimer = window.setTimeout(() => {
                retryTimer = null;
                if (!document.hidden) void load();
              }, 5000);
            }
          }
        }
      };
      const sync = () => setPrefs(loadNexusManagerPreferences());
      const check = () => {
        if (!document.hidden) void load();
      };
      void load();
      const timer = window.setInterval(check, 60000);
      document.addEventListener("visibilitychange", check);
      window.addEventListener(ACCOUNTS_CHANGED, load);
      window.addEventListener(MANAGER_PREFS_CHANGED, sync);
      window.addEventListener("storage", sync);
      return () => {
        generation++;
        if (retryTimer !== null) window.clearTimeout(retryTimer);
        window.clearInterval(timer);
        document.removeEventListener("visibilitychange", check);
        window.removeEventListener(ACCOUNTS_CHANGED, load);
        window.removeEventListener(MANAGER_PREFS_CHANGED, sync);
        window.removeEventListener("storage", sync);
      };
    }, [client]);

    if (!accounts.length) return null;
    const selected = stripAccountRefs(accounts, prefs);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const meters = selected.map((id) => {
      const account = byId.get(id);
      if (!account) return { id, account, reading: undefined };
      const label = account.expectedHandle && !account.label.toLowerCase().includes(account.expectedHandle.toLowerCase())
        ? [formatHarnessLabel(account.harness) ?? account.harness, account.number].filter(Boolean).join(" ") + " · " + account.meterLabel
        : account.label;
      return { id, account, reading: accountReadings({ ...account, label }, now, failed) };
    });

    return (
      <div className="lens-nexus-usage-strip" data-testid="nexus-usage-strip">
        {phone ? <>
          <PhoneGroup title="Accounts" />
          {meters.map(({ id, account, reading }) => {
            const left = lowest(reading?.layers);
            return <PhoneRow key={id} className="phone-workspace-row" lead={account ? <ProviderMark harness={account.harness} /> : <Gauge aria-hidden="true" />}
              title={account?.label ?? "Account unavailable"} end={left == null ? undefined : `${Math.round(left)} % left`} aria-label={reading?.description} onPress={() => setOpen(true)} />;
          })}
          {!meters.length && <PhoneRow className="phone-workspace-row" lead={<Gauge aria-hidden="true" />} title="Choose accounts" onPress={() => setOpen(true)} />}
        </> : <TooltipProvider>
          <button
            type="button"
            ref={trigger}
            className={meters.length ? "lens-rl-usage" : "lens-rl-usage is-empty"}
            aria-label="Open usage quick view"
            aria-describedby={descriptionId}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            {meters.map(({ id, account, reading }) => {
              const layers = [...(reading?.layers ?? [])].sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
              const left = layers.at(-1)?.value;
              const description = reading?.description ?? "Account unavailable";
              return (
                <Tooltip key={id} side="top" label={description}>
                  <span
                    className="lens-rl-meter"
                    data-account-ref={id}
                    data-provider={account?.harness}
                    data-tone={left == null ? undefined : left < 5 ? "danger" : left < 20 ? "warn" : undefined}
                    data-unavailable={!reading?.layers.length}
                    aria-label={description}
                  >
                    <span className="lens-rl-meter-mark" aria-hidden="true">
                      {account ? <ProviderMark harness={account.harness} /> : <Gauge size={12} />}
                    </span>
                    <UsageAllowanceTrack layers={layers} rail />
                  </span>
                </Tooltip>
              );
            })}
            {!meters.length && (
              <>
                <Gauge size={13} />
                <span className="lens-rl-usage-empty">Edit usage strip</span>
              </>
            )}
          </button>
          <span id={descriptionId} className="lens-rl-usage-description">
            {meters.map((m) => m.reading?.description ?? "Account unavailable").join(". ")}
          </span>
        </TooltipProvider>}
        {open && (
          <NexusUsageQuickView
            accounts={accounts}
            selected={selected}
            now={now}
            failed={failed}
            trigger={trigger.current}
            close={() => setOpen(false)}
            manage={() => {
              setOpen(false);
              ui.ctx.nav.openSurface(
                "nexus",
                { view: "manager", section: "usage" },
                { title: "Nexus Manager" },
              );
            }}
          />
        )}
      </div>
    );
  };
}

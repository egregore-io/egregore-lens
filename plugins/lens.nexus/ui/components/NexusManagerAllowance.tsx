// Manager · Allowance tab and the Usage strip page (v5).
import { AccessLead, InsetBox } from "./access/AccessKit";
import { FormField } from "@/ui/design/patterns/forms";
import { useState } from "react";
import { ArrowUp, RefreshCw } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import {
  alertToneForAccount,
  stripAccountRefs,
  type AccountView,
  type NexusManagerPreferences,
} from "../nexusManagerApi";
import { HarnessMark } from "./HarnessMark";
import {
  AllowanceMeter,
  AllowanceReading,
  accountWindows,
  agoWords,
  hasReading,
  lowestReading,
  resetInWords,
} from "./NexusAllowance";
import { numberAccounts } from "./NexusUsageStrip";
import { harnessName, joinNames } from "./managerShared";
import { Panel, ToggleRow } from "./kit";

function soonestReset(accounts: AccountView[], now: number) {
  let best: number | null = null;
  for (const account of accounts) {
    const { week, short } = accountWindows(account, now);
    for (const r of [week, short])
      if (r?.resetIn != null && (best === null || r.resetIn < best)) best = r.resetIn;
  }
  return best;
}

export function AllowanceTab({
  accounts,
  prefs,
  now,
  busy,
  updatePrefs,
  openAccount,
  refreshUsage,
}: {
  accounts: AccountView[];
  prefs: NexusManagerPreferences;
  now: number;
  busy: boolean;
  updatePrefs: (next: NexusManagerPreferences) => void;
  openAccount: (id: string) => void;
  refreshUsage: (ids: string[]) => void;
}) {
  const low = accounts
    .filter((a) => a.status === "active" && alertToneForAccount(a, prefs) !== "ok" && hasReading(a, now))
    .sort((a, b) => lowestReading(a, now)!.value! - lowestReading(b, now)!.value!)[0];
  const focus = low ?? accounts.filter((a) => hasReading(a, now)).sort(
    (a, b) => (soonestReset([a], now) ?? Infinity) - (soonestReset([b], now) ?? Infinity),
  )[0];
  const reset = focus ? soonestReset([focus], now) : soonestReset(accounts, now);
  const lowWindow = low ? lowestReading(low, now) : null;
  const unaffected = low
    ? accounts
        .filter((a) => a.id !== low.id && a.harness === low.harness && alertToneForAccount(a, prefs) === "ok")
        .map((a) => a.label)
    : [];
  const harnesses = [...new Set(accounts.map((a) => a.harness))].sort((a, b) =>
    harnessName(a).localeCompare(harnessName(b)),
  );
  return (
    <>
      {accounts.length ? (
        <AccessLead
          data-testid="nexus-manager-usage-lead"
          eyebrow={reset !== null ? `Next reset · ${resetInWords(reset)}` : "Next reset · Not reported"}
          title={low ? `${low.label} is running low` : "Every account has allowance left"}
          body={
            low && lowWindow
              ? `${Math.round(lowWindow.value!)}% of the ${lowWindow.label === "Week" ? "weekly" : lowWindow.label} allowance remains.${
                  unaffected.length
                    ? ` ${joinNames(unaffected)} ${unaffected.length === 1 ? "is" : "are"} unaffected.`
                    : ""
                }`
              : "No account is below its warning level."
          }
          action={
            focus ? (
              <Button variant="outline" onClick={() => openAccount(focus.id)}>
                Manage account
              </Button>
            ) : undefined
          }
          diagram={
            focus ? (
              <AllowanceReading
                account={focus}
                now={now}
                title={
                  <span className="nx-mgr-inline">
                    {focus.label}
                    <HarnessMark harness={focus.harness} size={16} />
                  </span>
                }
              />
            ) : undefined
          }
        />
      ) : null}
      <div className="nx-grid2" data-testid="nexus-manager-usage-section">
        {harnesses.map((harness) => {
          const rows = accounts.filter((a) => a.harness === harness);
          const read = rows.filter((a) => hasReading(a, now));
          const unread = rows.filter((a) => !hasReading(a, now));
          const observed = read
            .map((a) => a.usage.observedAt)
            .filter((at): at is string => Boolean(at))
            .sort();
          const ago = agoWords(observed[observed.length - 1]);
          return (
            <Panel
              key={harness}
              data-harness={harness}
              title={
                <>
                  <HarnessMark harness={harness} size={21} />
                  {harnessName(harness)}
                </>
              }
            >
              <div className="nx-readings">
                {read.map((account) => (
                  <AllowanceReading key={account.id} account={account} now={now} />
                ))}
              </div>
              {unread.length ? (
                <>
                  <p className="nx-panel-note">
                    {read.length
                      ? `No reading reported yet for ${joinNames(unread.map((a) => a.label))}.`
                      : "No reading reported yet."}
                  </p>
                  <Button variant="outline" disabled={busy} onClick={() => refreshUsage(unread.map((a) => a.id))}>
                    <RefreshCw size={14} aria-hidden="true" />
                    Refresh
                  </Button>
                </>
              ) : ago ? (
                <p className="nx-panel-note">Observed {ago.toLowerCase()}.</p>
              ) : null}
            </Panel>
          );
        })}
        <ThresholdPanel prefs={prefs} updatePrefs={updatePrefs} />
      </div>
    </>
  );
}

function ThresholdPanel({
  prefs,
  updatePrefs,
}: {
  prefs: NexusManagerPreferences;
  updatePrefs: (next: NexusManagerPreferences) => void;
}) {
  const [warn, setWarn] = useState(String(prefs.warnThreshold));
  const [critical, setCritical] = useState(String(prefs.alertThreshold));
  const [note, setNote] = useState<string | null>(null);
  const save = () => {
    const w = Number(warn);
    const c = Number(critical);
    if (!Number.isInteger(w) || w < 2 || w > 99) return setNote("Warn below must be a whole number from 2 to 99.");
    if (!Number.isInteger(c) || c < 1 || c >= w) return setNote("Critical below must be at least 1 and less than warn below.");
    updatePrefs({ ...prefs, warnThreshold: w, alertThreshold: c });
    setNote("Thresholds saved.");
  };
  return (
    <Panel title="Low allowance alerts" data-testid="nexus-manager-thresholds">
      <div className="nx-mgr-form">
        <div className="nx-grid2">
          <FormField className="nx-field" label="Warn below (%)">
            <Input type="number" min={2} max={99} value={warn} onChange={(e) => { setWarn(e.currentTarget.value); setNote(null); }} />
          </FormField>
          <FormField className="nx-field" label="Critical below (%)">
            <Input type="number" min={1} max={98} value={critical} onChange={(e) => { setCritical(e.currentTarget.value); setNote(null); }} />
          </FormField>
        </div>
        <Button variant="outline" className="nx-mgr-wide" onClick={save}>
          Save thresholds
        </Button>
        {note ? (
          <p className="nx-panel-note" role="status">
            {note}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

export function UsageStripPage({
  accounts,
  prefs,
  now,
  updatePrefs,
  onDone,
  onManager,
}: {
  accounts: AccountView[];
  prefs: NexusManagerPreferences;
  now: number;
  updatePrefs: (next: NexusManagerPreferences) => void;
  onDone: () => void;
  onManager: () => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const numbered = numberAccounts(accounts);
  const byId = new Map(numbered.map((a) => [a.id, a]));
  const selected = stripAccountRefs(accounts, prefs).filter((id) => byId.has(id));
  const rest = numbered.filter((a) => !selected.includes(a.id));
  const title = (a: (typeof numbered)[number]) => (a.number ? `${a.number} · ${a.label}` : a.label);
  const save = (pins: string[]) =>
    updatePrefs({ ...prefs, pinnedAccountRefs: pins, stripCustomized: true });
  return (
    <div className="nx-split">
      <Panel title="Quick view" data-testid="nexus-manager-strip-preview">
        {selected.length ? (
          <div className="nx-notches">
            {selected.map((id) => {
              const a = byId.get(id)!;
              return (
                <button
                  key={id}
                  type="button"
                  data-account-ref={id}
                  aria-pressed={open === id}
                  aria-label={`Inspect ${title(a)}`}
                  onClick={() => setOpen(open === id ? null : id)}
                >
                  <span className="nx-mgr-inline">
                    <HarnessMark harness={a.harness} size={16} />
                    {a.number ?? null}
                  </span>
                  <AllowanceMeter account={a} now={now} />
                </button>
              );
            })}
          </div>
        ) : (
          <p className="nx-panel-note">No accounts selected.</p>
        )}
        {open && byId.get(open) ? (
          <InsetBox data-testid="nexus-manager-strip-detail">
            {hasReading(byId.get(open)!, now) ? (
              <AllowanceReading account={byId.get(open)!} now={now} />
            ) : (
              <p>No current reading for this account.</p>
            )}
          </InsetBox>
        ) : null}
        <div className="nx-readings">
          {selected.map((id) => {
            const a = byId.get(id)!;
            return hasReading(a, now) ? (
              <AllowanceReading
                key={id}
                account={a}
                now={now}
                title={
                  <span className="nx-mgr-inline">
                    <HarnessMark harness={a.harness} size={16} />
                    {title(a)}
                  </span>
                }
              />
            ) : null;
          })}
        </div>
        <Button variant="outline" onClick={onManager}>
          Open Nexus Manager
        </Button>
      </Panel>
      <Panel title="Edit strip" data-testid="nexus-manager-strip-editor">
        <div className="nx-mgr-pins">
          {selected.map((id, index) => {
            const a = byId.get(id)!;
            return (
              <div key={id} className="nx-mgr-pin" data-account-ref={id}>
                <label className="nx-mgr-inline">
                  <input
                    type="checkbox"
                    checked
                    aria-label={`Show ${title(a)}`}
                    onChange={() => save(selected.filter((x) => x !== id))}
                  />
                  <HarnessMark harness={a.harness} size={16} />
                  {title(a)}
                </label>
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={`Move ${title(a)} earlier`}
                  disabled={index === 0}
                  onClick={() => {
                    const next = [...selected];
                    next.splice(index - 1, 0, ...next.splice(index, 1));
                    save(next);
                  }}
                >
                  <ArrowUp size={15} aria-hidden="true" />
                </Button>
              </div>
            );
          })}
        </div>
        {rest.map((a) => (
          <ToggleRow
            key={a.id}
            title={
              <span className="nx-mgr-inline">
                <HarnessMark harness={a.harness} size={16} />
                {title(a)}
              </span>
            }
            subtitle={hasReading(a, now) ? "Not on the strip" : "No usage reported yet"}
            checked={false}
            onChange={() => save([...selected, a.id])}
          />
        ))}
        <div className="nx-page-actions">
          <Button variant="primary" onClick={onDone}>
            Done
          </Button>
        </div>
      </Panel>
    </div>
  );
}

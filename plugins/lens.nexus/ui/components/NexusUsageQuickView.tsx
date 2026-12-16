import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp, Gauge, Plus, X } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import {
  AllowanceSwatch,
  UsageAllowanceTrack,
} from "@/ui/extensions/projects-dashboard/usage/UsageAllowanceBars";
import "@/ui/extensions/projects-dashboard/usage/UsageQuickViewOverlay.css";
import "@/ui/extensions/projects-dashboard/usage/UsageStripEditor.css";
import { formatHarnessLabel } from "@/ui/features/references/chips/HarnessIcon";
import {
  loadNexusManagerPreferences,
  saveNexusManagerPreferences,
  type AccountView,
} from "../nexusManagerApi";
import { canonicalUsageProvider } from "../usageRuntimeQuota";
import { accountReadings, ProviderMark } from "./NexusUsageReadings";

type Props = {
  accounts: AccountView[];
  selected: string[];
  now: number;
  failed: boolean;
  trigger: HTMLButtonElement | null;
  close: () => void;
  manage: () => void;
};

function StripEditor({ accounts, selected }: Pick<Props, "accounts" | "selected">) {
  const [error, setError] = useState(false);
  function save(ids: string[], customized = true) {
    saveNexusManagerPreferences({
      ...loadNexusManagerPreferences(),
      pinnedAccountRefs: ids,
      stripCustomized: customized,
    });
    const prefs = loadNexusManagerPreferences();
    setError(
      Boolean(prefs.stripCustomized) !== customized ||
        JSON.stringify(prefs.pinnedAccountRefs) !== JSON.stringify(ids),
    );
  }
  function move(index: number, delta: number) {
    const next = [...selected];
    const [id] = next.splice(index, 1);
    next.splice(index + delta, 0, id!);
    save(next);
  }
  const available = accounts.filter((a) => !selected.includes(a.id));
  return (
    <section className="lens-usage-strip-editor" aria-label="Edit strip">
      <h3>On the strip</h3>
      <p>Choose accounts and arrange them from left to right.</p>
      {error && <p role="alert">Could not save the strip on this device.</p>}
      <ol>
        {selected.map((id, index) => {
          const account = accounts.find((a) => a.id === id);
          const label = account?.label ?? "Account unavailable";
          const handle = account?.expectedHandle?.trim();
          const showHandle =
            Boolean(handle) && !label.toLowerCase().includes(handle!.toLowerCase());
          return (
            <li key={id}>
              <span>{showHandle ? `${label} · ${handle}` : label}</span>
              <div className="lens-usage-strip-editor-actions">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Move ${label} earlier`}
                  disabled={!index}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUp size={14} />
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Move ${label} later`}
                  disabled={index === selected.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDown size={14} />
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Remove ${label}`}
                  onClick={() => save(selected.filter((key) => key !== id))}
                >
                  <X size={14} />
                </Button>
              </div>
            </li>
          );
        })}
      </ol>
      {available.length > 0 && (
        <>
          <h4>Available accounts</h4>
          <ul>
            {available.map((a) => {
              const handle = a.expectedHandle?.trim();
              const showHandle =
                Boolean(handle) && !a.label.toLowerCase().includes(handle!.toLowerCase());
              return (
              <li key={a.id}>
                <span>{showHandle ? `${a.label} · ${handle}` : a.label}</span>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Add ${a.label}`}
                  onClick={() => save([...selected, a.id])}
                >
                  <Plus size={14} />
                </Button>
              </li>
              );
            })}
          </ul>
        </>
      )}
      <Button size="xs" variant="outline" onClick={() => save([], false)}>
        Restore defaults
      </Button>
    </section>
  );
}

export function NexusUsageQuickView({ accounts, selected, now, failed, trigger, close, manage }: Props) {
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    }
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [close]);

  return createPortal(
    <DialogFrame
      ariaLabel="Usage"
      onClose={close}
      closeOnOverlayMouseDown
      returnFocusTo={trigger}
      panelClassName="lens-usage-modal nx-usage-modal"
      panelProps={{ "data-testid": "nexus-usage-quickview" }}
      header={
        <header className="lens-usage-modal-head">
          <span className="lens-usage-modal-title">
            <Gauge size={15} aria-hidden="true" />
            <h2>Usage</h2>
            <small>% left · 100% is full</small>
          </span>
          <div className="lens-usage-modal-actions">
            <Button
              size="xs"
              variant="outline"
              aria-expanded={editing}
              onClick={() => setEditing(!editing)}
            >
              Edit strip
            </Button>
            <Button size="xs" variant="outline" onClick={manage}>
              Open Nexus Manager
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label="Close usage" onClick={close}>
              <X size={15} />
            </Button>
          </div>
        </header>
      }
    >
      <div className="lens-usage-quick-list">
        {editing && <StripEditor accounts={accounts} selected={selected} />}
        {Array.from(new Set(accounts.map((a) => canonicalUsageProvider(a.harness)))).map((provider) => {
          const rows = accounts.filter((a) => canonicalUsageProvider(a.harness) === provider);
          const displayHarness = rows[0]?.harness ?? provider;
          const name = formatHarnessLabel(provider) ?? formatHarnessLabel(displayHarness) ?? provider;
          return (
            <section className="lens-usage-quick-section" key={provider}>
              <h3>
                <ProviderMark harness={provider} size={14} />
                {name}
                <span className="lens-usage-quick-count">{rows.length}</span>
              </h3>
              <ul className="lens-usage-quick-accounts" aria-label={name}>
                {rows.map((account) => {
                  const { layers, windows, empty } = accountReadings(account, now, failed);
                  const handle = account.expectedHandle?.trim();
                  const showHandle =
                    Boolean(handle) &&
                    !account.label.toLowerCase().includes(handle!.toLowerCase());
                  return (
                    <li className="lens-usage-quick-account" key={account.id}>
                      <div className="lens-usage-quick-identity">
                        <strong>{account.label}</strong>
                        {showHandle && (
                          <span className="lens-usage-quick-handle">{handle}</span>
                        )}
                      </div>
                      <div className="lens-usage-quick-allowances">
                        <UsageAllowanceTrack layers={layers} />
                        {!windows.length && <span className="lens-usage-quick-freshness">{empty}</span>}
                        {windows.map((w) => (
                          <div className="lens-usage-quick-reading" key={w.key}>
                            <span className="lens-usage-quick-window">
                              <AllowanceSwatch series={w.series} />
                              {w.label}
                            </span>
                            <span className="lens-usage-quick-reading-details">
                              <strong className="lens-usage-quick-amount">{w.amount}</strong>
                              {w.countdown && <small>{w.countdown}</small>}
                            </span>
                          </div>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </DialogFrame>,
    document.body,
  );
}

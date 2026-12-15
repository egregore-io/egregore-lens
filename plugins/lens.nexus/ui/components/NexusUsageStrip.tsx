/**
 * Provider-agnostic rail footer usage strip & quick-view popover inside `plugins/lens.nexus`
 * (replaces retired `plugins/lens.cli-manager` footer strip, T-1310 §9.2).
 *
 * Keyed strictly by opaque `account_ref` so T-1279 label renames never break pinned items.
 */
import { useEffect, useMemo, useState } from "react";
import { humanAccountStatusLabel } from "@/lib/humanLabels";
import { harnessLabel } from "../model";
import type { NexusUi } from "../runtime";
import {
  alertToneForAccount,
  createNexusManagerClient,
  loadNexusManagerPreferences,
  lowestWindowPercentLeft,
  type AccountView,
} from "../nexusManagerApi";

export function makeNexusUsageStrip(ui: NexusUi) {
  return function NexusUsageStrip() {
    const client = useMemo(() => createNexusManagerClient(ui.ctx.backend), []);
    const [accounts, setAccounts] = useState<AccountView[]>([]);
    const [providerAvailable, setProviderAvailable] = useState(false);
    const [quickViewOpen, setQuickViewOpen] = useState(false);
    const prefs = loadNexusManagerPreferences();

    useEffect(() => {
      let alive = true;
      const load = async () => {
        try {
          const res = await client.listAccounts();
          if (!alive) return;
          setProviderAvailable(res.providerAvailable);
          setAccounts(Array.isArray(res.accounts) ? res.accounts : []);
        } catch {
          if (!alive) return;
          setProviderAvailable(false);
          setAccounts([]);
        }
      };
      void load();
      return () => {
        alive = false;
      };
    }, [client]);

    if (!providerAvailable || accounts.length === 0) {
      return null;
    }

    const visible =
      prefs.pinnedAccountRefs.length > 0
        ? prefs.pinnedAccountRefs
            .map((ref) => accounts.find((a) => a.id === ref))
            .filter((a): a is AccountView => Boolean(a))
        : accounts.slice(0, 3);

    if (visible.length === 0) return null;

    return (
      <div className="lens-nexus-usage-strip" data-testid="nexus-usage-strip">
        <button
          type="button"
          className="lens-nexus-usage-strip-trigger"
          aria-expanded={quickViewOpen}
          onClick={() => setQuickViewOpen((v) => !v)}
        >
          {visible.map((acc) => {
            const pct = lowestWindowPercentLeft(acc);
            const tone = alertToneForAccount(acc, prefs);
            return (
              <span
                key={acc.id}
                className="lens-nexus-usage-strip-pill"
                data-account-ref={acc.id}
                data-tone={tone}
              >
                <span>{acc.label}</span>
                <span>{pct !== null ? `${Math.round(pct)}%` : humanAccountStatusLabel(acc.status)}</span>
              </span>
            );
          })}
        </button>

        {quickViewOpen ? (
          <div className="lens-nexus-usage-quickview" data-testid="nexus-usage-quickview">
            <div className="lens-nexus-usage-quickview-head">
              <strong>Accounts &amp; Allowance</strong>
              <button
                type="button"
                onClick={() => {
                  setQuickViewOpen(false);
                  ui.ctx.nav.openSurface(
                    "nexus",
                    { view: "manager", section: "usage" },
                    { title: "Nexus Manager" },
                  );
                }}
              >
                Open Nexus Manager
              </button>
            </div>
            <ul>
              {accounts.map((acc) => {
                const pct = lowestWindowPercentLeft(acc);
                return (
                  <li key={acc.id} data-account-ref={acc.id}>
                    <span>{acc.label}</span>
                    <span>{harnessLabel(acc.harness)}</span>
                    <span>{pct !== null ? `${Math.round(pct)}% left` : humanAccountStatusLabel(acc.status)}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    );
  };
}

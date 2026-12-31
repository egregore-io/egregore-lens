import { WorkWord } from "@/ui/design/motion/WorkWord";
import { useEffect, useMemo, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import type {
  AnalyticsConfig,
  AnalyticsConfigResult,
  BudgetPeriod,
  BudgetRule,
  BudgetScopeKind,
  LensAnalyticsRuntime,
  ModelPriceRate,
} from "@/runtime";
import { Button, IconButton, Input, Select } from "@/ui/design/primitives";

const RATE_KEYS = [
  ["inputPerMillionUsd", "Input"],
  ["outputPerMillionUsd", "Output"],
  ["cacheReadPerMillionUsd", "Cache read"],
  ["cacheCreationPerMillionUsd", "Cache write"],
] as const;
type RateKey = (typeof RATE_KEYS)[number][0];

const SCOPES: Array<{ id: BudgetScopeKind; label: string }> = [
  { id: "team", label: "Team" },
  { id: "agent", label: "Agent" },
  { id: "project", label: "Project" },
  { id: "role", label: "Role" },
  { id: "global", label: "All usage" },
];

export type PriceDraft = {
  key: string;
  model: string;
  isNew: boolean;
  values: Record<RateKey, string>;
};

export type BudgetDraft = {
  key: string;
  rule: BudgetRule;
  isNew: boolean;
  label: string;
  scopeKind: BudgetScopeKind;
  period: BudgetPeriod;
  limit: string;
};

function rateText(rate: ModelPriceRate | undefined, key: RateKey): string {
  const v = rate?.[key];
  return v == null ? "" : String(Number(v.toFixed(4)));
}

function priceDrafts(result: AnalyticsConfigResult, seen: string[]): PriceDraft[] {
  // The models in use plus any custom rate; the whole built-in table only
  // when nothing has been used yet.
  const names = new Set([...Object.keys(result.config.modelPriceOverrides), ...seen]);
  if (!names.size) Object.keys(result.builtinModelPrices).forEach((m) => names.add(m));
  return [...names].sort().map((model) => {
    const rate = result.config.modelPriceOverrides[model] ?? result.builtinModelPrices[model];
    return {
      key: model,
      model,
      isNew: false,
      values: Object.fromEntries(RATE_KEYS.map(([k]) => [k, rateText(rate, k)])) as Record<RateKey, string>,
    };
  });
}

function budgetDrafts(config: AnalyticsConfig): BudgetDraft[] {
  return config.budgets.map((rule) => ({
    key: rule.id,
    rule,
    isNew: false,
    label: rule.label,
    scopeKind: rule.scopeKind,
    period: rule.period,
    limit: String(rule.limitUsd),
  }));
}

function parseAmount(text: string): number | null | "invalid" {
  const t = text.trim().replace(/^\$/, "");
  if (!t || t === "—") return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : "invalid";
}

/**
 * Builds the config to save. Prices equal to the built-in default (or left
 * empty) carry no override; anything else becomes a custom rate. Returns an
 * error string for an amount that isn't a positive number.
 */
export function buildConfig(
  base: AnalyticsConfigResult,
  prices: PriceDraft[],
  budgets: BudgetDraft[],
  alertAt: string,
): AnalyticsConfig | string {
  const overrides: Record<string, ModelPriceRate> = {};
  for (const draft of prices) {
    const model = draft.model.trim();
    if (!model) continue;
    const parsed = RATE_KEYS.map(([k]) => [k, parseAmount(draft.values[k])] as const);
    if (parsed.some(([, v]) => v === "invalid")) return "Enter a positive amount";
    if (parsed.every(([, v]) => v == null)) continue;
    const builtin = base.builtinModelPrices[model];
    const rate = Object.fromEntries(parsed.map(([k, v]) => [k, (v as number | null) ?? 0])) as Record<RateKey, number>;
    const sameAsBuiltin = builtin && RATE_KEYS.every(([k]) => Math.abs((builtin[k] ?? 0) - rate[k]) < 1e-9);
    if (sameAsBuiltin) continue;
    overrides[model] = { ...rate, source: "custom" };
  }
  const warn = parseAmount(alertAt);
  if (warn === "invalid" || (warn != null && warn > 100)) return "Alert line is a percent from 0 to 100";
  const warnAtPct = warn ?? 80;
  const rules: BudgetRule[] = [];
  for (const draft of budgets) {
    const label = draft.label.trim();
    if (!label && draft.scopeKind !== "global") return "Name what each budget applies to";
    const limit = parseAmount(draft.limit);
    if (limit === "invalid" || limit == null || limit === 0) return "Enter a positive amount";
    rules.push({
      ...draft.rule,
      id: draft.isNew ? `budget-${Date.now().toString(36)}-${rules.length}` : draft.rule.id,
      label: label || "All usage",
      scopeKind: draft.scopeKind,
      // A global budget matches everything: an empty scopeId, never its label
      // (the engine would otherwise filter by a project of that name).
      scopeId:
        draft.scopeKind === "global"
          ? ""
          : draft.isNew || draft.rule.scopeId === ""
            ? label
            : draft.rule.scopeId,
      period: draft.period,
      limitUsd: limit,
      warnAtPct,
    });
  }
  return { ...base.config, modelPriceOverrides: overrides, budgets: rules };
}

export function AnalyticsConfigEditor({
  api,
  models,
  onClose,
  onSaved,
}: {
  api: LensAnalyticsRuntime;
  /** Models seen in the current window, so an unpriced one can be priced here. */
  models: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [result, setResult] = useState<AnalyticsConfigResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [prices, setPrices] = useState<PriceDraft[]>([]);
  const [budgets, setBudgets] = useState<BudgetDraft[]>([]);
  const [alertAt, setAlertAt] = useState("80");
  const [note, setNote] = useState<{ text: string; tone: "muted" | "error" | "good" }>({ text: "Applies to every analytics view", tone: "muted" });
  const [saving, setSaving] = useState(false);
  const seen = useMemo(() => models.join("\n"), [models]);

  const load = (next: AnalyticsConfigResult) => {
    setResult(next);
    setPrices(priceDrafts(next, seen ? seen.split("\n") : []));
    setBudgets(budgetDrafts(next.config));
    setAlertAt(String(next.config.budgets[0]?.warnAtPct ?? 80));
  };

  useEffect(() => {
    let live = true;
    api.getConfig().then(
      (r) => {
        if (live) load(r);
      },
      (e: unknown) => {
        if (live) setLoadError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const dirty = () => setNote({ text: "Unsaved changes", tone: "muted" });
  const setPrice = (key: string, patch: Partial<PriceDraft> | ((d: PriceDraft) => PriceDraft)) => {
    setPrices((all) => all.map((d) => (d.key === key ? (typeof patch === "function" ? patch(d) : { ...d, ...patch }) : d)));
    dirty();
  };
  const setBudget = (key: string, patch: Partial<BudgetDraft>) => {
    setBudgets((all) => all.map((d) => (d.key === key ? { ...d, ...patch } : d)));
    dirty();
  };

  const save = async () => {
    if (!result) return;
    const next = buildConfig(result, prices, budgets, alertAt);
    if (typeof next === "string") {
      setNote({ text: next, tone: "error" });
      return;
    }
    setSaving(true);
    try {
      const saved = await api.setConfig(next);
      load(saved);
      setNote({ text: "Saved", tone: "good" });
      onSaved();
    } catch (e) {
      setNote({ text: `Couldn't save: ${e instanceof Error ? e.message : String(e)}`, tone: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="lens-an-panel" aria-label="Prices and budgets">
      <div className="lens-an-panel-head">
        <h3 className="lens-an-panel-title">Prices and budgets</h3>
        <span className="lens-an-muted" title={result?.configPath}>
          Lens-local
        </span>
      </div>
      <div className="lens-an-panel-body">
        {loadError ? (
          <p className="lens-an-muted" role="alert">
            Couldn't read the analytics settings. {loadError}
          </p>
        ) : !result ? (
          <p className="lens-an-muted" role="status">
            Reading settings…
          </p>
        ) : (
          <>
            <div className="lens-an-cfg-sec">
              <div className="lens-an-cfg-h">
                <h4>Prices · USD per 1M tokens</h4>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setPrices((all) => [
                      {
                        key: `new-${all.length}-${Date.now()}`,
                        model: "",
                        isNew: true,
                        values: { inputPerMillionUsd: "", outputPerMillionUsd: "", cacheReadPerMillionUsd: "", cacheCreationPerMillionUsd: "" },
                      },
                      ...all,
                    ]);
                    dirty();
                  }}
                >
                  + Model
                </Button>
              </div>
              <div className="lens-an-cfg-row lens-an-cfg-hd" aria-hidden="true">
                <span>Model</span>
                {RATE_KEYS.map(([, label]) => (
                  <span key={label}>{label}</span>
                ))}
                <span />
              </div>
              {prices.map((d) => {
                const builtin = result.builtinModelPrices[d.model];
                const custom = Boolean(result.config.modelPriceOverrides[d.model]);
                const priced = RATE_KEYS.some(([k]) => d.values[k].trim() !== "");
                return (
                  <div className="lens-an-cfg-row" key={d.key} data-testid="an-price-row">
                    {d.isNew ? (
                      <Input
                        aria-label="Model"
                        placeholder="Model"
                        value={d.model}
                        onChange={(e) => setPrice(d.key, { model: e.target.value })}
                      />
                    ) : (
                      <div className="lens-an-cfg-name">
                        <span className="lens-an-mono">{d.model}</span>
                        <small>{custom ? "Custom" : builtin ? "Built-in default" : priced ? "Custom" : "No price · shows —"}</small>
                      </div>
                    )}
                    {RATE_KEYS.map(([k, label]) => (
                      <Input
                        key={k}
                        inputMode="decimal"
                        placeholder="—"
                        aria-label={`${label} price for ${d.model || "new model"}`}
                        value={d.values[k]}
                        onChange={(e) => setPrice(d.key, (prev) => ({ ...prev, values: { ...prev.values, [k]: e.target.value } }))}
                      />
                    ))}
                    {d.isNew ? (
                      <IconButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Remove"
                        title="Remove"
                        onClick={() => {
                          setPrices((all) => all.filter((x) => x.key !== d.key));
                          dirty();
                        }}
                      >
                        <X aria-hidden="true" />
                      </IconButton>
                    ) : (
                      <IconButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Reset ${d.model}`}
                        title={builtin ? "Back to the built-in price" : "Clear the price"}
                        onClick={() =>
                          setPrice(d.key, {
                            values: Object.fromEntries(RATE_KEYS.map(([k]) => [k, rateText(builtin, k)])) as Record<RateKey, string>,
                          })
                        }
                      >
                        <RotateCcw aria-hidden="true" />
                      </IconButton>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="lens-an-cfg-sec">
              <div className="lens-an-cfg-h">
                <h4>Budgets</h4>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setBudgets((all) => [
                      ...all,
                      {
                        key: `new-${all.length}-${Date.now()}`,
                        isNew: true,
                        label: "",
                        scopeKind: "agent",
                        period: "daily",
                        limit: "",
                        rule: {
                          id: "",
                          label: "",
                          scopeKind: "agent",
                          scopeId: "",
                          period: "daily",
                          limitUsd: 0,
                          warnAtPct: 80,
                          enabled: true,
                        },
                      },
                    ]);
                    dirty();
                  }}
                >
                  + Budget
                </Button>
              </div>
              <div className="lens-an-cfg-row lens-an-cfg-b lens-an-cfg-hd" aria-hidden="true">
                <span>Applies to</span>
                <span>Scope</span>
                <span>Period</span>
                <span>Limit</span>
                <span />
              </div>
              {budgets.map((d) => (
                <div className="lens-an-cfg-row lens-an-cfg-b" key={d.key} data-testid="an-budget-edit-row">
                  {d.isNew ? (
                    <Input
                      aria-label="Applies to"
                      placeholder="Agent, role, team or project"
                      value={d.label}
                      onChange={(e) => setBudget(d.key, { label: e.target.value })}
                    />
                  ) : (
                    <div className="lens-an-cfg-name">
                      <span>{d.label}</span>
                    </div>
                  )}
                  <Select
                    data-chevron="native"
                    aria-label={`Scope for ${d.label || "new budget"}`}
                    value={d.scopeKind}
                    onChange={(e) => setBudget(d.key, { scopeKind: e.target.value as BudgetScopeKind })}
                  >
                    {SCOPES.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label}
                      </option>
                    ))}
                  </Select>
                  <Select
                    data-chevron="native"
                    aria-label={`Period for ${d.label || "new budget"}`}
                    value={d.period}
                    onChange={(e) => setBudget(d.key, { period: e.target.value as BudgetPeriod })}
                  >
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                  </Select>
                  <Input
                    inputMode="decimal"
                    aria-label={`Limit for ${d.label || "new budget"}`}
                    value={d.limit}
                    onChange={(e) => setBudget(d.key, { limit: e.target.value })}
                  />
                  <IconButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${d.label || "new budget"}`}
                    title="Remove"
                    onClick={() => {
                      setBudgets((all) => all.filter((x) => x.key !== d.key));
                      dirty();
                    }}
                  >
                    <X aria-hidden="true" />
                  </IconButton>
                </div>
              ))}
              <div className="lens-an-cfg-row lens-an-cfg-b lens-an-cfg-alert">
                <div className="lens-an-cfg-name">
                  <span>Alert at</span>
                  <small>percent, for every budget</small>
                </div>
                <Input
                  inputMode="decimal"
                  aria-label="Alert percent"
                  value={alertAt}
                  onChange={(e) => {
                    setAlertAt(e.target.value);
                    dirty();
                  }}
                />
              </div>
            </div>
          </>
        )}
        <div className="lens-an-cfg-foot">
          <span className="lens-an-cfg-note" data-tone={note.tone} role={note.tone === "error" ? "alert" : "status"}>
            {note.text}
          </span>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={!result || saving}>
            <WorkWord busy={saving} failed={note.tone === "error"} words={["Save", "Saving…", "Saved"]} />
          </Button>
        </div>
      </div>
    </section>
  );
}

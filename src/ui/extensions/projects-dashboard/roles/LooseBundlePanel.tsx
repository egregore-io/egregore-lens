import { useCallback, useEffect, useState } from "react";
import { Plus, ShieldCheck, X } from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import type {
  RoleAgentConfigReadResult,
  RoleAgentDriver,
} from "@/ui/extensions/host";
import { SectionHead } from "./RoleParts";

/**
 * Loose MCP / Hub tool grant defaults for a Role (`scope="role:<id>"`) or per-agent
 * overrides & standing-instructions addendum (`scope="agent:<id>"`) (D-115 / D-116).
 *
 * Bundling is strictly for convenience, never shackles: agents inherit role defaults
 * on next boot and can freely allow, deny, or add tools without leaving the role.
 */
export function LooseBundlePanel({
  scope,
  title,
  subtitle,
  projectId,
  roleId,
  agentId,
  driver,
  allowAddendum = false,
}: {
  scope: string;
  title: string;
  subtitle: string;
  projectId: string;
  roleId?: string | null;
  agentId?: string | null;
  driver: RoleAgentDriver | null;
  allowAddendum?: boolean;
}) {
  const [data, setData] = useState<RoleAgentConfigReadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [targetInput, setTargetInput] = useState("");
  const [effectInput, setEffectInput] = useState<"allow" | "deny">("allow");
  const [addendumDraft, setAddendumDraft] = useState("");
  const [addendumDirty, setAddendumDirty] = useState(false);

  const canUse = Boolean(driver?.readAgentConfig && driver?.setAgentConfigScope);

  const reload = useCallback(async () => {
    if (!driver?.readAgentConfig) return;
    setError(null);
    try {
      const next = await driver.readAgentConfig({
        harness: "claude",
        project: projectId,
        role: roleId ?? null,
        agentId: agentId ?? null,
      });
      setData(next);
      const storedInst = next.scopes?.[scope]?.instructions ?? "";
      setAddendumDraft(storedInst);
      setAddendumDirty(false);
    } catch (err) {
      setError(humanErrorMessage(err, "Could not read MCP & tool defaults."));
    }
  }, [agentId, driver, projectId, roleId, scope]);

  useEffect(() => {
    if (!canUse) {
      setData(null);
      return;
    }
    void reload();
  }, [canUse, reload]);

  if (!canUse) return null;

  const ownGrants = data?.scopes?.[scope]?.hubGrants ?? {};
  const effectiveGrants = data?.effective?.provenance?.hubGrants ?? {};
  const allTargets = Array.from(
    new Set([...Object.keys(effectiveGrants), ...Object.keys(ownGrants)]),
  ).sort();
  const sources = data?.effective?.provenance?.instructions?.sources ?? [];

  async function saveGrant(target: string, effect: "allow" | "deny" | null) {
    if (!driver?.setAgentConfigScope) return;
    const clean = target.trim();
    if (!clean) return;
    setBusy(true);
    setError(null);
    try {
      await driver.setAgentConfigScope({
        scope,
        hubGrants: { [clean]: effect },
      });
      setTargetInput("");
      await reload();
    } catch (err) {
      setError(humanErrorMessage(err, "Could not update MCP tool grant."));
    } finally {
      setBusy(false);
    }
  }

  async function saveAddendum() {
    if (!driver?.setAgentConfigScope) return;
    setBusy(true);
    setError(null);
    try {
      const trimmed = addendumDraft.trim();
      await driver.setAgentConfigScope({
        scope,
        ...(trimmed ? { instructions: addendumDraft } : { clearInstructions: true }),
      });
      await reload();
    } catch (err) {
      setError(humanErrorMessage(err, "Could not save per-agent standing instructions."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="lens-roles-bundle" aria-label={title}>
      <SectionHead title={title} count={allTargets.length} />
      <p className="lens-roles-note">{subtitle}</p>
      {error ? <p className="lens-roles-error" role="alert">{error}</p> : null}

      {allTargets.length > 0 ? (
        <ul className="lens-roles-rows" aria-label={`${title} grants`}>
          {allTargets.map((target) => {
            const own = ownGrants[target];
            const eff = effectiveGrants[target];
            const effect = own ?? eff?.effect ?? "allow";
            const inheritedFrom = !own && eff ? eff.source : null;
            return (
              <li key={target} className="lens-roles-row">
                <ShieldCheck size={13} aria-hidden="true" className="lens-roles-muted-ico" />
                <div className="lens-roles-row-mid">
                  <span className="lens-roles-row-title lens-roles-mono">{target}</span>
                  <span className="lens-roles-row-sub">
                    {own
                      ? `${own} · set on ${scope}`
                      : `${effect} · inherited from ${inheritedFrom}`}
                  </span>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void saveGrant(target, effect === "allow" ? "deny" : "allow")}
                >
                  {effect === "allow" ? "Deny" : "Allow"}
                </Button>
                {own ? (
                  <Button
                    size="icon-xs"
                    variant="quiet"
                    disabled={busy}
                    aria-label={`Remove ${target} override`}
                    title="Remove override (inherit default)"
                    onClick={() => void saveGrant(target, null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="lens-roles-empty">No MCP / Hub tool defaults configured at this layer yet.</p>
      )}

      <div className="lens-roles-grant-add">
        <input
          type="text"
          className="lens-roles-grant-input"
          aria-label={`MCP tool or provider for ${scope}`}
          placeholder="provider or provider/tool (e.g. memory, playwright)"
          value={targetInput}
          disabled={busy}
          onChange={(event) => setTargetInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && targetInput.trim()) {
              void saveGrant(targetInput, effectInput);
            }
          }}
        />
        <select
          className="lens-roles-grant-select"
          aria-label="Grant effect"
          value={effectInput}
          disabled={busy}
          onChange={(event) => setEffectInput(event.target.value === "deny" ? "deny" : "allow")}
        >
          <option value="allow">Allow</option>
          <option value="deny">Deny</option>
        </select>
        <Button
          size="xs"
          variant="outline"
          disabled={busy || !targetInput.trim()}
          onClick={() => void saveGrant(targetInput, effectInput)}
        >
          <Plus size={12} aria-hidden="true" /> Add grant
        </Button>
      </div>

      {allowAddendum ? (
        <div className="lens-roles-addendum">
          <div className="lens-roles-nav-head">Per-agent standing instructions addendum (optional)</div>
          <Textarea
            aria-label={`Standing instructions addendum for ${scope}`}
            className="lens-roles-editor lens-roles-editor-sm"
            spellCheck={false}
            placeholder="Optional extra standing instructions for this agent only (does not replace team, project, or role rules)."
            value={addendumDraft}
            disabled={busy}
            onChange={(event) => {
              setAddendumDraft(event.target.value);
              setAddendumDirty(true);
            }}
          />
          <div className="lens-roles-file-foot">
            <span>Changes load on this agent&apos;s next boot (launch, resume, or restart).</span>
            <span className="lens-roles-spacer" />
            <Button
              size="xs"
              variant="primary"
              disabled={busy || !addendumDirty}
              onClick={() => void saveAddendum()}
            >
              {busy ? "Saving…" : "Save addendum"}
            </Button>
          </div>
        </div>
      ) : null}

      {sources.length > 0 ? (
        <p className="lens-roles-note" data-testid={`next-boot-sources-${scope}`}>
          Next boot compiles {sources.length} standing-instruction layer{sources.length > 1 ? "s" : ""}:{" "}
          <span className="lens-roles-mono">{sources.map((s) => s.tier).join(" → ")}</span>.
        </p>
      ) : null}
    </section>
  );
}

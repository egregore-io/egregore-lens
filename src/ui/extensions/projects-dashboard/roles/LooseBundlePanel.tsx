import { useCallback, useEffect, useState } from "react";
import { Lock, Plus, ShieldCheck, X } from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import type {
  RoleAgentConfigReadResult,
  RoleAgentDriver,
  RoleMcpGrantEffectiveResult,
} from "@/ui/extensions/host";
import { SectionHead } from "./RoleParts";

/**
 * Live MCP Hub grants (for `agent:<id>` scopes) & standing-instructions addendum
 * (D-115 / D-116). Nexus MCP Hub is the sole grant authority: Hub grants are
 * read from `mcp_grants_effective` and written strictly through
 * `mcp_grants_{grant,revoke,reset}` (never written to `agentConfig` scopes).
 * Role layers (`role:<id>`) display read-only tool requirements only.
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
  const [hubEffective, setHubEffective] = useState<RoleMcpGrantEffectiveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [targetInput, setTargetInput] = useState("");
  const [effectInput, setEffectInput] = useState<"allow" | "deny">("allow");
  const [addendumDraft, setAddendumDraft] = useState("");
  const [addendumDirty, setAddendumDirty] = useState(false);

  const isAgentScope = Boolean(agentId?.trim());
  const canEditHub = Boolean(
    isAgentScope &&
      driver?.grantMcpAccess &&
      driver?.revokeMcpAccess &&
      driver?.resetMcpAccess,
  );
  const canUse = Boolean(driver?.readAgentConfig && (driver?.setAgentConfigScope || canEditHub));

  const reload = useCallback(async () => {
    if (!driver?.readAgentConfig) return;
    setError(null);
    try {
      const [next, eff] = await Promise.all([
        driver.readAgentConfig({
          harness: "claude",
          project: projectId,
          role: roleId ?? null,
          agentId: agentId ?? null,
        }),
        agentId?.trim() && driver.readMcpGrantsEffective
          ? driver.readMcpGrantsEffective(agentId.trim()).catch(() => null)
          : Promise.resolve(null),
      ]);
      setData(next);
      setHubEffective(eff);
      const storedInst = next.scopes?.[scope]?.instructions ?? "";
      setAddendumDraft(storedInst);
      setAddendumDirty(false);
    } catch (err) {
      setError(humanErrorMessage(err, "Could not read MCP & tool configuration."));
    }
  }, [agentId, driver, projectId, roleId, scope]);

  useEffect(() => {
    if (!canUse) {
      setData(null);
      setHubEffective(null);
      return;
    }
    void reload();
  }, [canUse, reload]);

  useEffect(() => {
    if (!canUse || !isAgentScope || !driver?.subscribeMcpHubChanged) return;
    return driver.subscribeMcpHubChanged(() => {
      void reload();
    });
  }, [canUse, isAgentScope, driver, reload]);

  if (!canUse) return null;

  const sources = data?.effective?.provenance?.instructions?.sources ?? [];

  // For agent scopes: live MCP Hub overrides + providers.
  // For role scopes: strictly read-only legacy/declarative hints.
  const roleHintTargets = isAgentScope
    ? []
    : Array.from(
        new Set([
          ...Object.keys(data?.scopes?.[scope]?.hubGrants ?? {}),
          ...Object.keys(data?.effective?.provenance?.hubGrants ?? {}),
        ]),
      ).sort();

  const liveHubRows = isAgentScope
    ? (() => {
        const overrideByTarget = new Map(
          (hubEffective?.overrides ?? []).map((o) => [o.target, o]),
        );
        const providerById = new Map(
          (hubEffective?.providers ?? []).map((p) => [p.providerId, p]),
        );
        const targets = Array.from(
          new Set([
            ...providerById.keys(),
            ...overrideByTarget.keys(),
          ]),
        ).sort();
        return targets.map((target) => {
          const ov = overrideByTarget.get(target);
          const prov = providerById.get(target);
          const locked = prov
            ? prov.globalEnabled === false || prov.canGrantForAgent === false
            : false;
          const effect: "allow" | "deny" = ov
            ? ov.effect
            : prov
              ? prov.allowed
                ? "allow"
                : "deny"
              : "deny";
          return {
            target,
            effect,
            hasOverride: Boolean(ov),
            locked,
            sub: prov?.reason ?? (ov ? `Live Hub ${ov.effect} override` : "Live Hub default"),
          };
        });
      })()
    : [];

  async function saveHubGrant(target: string, effect: "allow" | "deny" | null) {
    const cleanAgent = agentId?.trim();
    const clean = target.trim();
    if (!cleanAgent || !clean || !canEditHub || !driver) return;
    setBusy(true);
    setError(null);
    try {
      const expectedRevision = hubEffective?.revision;
      if (effect === "allow") {
        await driver.grantMcpAccess!({ agent: cleanAgent, target: clean, expectedRevision });
      } else if (effect === "deny") {
        await driver.revokeMcpAccess!({ agent: cleanAgent, target: clean, expectedRevision });
      } else {
        await driver.resetMcpAccess!({ agent: cleanAgent, target: clean, expectedRevision });
      }
      setTargetInput("");
      await reload();
    } catch (err) {
      setError(humanErrorMessage(err, "Could not update live MCP Hub grant."));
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
      <SectionHead
        title={title}
        count={isAgentScope ? liveHubRows.length : roleHintTargets.length}
      />
      <p className="lens-roles-note">{subtitle}</p>
      {error ? <p className="lens-roles-error" role="alert">{error}</p> : null}

      {isAgentScope ? (
        <>
          {liveHubRows.length > 0 ? (
            <ul className="lens-roles-rows" aria-label={`${title} grants`}>
              {liveHubRows.map((row) => (
                <li key={row.target} className="lens-roles-row">
                  {row.locked ? (
                    <Lock size={13} aria-hidden="true" className="lens-roles-muted-ico" />
                  ) : (
                    <ShieldCheck size={13} aria-hidden="true" className="lens-roles-muted-ico" />
                  )}
                  <div className="lens-roles-row-mid">
                    <span className="lens-roles-row-title lens-roles-mono">{row.target}</span>
                    <span className="lens-roles-row-sub">
                      {row.effect} · {row.sub}
                    </span>
                  </div>
                  {canEditHub ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || (row.effect !== "allow" && row.locked)}
                      onClick={() =>
                        void saveHubGrant(row.target, row.effect === "allow" ? "deny" : "allow")
                      }
                    >
                      {row.effect === "allow" ? "Deny" : "Allow"}
                    </Button>
                  ) : null}
                  {canEditHub && row.hasOverride ? (
                    <Button
                      size="icon-xs"
                      variant="quiet"
                      disabled={busy}
                      aria-label={`Remove ${row.target} override`}
                      title="Reset live Hub override to default"
                      onClick={() => void saveHubGrant(row.target, null)}
                    >
                      <X size={12} aria-hidden="true" />
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="lens-roles-empty">
              No live MCP Hub grants reported for this agent yet.
            </p>
          )}

          {canEditHub ? (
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
                    void saveHubGrant(targetInput, effectInput);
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
                onClick={() => void saveHubGrant(targetInput, effectInput)}
              >
                <Plus size={12} aria-hidden="true" /> Add grant
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <>
          {roleHintTargets.length > 0 ? (
            <ul className="lens-roles-rows" aria-label={`${title} requirements`}>
              {roleHintTargets.map((target) => (
                <li key={target} className="lens-roles-row">
                  <ShieldCheck size={13} aria-hidden="true" className="lens-roles-muted-ico" />
                  <div className="lens-roles-row-mid">
                    <span className="lens-roles-row-title lens-roles-mono">{target}</span>
                    <span className="lens-roles-row-sub">
                      Role tool requirement (read-only · managed in Nexus MCP Hub)
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="lens-roles-empty">
              MCP Hub access is managed live per agent and globally in Nexus MCP Hub.
            </p>
          )}
        </>
      )}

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

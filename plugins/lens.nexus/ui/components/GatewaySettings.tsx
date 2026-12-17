// Settings · Gateway connection (v5): where Lens connects, a test that does
// not save, and the related connection pages.
import { AccessLead, NodeDiagram, InsetBox } from "./access/AccessKit";
import { FormField } from "@/ui/design/patterns/forms";
import { useEffect, useState } from "react";
import { LogIn, Monitor, Network, RadioTower, Server, Smartphone } from "lucide-react";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import { useLocalNode } from "./DashboardActivity";
import {
  ListRow,
  Panel,
  StatusPill,
} from "./kit";
import "./nexusManager.css";

type Probe = {
  reachable: boolean;
  latencyMs?: number | null;
  name?: string | null;
  status?: "ok" | "degraded" | null;
  error?: string | null;
};
type TestState =
  | { kind: "idle" }
  | { kind: "testing" }
  | { kind: "done"; probe: Probe }
  | { kind: "unavailable" }
  | { kind: "failed"; message: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLocalGateway(url: string | null | undefined) {
  if (!url) return true;
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** The backend has no probe-only command until the Gateway probe ticket lands. */
function missingCommand(err: unknown) {
  const text = err instanceof Error ? err.message : String(err);
  return /unknown command|not found|no such command|unsupported|not registered/i.test(text);
}

export function GatewaySettings({
  ui,
  onSetGateway,
  onDevices,
}: {
  ui: NexusUi;
  onSetGateway: (url: string | null) => Promise<void>;
  onDevices: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const status = snapshot.status;
  const current = status?.gatewayUrl ?? status?.offlineGatewayUrl ?? null;
  const connected = Boolean(status?.connected && !snapshot.gatewayOffline);
  const node = useLocalNode(ui, connected ? current : null);
  const machine = node || current?.replace(/^https?:\/\//i, "").replace(/\/+$/, "") || "this machine";
  const local = isLocalGateway(current);

  const [mode, setMode] = useState<"auto" | "custom">("auto");
  const [address, setAddress] = useState(current ?? "");
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [latency, setLatency] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "good" | "error"; text: string } | null>(null);
  useEffect(() => {
    setAddress((prev) => (prev ? prev : current ?? ""));
  }, [current]);

  const target = mode === "auto" ? current : address.trim();
  const runTest = async () => {
    if (!target) return;
    setTest({ kind: "testing" });
    try {
      const probe = await ui.ctx.backend.invoke<Probe>("gateway_probe", { url: target });
      setTest({ kind: "done", probe });
      if (probe.reachable && typeof probe.latencyMs === "number" && target === current)
        setLatency(probe.latencyMs);
    } catch (err) {
      setTest(
        missingCommand(err)
          ? { kind: "unavailable" }
          : { kind: "failed", message: err instanceof Error ? err.message : String(err) },
      );
    }
  };
  const save = async () => {
    setSaving(true);
    setNotice(null);
    try {
      await onSetGateway(mode === "auto" ? null : address.trim());
      setNotice({
        tone: "good",
        text: mode === "auto" ? "Lens finds the Gateway automatically." : "Gateway address saved.",
      });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const body = connected
    ? `${local ? "Running on this machine." : `Reached at ${machine}.`}${
        latency !== null ? ` Last response ${Math.round(latency)} ms ago.` : ""
      }`
    : "Lens keeps trying. Check the address below.";
  return (
    <div className="nx-settings-stack" data-testid="nexus-settings-gateway">
      <AccessLead
        eyebrow={local ? "Local gateway" : "Remote gateway"}
        title={connected ? `Connected to ${machine}` : `Can't reach ${machine}`}
        body={body}
        action={
          <StatusPill tone={connected ? "good" : "warning"}>
            {connected ? "Connected" : snapshot.loading ? "Connecting" : "Offline"}
          </StatusPill>
        }
        diagram={
          <NodeDiagram
            nodes={[<Monitor size={22} />, <RadioTower size={22} />, <Server size={22} />]}
          />
        }
      />
      <div className="nx-split">
        <Panel data-settings-row="connection" title="Connection">
          <div className="nx-mgr-form">
            <FormField className="nx-field" label="Discovery">
              <Select
                value={mode}
                disabled={saving}
                onChange={(event) => {
                  setMode(event.currentTarget.value === "custom" ? "custom" : "auto");
                  setTest({ kind: "idle" });
                  setNotice(null);
                }}
              >
                <option value="auto">Automatic</option>
                <option value="custom">Custom address</option>
              </Select>
            </FormField>
            <FormField className="nx-field" label="Gateway address">
              <Input
                aria-label="Gateway address"
                placeholder="http://gateway-host:4100"
                value={mode === "auto" ? current ?? "" : address}
                readOnly={mode === "auto"}
                disabled={saving}
                onChange={(event) => {
                  setAddress(event.currentTarget.value);
                  setTest({ kind: "idle" });
                }}
              />
            </FormField>
            <div className="nx-page-actions">
              <Button
                variant="primary"
                disabled={!target || test.kind === "testing"}
                onClick={() => void runTest()}
              >
                {test.kind === "testing" ? "Testing…" : "Test connection"}
              </Button>
              <Button
                variant="outline"
                disabled={saving || (mode === "custom" && !address.trim())}
                onClick={() => void save()}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
            {test.kind === "done" ? (
              <InsetBox role="status" className="nx-test-result">
                <span className="nx-mgr-inline">
                  <StatusPill
                    tone={
                      !test.probe.reachable
                        ? "warning"
                        : test.probe.status === "degraded"
                          ? "warning"
                          : "good"
                    }
                  >
                    {!test.probe.reachable
                      ? "Gateway unreachable"
                      : test.probe.status === "degraded"
                        ? "Gateway degraded"
                        : "Gateway reachable"}
                  </StatusPill>
                  {[
                    test.probe.reachable && typeof test.probe.latencyMs === "number"
                      ? `${Math.round(test.probe.latencyMs)} ms`
                      : null,
                    test.probe.error?.trim() || null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || null}
                </span>
              </InsetBox>
            ) : test.kind === "unavailable" ? (
              <InsetBox role="status">
                Testing without saving isn't available on this Gateway yet. Save checks the address
                before it connects.
              </InsetBox>
            ) : test.kind === "failed" ? (
              <InsetBox role="alert">{test.message}</InsetBox>
            ) : null}
            {notice ? (
              <p className="nx-panel-note" role={notice.tone === "error" ? "alert" : "status"}>
                {notice.text}
              </p>
            ) : null}
          </div>
        </Panel>
        <Panel data-settings-row="options" title="Connection options">
          <ListRow
            leading={<Smartphone size={17} aria-hidden="true" />}
            title="Remote access"
            subtitle="Manage phones and browsers"
            chevron
            onClick={onDevices}
          />
          <ListRow
            leading={<Network size={17} aria-hidden="true" />}
            title="Linked machines"
            subtitle="Manage other Gateways"
            chevron
            onClick={() => ui.ctx.nav.openSurface("nexus", { view: "links" }, { title: "Nexus" })}
          />
          <ListRow
            leading={<LogIn size={17} aria-hidden="true" />}
            title="Reconnect"
            subtitle="Sign in to send messages"
            chevron
            onClick={() =>
              ui.ctx.nav.openSurface("nexus", { view: "dashboard", signin: "1" }, { title: "Nexus" })
            }
          />
        </Panel>
      </div>
    </div>
  );
}

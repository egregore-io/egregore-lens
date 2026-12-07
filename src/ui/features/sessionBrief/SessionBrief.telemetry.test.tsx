// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionBrief } from "./SessionBrief";
import type { SessionBriefContract } from "./contract";
afterEach(cleanup);

it("seats telemetry persistently without replacing Compact or duplicating context numbers", async () => {
  const compact = vi.fn().mockRejectedValueOnce(new Error("binding changed")).mockResolvedValue(undefined);
  const contract: SessionBriefContract = {
    hero: { name: "Bravo", avatar: { kind: "identicon", seed: "Bravo" }, status: { state: "online", label: "Online" },
      model: { id: "native-model" }, provenance: { id: "nexus", logo: { kind: "text", value: "N" }, title: "Nexus" } },
    context: { compact }, tasks: { subagents: [], background: [] }, session: [], details: [],
    drilldown: { latest: [], history: { initial: [] }, search: async () => [] },
  };
  Object.assign(contract, { telemetry: { rows: [{ id: "context", label: "Context", status: "observed", capability: "supported",
    summary: "75% remaining · native", freshness: "snapshot", details: [] }] } });
  render(<SessionBrief contract={contract} />);
  expect(screen.getByText("75% remaining · native")).toBeTruthy();
  expect(screen.queryByText("not reported")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Compact" }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Compact" }).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Compact" }));
  expect(await screen.findByRole("button", { name: "Compact sent" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /Details/ }));
  expect(screen.getByText("75% remaining · native")).toBeTruthy();
  expect(compact).toHaveBeenCalledTimes(2);
});

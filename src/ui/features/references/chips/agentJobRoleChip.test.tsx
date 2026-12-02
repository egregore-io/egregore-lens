// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import { registerScopedReferenceKind } from "../references";
import { resetReferenceDataForTests } from "./referenceData";
import {
  resetJobRolesStoreForTest,
  updateJobRole,
} from "@/stores/workbench/appChrome/jobRolesSettings";

const GATEWAY = { gateway: "http://g" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  window.localStorage.clear();
  resetJobRolesStoreForTest();
  resetReferenceDataForTests();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  window.localStorage.clear();
  resetJobRolesStoreForTest();
  vi.unstubAllGlobals();
  await act(async () => undefined);
});

describe("@agent chip jobRole metadata (T-646)", () => {
  it("renders zero role pills on agent chip, exposes hover title with resolved role, and shows Job role + Auth role in AgentPeekCard", async () => {
    disposers.push(
      registerScopedReferenceKind({
        id: "test.nexus/agent-role",
        grammar: { type: "sigil-name", sigil: "@" },
        provider: {
          index: (scope) =>
            scope.gateway === GATEWAY.gateway
              ? new Map([
                  [
                    "nel",
                    {
                      id: "g\na_nel\ns_nel",
                      label: "nel",
                      jobRole: "builder-ui",
                    },
                  ],
                ])
              : null,
          confirm: (token) => ({ target: token }),
          peek: () => ({
            type: "agent",
            name: "nel",
            harness: "codex",
            jobRole: "builder-ui",
            authRole: "agent",
            state: "online",
            work: "Working on T-646",
          }),
        },
        open: () => true,
      }),
    );

    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="Ping @nel about the layout." />
      </ReferenceScope>,
    );

    const chip = screen.getByRole("button", { name: "@nel" });
    // ZERO role pills inside the chip.
    expect(chip.textContent).not.toContain("Builder UI");
    expect(chip.getAttribute("title")).toBe("nel · Builder UI");

    // Live-updates hover title when Settings renames the role.
    act(() => {
      updateJobRole("builder-ui", { label: "UI Specialist" });
    });
    expect(chip.getAttribute("title")).toBe("nel · UI Specialist");

    // Hover opens AgentPeekCard with separate Job role and Auth role metadata.
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });

    const rolesMeta = await screen.findByTestId("agent-peek-roles-meta", {}, { timeout: 2000 });
    await waitFor(() => {
      expect(rolesMeta.textContent).toContain("Job role");
      expect(rolesMeta.textContent).toContain("UI Specialist");
      expect(rolesMeta.textContent).toContain("Auth role");
      expect(rolesMeta.textContent).toContain("agent");
    });
  });
});

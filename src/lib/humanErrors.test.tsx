// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { humanErrorMessage } from "./humanErrors";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";

describe("humanErrorMessage", () => {
  it("strips Electron IPC wrappers, Python exception classes, and wire command prefixes", () => {
    const raw =
      "Error invoking remote method 'lens:invoke': Error: PluginCommandError: projects.action_items_update: Ticket not found";
    expect(humanErrorMessage(new Error(raw))).toBe("Ticket not found");
  });

  it("extracts readable messages from raw Nexus Gateway HTTP JSON errors", () => {
    const withMsg =
      'nexus gateway 403 on /api/v1/accounts: {"error":"forbidden","message":"This account lacks admin access."}';
    expect(humanErrorMessage(withMsg)).toBe("This account lacks admin access.");

    const emptyBody = "nexus gateway 403 on /api/v1/accounts: {}";
    expect(humanErrorMessage(emptyBody)).toBe("You do not have permission for this action.");

    const unreachable = "nexus gateway unreachable at http://127.0.0.1:4190/api/v1/status: Connection refused";
    expect(humanErrorMessage(unreachable)).toBe(
      "Couldn't reach the Nexus Gateway. Check that it is running and try again.",
    );
  });

  it("translates bridge queue busy, timeout, and not-admitted errors", () => {
    expect(
      humanErrorMessage(new Error("Electron bridge is busy (invoke queue capacity exceeded)")),
    ).toBe("Lens is busy right now. Please try again in a moment.");
    expect(humanErrorMessage(new Error("projects.list timed out after 15000ms"))).toBe(
      "The request timed out. Please try again.",
    );
    expect(humanErrorMessage(new Error("projects.list was not admitted"))).toBe(
      "The request could not be accepted right now.",
    );
  });

  it("hides JS runtime exception internals and collapses Python tracebacks", () => {
    expect(
      humanErrorMessage(
        new TypeError("Cannot read properties of undefined (reading 'slug')"),
        "Could not load page.",
      ),
    ).toBe("Could not load page.");

    const traceback = [
      "Traceback (most recent call last):",
      '  File "/app/lens/domains/projects.py", line 42, in run',
      "ValueError: Project title cannot be empty.",
    ].join("\n");
    expect(humanErrorMessage(traceback)).toBe("Project title cannot be empty.");
  });

  it("hides duplicate-ticket wire codes, ticket IDs, and PAYLOAD JSON blobs", () => {
    const raw =
      '[lens:duplicate_ticket_blocked] Possible duplicate of T-12, T-34; choose add_update, link_and_create, or create_distinct with a reason. PAYLOAD:{"code":"duplicate_ticket_blocked","matches":[{"item_id":"comment:p1:plans:demo","ref":"T-12"}]}';
    const shown = humanErrorMessage(raw, "Could not save task.");
    expect(shown).toBe("A similar task already exists on the board.");
    expect(shown).not.toContain("PAYLOAD");
    expect(shown).not.toContain("T-12");
    expect(shown).not.toContain("{");

    const otherPayload =
      '[lens:storage_busy] The database is busy. PAYLOAD:{"detail":"raw internal"}';
    expect(humanErrorMessage(otherPayload)).toBe("The database is busy.");
  });

  it("translates Nexus idempotency-mismatch, startup-wait, and uncertain-retry refusals into plain words", () => {
    const idempotency = humanErrorMessage(
      new Error("idempotency key already belongs to a different command request"),
    );
    expect(idempotency).toMatch(/agent's session changed/i);
    expect(idempotency).not.toContain("idempotency key");

    expect(
      humanErrorMessage(
        "expectedSessionId/expectedRuntimeId did not become active before the agent startup wait expired",
      ),
    ).toBe("The agent did not finish starting up in time.");

    expect(
      humanErrorMessage("cannot retry a prompt whose delivery outcome is uncertain"),
    ).toMatch(/couldn't confirm whether this message arrived/i);
  });

  it("never shows a Gateway address, command name or candidate list", () => {
    const raw =
      "nexus.inbox_times failed: no healthy nexus gateway — candidates tried: legacy: http://127.0.0.1:4551 (failed health)";
    const shown = humanErrorMessage(raw);
    expect(shown).toBe("The local Nexus service is not reachable right now.");
    expect(shown).not.toMatch(/127\.0\.0\.1|candidates tried|inbox_times|nexus\./i);
  });
});

describe("RegionErrorBoundary", () => {
  it("shows calm recovery copy and keeps raw error message inside collapsed Technical details", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Boom(): null {
      throw new Error("Cannot read properties of undefined (reading 'columns')");
    }
    try {
      const { container } = render(
        <RegionErrorBoundary label="Board">
          <Boom />
        </RegionErrorBoundary>,
      );
      expect(screen.getByText("This panel ran into a problem.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Open again" })).toBeTruthy();
      const details = container.querySelector("details");
      expect(details).toBeTruthy();
      expect(details?.hasAttribute("open")).toBe(false);
      expect(details?.textContent).toContain("Technical details");
      expect(details?.textContent).toContain("Cannot read properties of undefined");
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

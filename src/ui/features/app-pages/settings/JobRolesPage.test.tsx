// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobRolesPage } from "./JobRolesPage";
import {
  clearSettingsContributionsForTest,
  getSettingsContributionById,
} from "./settingsContribution";
import {
  nativeSettingsRenderers,
  registerNativeSettingsContributions,
} from "./nativeSettingsContributions";
import {
  DEFAULT_JOB_ROLES,
  readJobRoles,
  resetJobRolesStoreForTest,
} from "@/stores/workbench/appChrome/jobRolesSettings";

describe("JobRolesPage", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetJobRolesStoreForTest();
    clearSettingsContributionsForTest();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    resetJobRolesStoreForTest();
    clearSettingsContributionsForTest();
  });

  it("registers job-roles in native settings contributions", () => {
    registerNativeSettingsContributions();
    expect(getSettingsContributionById("core.job-roles")).toMatchObject({
      owner: "core",
      title: "Job roles",
      route: { pageId: "job-roles" },
      rail: { label: "Job roles", icon: "job-roles" },
      render: { componentId: "job-roles" },
    });
    expect(nativeSettingsRenderers).toHaveProperty("job-roles", JobRolesPage);
  });

  it("renders the 9 default roles and Gateway auth role separation copy", () => {
    render(<JobRolesPage />);

    for (const role of DEFAULT_JOB_ROLES) {
      expect(screen.getByTestId(`job-role-row-${role.id}`)).toBeTruthy();
      expect(screen.getByText(role.label)).toBeTruthy();
    }
    expect(screen.getByText("9 roles")).toBeTruthy();
    expect(
      screen.getByText(/Control Center → Roles/i),
    ).toBeTruthy();
    registerNativeSettingsContributions();
    expect(
      getSettingsContributionById("core.job-roles")?.description,
    ).toBe("Roles describe what an agent is for. They never limit what it can do.");
    expect(
      screen.getByText(/Gateway access permissions/i),
    ).toBeTruthy();
    expect(screen.queryByText("builder-backend")).toBeNull();
  });

  it("supports adding a role with inline validation for empty and duplicate names", () => {
    render(<JobRolesPage />);

    const input = screen.getByLabelText("New job role name");
    const addButton = screen.getByRole("button", { name: /add role/i });

    // Empty submission shows alert & aria-invalid.
    fireEvent.click(addButton);
    expect(screen.getByRole("alert").textContent).toMatch(/empty/i);
    expect(input.getAttribute("aria-invalid")).toBe("true");

    // Duplicate submission shows alert.
    fireEvent.change(input, { target: { value: "pm" } });
    fireEvent.click(addButton);
    expect(screen.getByRole("alert").textContent).toMatch(/already exists/i);
    expect(input.getAttribute("aria-invalid")).toBe("true");

    // Pick icon & color, then submit valid new role.
    fireEvent.click(screen.getByRole("button", { name: "Pick icon and color for new role" }));
    fireEvent.click(screen.getByRole("button", { name: "Green color" }));
    fireEvent.click(screen.getByRole("button", { name: "Wrench icon" }));

    fireEvent.change(input, { target: { value: "Security Lead" } });
    fireEvent.click(addButton);

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("job-role-row-security-lead")).toBeTruthy();
    expect(screen.getByText("10 roles")).toBeTruthy();
    expect(readJobRoles().find((r) => r.id === "security-lead")).toEqual({
      id: "security-lead",
      label: "Security Lead",
      icon: "wrench",
      color: "green",
    });
  });

  it("supports inline rename (Enter saves, Escape cancels, inline validation) and live icon/color update", () => {
    render(<JobRolesPage />);

    const row = screen.getByTestId("job-role-row-designer");
    fireEvent.click(within(row).getByRole("button", { name: "Rename Designer" }));

    const renameInput = screen.getByLabelText("Edit Designer name");
    // Empty rename triggers inline error.
    fireEvent.change(renameInput, { target: { value: "   " } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toMatch(/empty/i);

    // Editing clears previous inline error before re-validating.
    fireEvent.change(renameInput, { target: { value: "PM" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toMatch(/already exists/i);

    // Escape cancels without modifying stored role and restores focus to Rename button.
    fireEvent.keyDown(renameInput, { key: "Escape" });
    expect(screen.queryByLabelText("Edit Designer name")).toBeNull();
    expect(readJobRoles().find((r) => r.id === "designer")?.label).toBe("Designer");
    expect(document.activeElement).toBe(
      within(screen.getByTestId("job-role-row-designer")).getByRole("button", { name: "Rename Designer" }),
    );

    // Re-open and save valid rename; focus returns to updated Rename button.
    fireEvent.click(within(row).getByRole("button", { name: "Rename Designer" }));
    const renameInput2 = screen.getByLabelText("Edit Designer name");
    fireEvent.change(renameInput2, { target: { value: "Product Designer" } });
    fireEvent.keyDown(renameInput2, { key: "Enter" });
    expect(readJobRoles().find((r) => r.id === "designer")?.label).toBe("Product Designer");
    expect(document.activeElement).toBe(
      within(screen.getByTestId("job-role-row-designer")).getByRole("button", {
        name: "Rename Product Designer",
      }),
    );

    // Live icon & color update on existing row.
    const updatedRow = screen.getByTestId("job-role-row-designer");
    fireEvent.click(
      within(updatedRow).getByRole("button", { name: "Change icon and color for Product Designer" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Purple color" }));
    fireEvent.click(screen.getByRole("button", { name: "Sparkles icon" }));
    expect(readJobRoles().find((r) => r.id === "designer")).toEqual({
      id: "designer",
      label: "Product Designer",
      icon: "sparkles",
      color: "purple",
    });
  });

  it("supports deleting all roles and resetting defaults", () => {
    render(<JobRolesPage />);

    for (const role of DEFAULT_JOB_ROLES) {
      fireEvent.click(screen.getByRole("button", { name: `Delete ${role.label}` }));
    }
    expect(readJobRoles()).toEqual([]);
    expect(screen.getByText("0 roles")).toBeTruthy();
    expect(screen.getByText(/No job roles configured/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /reset defaults/i }));
    expect(readJobRoles()).toEqual(DEFAULT_JOB_ROLES);
    expect(screen.getByText("9 roles")).toBeTruthy();
  });

  it("shows an Undo banner on delete and restores the exact deleted role and ID", () => {
    render(<JobRolesPage />);

    const reviewerRow = screen.getByTestId("job-role-row-reviewer");
    fireEvent.click(within(reviewerRow).getByRole("button", { name: "Delete Reviewer" }));

    expect(screen.queryByTestId("job-role-row-reviewer")).toBeNull();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Reviewer");
    expect(status.textContent).toContain("Unassigned");

    fireEvent.click(within(status).getByRole("button", { name: /undo/i }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByTestId("job-role-row-reviewer")).toBeTruthy();
    expect(readJobRoles()[4]).toEqual(DEFAULT_JOB_ROLES[4]);
  });
});

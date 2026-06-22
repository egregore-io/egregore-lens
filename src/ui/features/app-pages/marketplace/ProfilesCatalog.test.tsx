// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { ProfilesCatalog } from "./ProfilesCatalog";

const baseProps = {
  activeProfile: null,
  activeScaffoldProfileId: "",
  creatingAgent: false,
  creatingScaffold: false,
  deletingProfileId: null,
  loading: false,
  onCreateAgent: () => {},
  onCreateScaffoldProfile: () => {},
  onDeleteAgent: () => {},
  onDeleteScaffoldProfile: () => {},
  onOpenCurrentAgent: () => {},
  onOpenAgent: () => {},
  onOpenScaffoldProfile: () => {},
  onSwitchAgent: () => {},
  profileByScaffoldProfileId: new Map(),
  profiles: [],
  scaffoldProfiles: [],
  switchingProfileId: null,
};

describe("ProfilesCatalog skeleton", () => {
  afterEach(() => { cleanup(); });

  it("shows skeleton when loading with no profiles", () => {
    render(<ProfilesCatalog {...baseProps} loading={true} profiles={[]} scaffoldProfiles={[]} />);
    // Should have at least one role=status for skeleton
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
  });

  it("shows empty grid when loaded with no profiles", () => {
    render(<ProfilesCatalog {...baseProps} loading={false} profiles={[]} scaffoldProfiles={[]} />);
    expect(screen.queryByRole("status")).toBeNull();
  });
});

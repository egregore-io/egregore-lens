// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { ScaffoldsMarketplace } from "./ScaffoldsMarketplace";

const baseProps = {
  activeScaffolds: new Set<string>(),
  filteredScaffolds: [],
  loading: false,
  onAddScaffold: () => {},
  onOpenScaffold: () => {},
  onQueryChange: () => {},
  onRemoveScaffold: () => {},
  query: "",
  savingId: null,
  schemaById: new Map(),
  surfaceById: new Map(),
};

describe("ScaffoldsMarketplace skeleton", () => {
  afterEach(() => { cleanup(); });

  it("shows skeleton when loading with no scaffolds", () => {
    render(<ScaffoldsMarketplace {...baseProps} loading={true} filteredScaffolds={[]} />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("does not show skeleton when loaded", () => {
    render(<ScaffoldsMarketplace {...baseProps} loading={false} filteredScaffolds={[]} />);
    expect(screen.queryByRole("status")).toBeNull();
  });
});

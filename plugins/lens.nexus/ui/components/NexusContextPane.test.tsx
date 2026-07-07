// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SurfaceRenderProps } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { makeNexusContextPane } from "./NexusContextPane";

afterEach(cleanup);

const props = (paneContextBinding?: SurfaceRenderProps["paneContextBinding"]): SurfaceRenderProps => ({
  params: {},
  active: true,
  updateParams: () => {},
  ...(paneContextBinding ? { paneContextBinding } : {}),
});

describe("NexusContextPane (read-only C16 context consumer)", () => {
  it("renders the spawned-from subject from props.paneContextBinding", () => {
    const Pane = makeNexusContextPane({} as NexusUi);
    render(<Pane {...props({ subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens", label: "#egregore-lens" } })} />);
    expect(screen.getByText(/#egregore-lens/)).toBeTruthy();
    expect(screen.getByText(/lens\.plugins\.nexus\.thread/)).toBeTruthy();
  });
  it("shows a neutral empty state when no context is present (never crashes)", () => {
    const Pane = makeNexusContextPane({} as NexusUi);
    render(<Pane {...props(undefined)} />);
    expect(screen.getByText(/No source context/i)).toBeTruthy();
  });
});

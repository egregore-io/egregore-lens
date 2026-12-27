// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AgentGrants } from "../agentShared";
import { StandingRules } from "./StandingRules";

afterEach(cleanup);
const show = (instructions?: string) => {
  const write = vi.fn();
  const grants = { readOnly: false, write, config: { scopes: { "agent:a_1": { instructions } } } } as unknown as AgentGrants;
  const { container } = render(<StandingRules agentId="a_1" name="Willa" grants={grants} />);
  return { write, container };
};

it("shows what the agent keeps in mind, and changes it for its next start", () => {
  const { write } = show("Answer short.");
  expect(screen.getByText("Answer short.")).toBeTruthy();
  fireEvent.click(screen.getByText("Change"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Never push." } });
  fireEvent.click(screen.getByText("Save"));
  expect(write).toHaveBeenCalledWith({ scope: "agent:a_1", instructions: "Never push." });
  fireEvent.click(screen.getByText("Change"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: " " } });
  fireEvent.click(screen.getByText("Save"));
  expect(write).toHaveBeenLastCalledWith({ scope: "agent:a_1", clearInstructions: true });
});

it("adds nothing to a profile without rules in the other designs", () => {
  expect(show().container.childElementCount).toBe(0);
});

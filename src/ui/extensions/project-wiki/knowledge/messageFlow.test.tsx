// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { canonicalJson, canonicalTargetDigest } from "@/host/bridgeLive";
import { colouredCode } from "./colouredCode";
import { FollowMessage } from "./FollowMessage";
import { canonical, commandOf, digestOf, FLOWS, flowAsText } from "./messageFlow";

const STEPS = [...new Set(FLOWS.flatMap(flow => [...flow.steps, ...flow.troubles.flatMap(trouble => trouble.steps)]))];
const OURS = STEPS.filter(step => step.repository === "Lens");

beforeAll(() => { window.matchMedia = (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as never; });
afterEach(cleanup);

describe("what the page says about the code", () => {
  // A failure here means that the code has moved on: read the step again and correct the page in the same change.
  it.each(OURS.map(step => [step.fn, step] as const))("finds %s and its lines in the file it names", (_name, step) => {
    expect(existsSync(step.file), step.file).toBe(true);
    const file = readFileSync(step.file, "utf8");
    expect(file).toContain(step.fn.slice(step.fn.lastIndexOf(".") + 1));
    const missing = (step.code ?? "").split("\n").map(line => line.trim()).filter(line => line && line !== "…" && !file.includes(line));
    expect(missing).toEqual([]);
  });
  it("makes the same digest as Lens does", async () => {
    for (const text of ["Please check the tests.", "\"Größe\" \\ 名前 🙂", ""]) {
      expect(canonical(commandOf(text))).toBe(canonicalJson(commandOf(text)));
      expect(await digestOf(text)).toBe(canonicalTargetDigest(commandOf(text)));
    }
  });
  it("leaves every letter of the code as it is", () => {
    const text = (nodes: ReturnType<typeof colouredCode>) => nodes.map(node => (typeof node === "string" ? node : (node as { props: { children: string } }).props.children)).join("");
    for (const { code, file } of STEPS) if (code) expect(text(colouredCode(file, code))).toBe(code);
  });
  it("says everything in the plain text too", () => {
    const text = flowAsText();
    for (const step of STEPS) for (const part of [step.fn, step.file, step.does, step.why ?? ""]) expect(text).toContain(part);
  });
});

describe("following a message", () => {
  const heading = () => screen.getByRole("heading", { level: 4 }).textContent;
  it("goes step by step, with the keys too, and stops at both ends", () => {
    const { container } = render(<FollowMessage />);
    const steps = FLOWS[0].steps;
    expect(heading()).toBe(steps[0].fn);
    fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    fireEvent.keyDown(container.querySelector(".kb-flow")!, { key: "ArrowRight" });
    expect(heading()).toBe(steps[2].fn);
    for (let more = 0; more < 20; more += 1) fireEvent.keyDown(container.querySelector(".kb-flow")!, { key: "ArrowRight" });
    expect(heading()).toBe(steps.at(-1)!.fn);
  });
  it("carries what one writes", () => {
    const { container } = render(<FollowMessage />);
    fireEvent.change(screen.getByLabelText("Your message"), { target: { value: "Good morning" } });
    expect(container.querySelector(".kb-flow-step")!.textContent).toContain("Good morning");
  });
  it("begins just before the trouble and leaves it again", () => {
    render(<FollowMessage />);
    const press = () => fireEvent.click(screen.getByRole("button", { name: "Modified in transit" }));
    press();
    fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    expect(screen.getAllByText(/target_digest_mismatch/).length).toBeGreaterThan(0);
    press();
    expect(heading()).toBe(FLOWS[0].steps[0].fn);
  });
});

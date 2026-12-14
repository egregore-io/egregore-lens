// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SourceMappedMarkdown } from "../../explorer/SourceMappedMarkdown";
import StreamdownMarkdown from "./StreamdownMarkdown";

const draw = vi.hoisted(() => vi.fn());
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), render: draw } }));
afterEach(() => { cleanup(); draw.mockReset(); });

const diagram = "flowchart LR\n  A --> B";
const fenced = (text: string) => ["```mermaid", text, "```"].join("\n");

it.each(["Files", "chat"])("draws a Mermaid fence in %s without inserting SVG markup into the page", async surface => {
  draw.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>diagram</text></svg>' });
  const text = fenced(diagram);
  render(surface === "Files" ? <SourceMappedMarkdown markdown={text} /> : <StreamdownMarkdown content={text} />);
  const img = await screen.findByRole("img", { name: "Mermaid diagram" }, { timeout: 4000 });
  expect(img.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  expect(draw.mock.calls[0][1]).toBe(diagram);
  fireEvent.click(screen.getByRole("button", { name: "Enlarge diagram" }));
  fireEvent.click(screen.getByRole("button", { name: "Fit diagram" }));
  expect(draw).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
});

it("keeps broken source readable and reports failure", async () => {
  draw.mockRejectedValue(new Error("parse failed"));
  render(<StreamdownMarkdown content={fenced("bad chart")} />);
  expect(await screen.findByText(/Could not render Mermaid/)).toBeTruthy();
  expect(screen.getByText("bad chart")).toBeTruthy();
});

it("leaves ordinary code alone", async () => {
  render(<StreamdownMarkdown content={fenced("plain").replace("mermaid", "text")} />);
  expect(await screen.findByText("plain")).toBeTruthy();
  expect(draw).not.toHaveBeenCalled();
});

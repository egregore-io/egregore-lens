// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VideoEditor } from "./VideoEditor";
import { FRAMES, picture, sample, timecode } from "./cut";

afterEach(cleanup);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const slider = (name: string) => screen.getByRole("slider", { name });
const value = (name: string) => Number(slider(name).getAttribute("aria-valuenow"));
const move = (name: string, key: string, shiftKey = false) =>
  fireEvent.keyDown(slider(name), { key, shiftKey });

describe("Video range review", () => {
  it("opens the review and picture controls above a previously scrolled queue", () => {
    const { container } = render(<VideoEditor />);
    const inspector = container.querySelector("aside")!;
    inspector.scrollTop = 300;
    click("Compare");
    expect(inspector.scrollTop).toBe(0);
    inspector.scrollTop = 180;
    click("Picture");
    expect(inspector.scrollTop).toBe(0);
  });

  it("keeps the end exclusive and allows a single frame at either edge", () => {
    render(<VideoEditor />);
    move("Range start", "Home");
    move("Range end", "Home");
    expect(value("Range end")).toBe(1);
    move("Range start", "ArrowRight");
    expect(value("Range start")).toBe(0);
    move("Range end", "End");
    move("Range start", "End");
    expect(value("Range start")).toBe(FRAMES - 1);
    move("Range start", "ArrowLeft", true);
    expect(value("Range start")).toBe(FRAMES - 31);
    expect(timecode(FRAMES - 1)).toBe("00:43:29");
  });

  it("compares on one clock, limits seeking and commits the proposed fork only within its span", () => {
    const { container } = render(<VideoEditor />);
    click("Compare");
    expect(container.querySelectorAll("video")).toHaveLength(1);
    expect(container.querySelectorAll("canvas")).toHaveLength(1);
    const monitorBtn = screen.getByRole("button", { name: "Monitor audio" });
    expect(monitorBtn.textContent).toBe("Audio: Proposed");
    fireEvent.click(monitorBtn);
    expect(monitorBtn.textContent).toBe("Audio: Before");
    fireEvent.click(monitorBtn);
    expect(monitorBtn.textContent).toBe("Audio: Proposed");
    const fork = () => container.querySelectorAll('[data-fork="true"]').length;
    expect(fork()).toBe(1);
    move("Playhead", "Home");
    expect(value("Playhead")).toBe(930);
    expect(fork()).toBe(0);
    move("Playhead", "End");
    expect(value("Playhead")).toBe(1139);
    click("Accept range");
    expect(screen.getByText("Accepted · 00:31 – 00:38")).toBeTruthy();
    click("Range");
    expect(container.querySelector("canvas")).toBeNull();
    expect(fork()).toBe(1);
    click("Next frame");
    expect(fork()).toBe(0);
  });

  it.each(["Edit","Send back"])("returns %s to the range instruction", async action => {
    render(<VideoEditor/>);
    fireEvent.change(screen.getByLabelText("Range comment"),{target:{value:"Keep music"}});
    click("Compare");
    expect(value("Playhead")).toBe(990);
    expect(screen.getAllByText("Proposed · v2")).toHaveLength(2);
    move("Playhead","ArrowLeft");
    expect(document.querySelector('[data-fork="true"]')).toBeNull();
    click(action);
    const input=screen.getByDisplayValue("Keep music");
    await new Promise(resolve=>requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(input);
  });

  it("layers accepted titles in acceptance order without changing the source", () => {
    const edit = { ...sample[0], title: "Later" };
    expect(picture(90, [sample[0], edit]).title).toBe("Later");
    expect(picture(210, [edit]).title).toBe("Memory");
    expect(picture(90, []).title).toBe("Context");
  });
});

it("keeps the playhead at zero when the handle is clamped", () => {
  render(<VideoEditor />);
  move("Range start","Home");
  move("Range start","ArrowLeft");
  expect(value("Playhead")).toBe(0);
});

it("blocks acceptance of an old proposal after a split",()=>{
  render(<VideoEditor/>);
  click("Split");
  click("Compare");
  expect((screen.getByText("Accept range") as HTMLButtonElement).disabled).toBe(true);
});

it("keeps three inline comments and no unapproved navigation",()=>{
  render(<VideoEditor/>);
  expect(screen.getByText("Range comments · 3").tagName).toBe("H3");
  expect(Array.from(document.querySelectorAll(".lv-note small"), item => item.getAttribute("data-state"))).toEqual(["Ready","Editing","Done"]);
  expect(screen.getByText("Being edited")).toBeTruthy();
  expect(screen.getByText("Open")).toBeTruthy();
  expect(screen.queryByText("Selected comment")).toBeNull();
  click("Sample");
  expect(screen.queryByText("Comment queue")).toBeNull();
  expect(screen.queryByText("Project")).toBeNull();
});

it("applies adjustments directly without creating comments and restricts them to the selection",()=>{
  render(<VideoEditor/>);
  click("Sound");
  fireEvent.change(screen.getByLabelText("Caption text"), {target:{value:"New caption"}});
  click("Picture");
  fireEvent.change(slider("Contrast"),{target:{value:"80"}});
  expect(screen.queryByText("Preview adjustments")).toBeNull();
  expect(screen.queryByText("Discard")).toBeNull();
  click("Range");
  expect(document.querySelector(".lv-caption")?.textContent).toBe("New caption");
  expect(screen.getByText("Range comments · 3")).toBeTruthy();
  const layer=()=> (document.querySelector(".lv-layer") as HTMLElement).style.filter;
  expect(layer()).toContain("contrast(80%)");
  move("Playhead","Home");
  expect(layer()).toContain("contrast(100%)");
  expect(document.querySelector(".lv-caption")).toBeNull();
});

it("preserves drafts per project",()=>{
  render(<VideoEditor/>);
  fireEvent.change(screen.getByLabelText("Range comment"),{target:{value:"Please retime"}});
  click("Projects");
  click("New project");
  expect(screen.getByText("Range comments · 0")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Sample project"),{target:{value:"0"}});
  expect(screen.getByDisplayValue("Please retime")).toBeTruthy();
});

it("shows source scenes, captions and effect cues and opens transition editing",()=>{
  const {container} = render(<VideoEditor/>);
  expect(container.querySelectorAll(".lv-asset .lv-art")).toHaveLength(5);
  expect(container.querySelectorAll('[data-track="Video"] svg')).toHaveLength(5);
  expect(container.querySelectorAll('[data-track="Captions"] span')).toHaveLength(3);
  expect(screen.getByText("Impact")).toBeTruthy();
  click("Transition");
  expect(screen.getByLabelText("Transition")).toBeTruthy();
});
it("opens the five-scene storyboard, reopens approval on changes and reflects approval in Export",()=>{
  const {container} = render(<VideoEditor/>);
  click("Direction · Storyboard approved");
  expect(container.querySelectorAll(".lv-scene")).toHaveLength(5);
  expect(container.querySelectorAll(".lv-swatches i")).toHaveLength(4);
  click("Request changes");
  expect(screen.getByText("Awaiting approval")).toBeTruthy();
  click("Approve both");
  fireEvent.change(screen.getByLabelText("Branching"), {target:{value:"Delay the fork."}});
  expect(screen.getByText("Awaiting approval")).toBeTruthy();
  click("Video");
  click("Export");
  click("Approve storyboard & direction");
  expect(screen.getByDisplayValue("Delay the fork.")).toBeTruthy();
  click("Approve both");
  click("Video");
  expect(screen.getByText("✓ Storyboard & direction approved")).toBeTruthy();
});

it("uses sample keyframes and caption text only in the source range",()=>{
  const {container} = render(<VideoEditor/>);
  click("Picture");
  const keys=container.querySelectorAll(".lv-keyline button");
  expect(keys).toHaveLength(3);
  fireEvent.click(keys[1]);
  expect(value("Playhead")).toBe(1035);
  click("Sound");
  expect(screen.getByDisplayValue("Branch, rewind and replay.")).toBeTruthy();
  move("Range end","ArrowLeft");
  expect((screen.getByLabelText("Caption text") as HTMLTextAreaElement).value).toBe("");
});

it("moves the selected tab underline to Media when the bin is open",()=>{
  render(<VideoEditor/>);
  click("Media");
  expect(screen.getByRole("button",{name:"Media"}).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button",{name:"Range"}).getAttribute("aria-pressed")).toBe("false");
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHELF } from "../shelf";
import MessageOnTheLine from "./MessageOnTheLine";
import { NexusTakenApart } from "./NexusTakenApart";
import ParcelTravels from "./ParcelTravels";
import QuestionAndAnswer from "./QuestionAndAnswer";
import { cameraAt, chapterAt, CHAPTERS, endOf } from "./parcelStory";
import { plateAt, PLATES } from "./plates";

let still = true;
beforeEach(() => {
  still = true;
  window.matchMedia = ((query: string) => ({ matches: still && query.includes("reduce"), addEventListener() {}, removeEventListener() {} })) as never;
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
/** Lets a test say what is in view. */
function sight() {
  const watchers = new Set<(seen: boolean) => void>();
  vi.stubGlobal("IntersectionObserver", class {
    look: (seen: boolean) => void;
    constructor(tell: (entries: unknown[]) => void) { this.look = seen => tell([{ isIntersecting: seen }]); }
    observe() { watchers.add(this.look); }
    disconnect() { watchers.delete(this.look); }
  });
  return { watchers, see: (seen: boolean) => act(() => { watchers.forEach(look => look(seen)); }) };
}

describe("the parts of Nexus", () => {
  it("has a page with questions behind every plate", () => {
    const pages = SHELF.flatMap(one => one.groups).flatMap(group => group.pages);
    for (const { page } of PLATES) expect(pages.find(({ id }) => id === page)?.questions.length, page).toBeGreaterThan(0);
  });
  it("is chosen with a button, and opens its page", () => {
    const onOpen = vi.fn();
    render(<NexusTakenApart onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Identity" }));
    expect(screen.getByRole("heading", { name: "Identity" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith("identity");
    fireEvent.click(screen.getByRole("button", { name: "The daemon" }));
    fireEvent.click(screen.getByRole("button", { name: "Show all 6" }));
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });
  it("finds the upper of two plates under a press", () => {
    const square = [[0, 0], [10, 0], [10, 10], [0, 10]] as const;
    expect(plateAt(new Map([["data", square], ["identity", square]]), 5, 5)).toBe("identity");
    expect(plateAt(new Map([["data", square]]), 15, 5)).toBeNull();
  });
});

describe("the parcel", () => {
  it("shows a moment of its own chapter for each one", () => {
    CHAPTERS.forEach(({ from, shows }, at) => { expect(chapterAt(shows)).toBe(at); expect(shows).toBeGreaterThan(from); expect(shows).toBeLessThan(endOf(at)); });
    expect(cameraAt(0).near).toBe(1);
    expect(cameraAt(56).near).toBe(1);
  });
  it("goes from picture to picture without motion", () => {
    render(<ParcelTravels />);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByText("Only then does Nexus forget the parcel.")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Play" }).slice(-1)[0]);
    expect(screen.getByRole("button", { name: "Nobody says done" }).getAttribute("aria-current")).toBe("true");
  });
  it("waits while nobody sees it, and goes on afterwards", () => {
    still = false;
    const { see, watchers } = sight(), { unmount } = render(<ParcelTravels />), playing = () => screen.queryAllByRole("button", { name: "Pause" }).length > 0;
    see(true);
    expect(playing()).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Play" })[0]);
    expect(playing()).toBe(true);
    see(false);
    expect(playing()).toBe(false);
    see(true);
    expect(playing()).toBe(true);
    unmount();
    expect(watchers.size).toBe(0);
  });
});

describe("the question and its answer", () => {
  it("rests on the whole story, plays in view and rests again out of view", () => {
    still = false;
    const { see } = sight();
    render(<QuestionAndAnswer />);
    expect(screen.getByText("Delivered")).toBeTruthy();
    see(true);
    expect(screen.queryByText("Delivered")).toBeNull();
    see(false);
    expect(screen.getByText("Delivered")).toBeTruthy();
  });
  it("stands still for whoever wants no motion", () => {
    const { see } = sight();
    render(<QuestionAndAnswer />);
    see(true);
    expect(screen.getByText("Delivered")).toBeTruthy();
  });
});

describe("the message on the line", () => {
  it("waits for the person before a command", async () => {
    render(<MessageOnTheLine />);
    fireEvent.click(screen.getByRole("button", { name: "Questions to you" }));
    fireEvent.click(await screen.findByRole("button", { name: "Refuse" }));
    expect(await screen.findByText(/did not run/)).toBeTruthy();
  });
  it("puts a tool on a place with two presses, and says why it cannot stand there", () => {
    render(<MessageOnTheLine />);
    fireEvent.click(screen.getByRole("button", { name: "Ask me" }));
    fireEvent.click(screen.getByRole("button", { name: "Accepted" }));
    expect(screen.getByText("Only the agent program can wait for you, right before it acts.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    fireEvent.click(screen.getByRole("button", { name: "To the model" }));
    expect(screen.getByRole("button", { name: "To the model: Stop" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Take it off" }));
    expect(screen.getByRole("button", { name: "To the model" })).toBeTruthy();
  });
});

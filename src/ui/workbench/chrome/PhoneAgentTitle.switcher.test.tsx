// @vitest-environment jsdom
// the phone chat header opens the agent switcher (tap or swipe up);
// agent settings move to the current agent's row.
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PhoneAgentTitle } from "./PhoneAgentTitle";
import { opensSwitcher, SWITCHER_OPEN_TRAVEL } from "./phoneHeaderSwipe";
import type { PhoneAgentSwitcher } from "../frame/surfaceHeader";

const back = vi.hoisted(() => ({ close: null as null | (() => void) }));
vi.mock("@/lib/phoneHistory", () => ({
  usePhonePage: () => {},
  usePhonePreview: (open: boolean, close: () => void) => { back.close = open ? close : null; },
}));

let now = 0;
beforeEach(() => {
  now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  back.close = null;
});

function stubSwitcher(seen = vi.fn()): PhoneAgentSwitcher {
  return {
    subtitle: "3 agents",
    seen,
    render: ({ close, settings }) => <div className="lens-agent-switcher">
      <button onClick={close}>Pick verifier</button>
      <button onClick={settings}>Agent settings</button>
    </div>,
  };
}

function Title({ switcher = stubSwitcher(), title = "Observer" }: { switcher?: PhoneAgentSwitcher; title?: string }) {
  return <PhoneAgentTitle
    agent={{ key: title, subtitle: "Claude Code · working", settings: <span>Model row</span>, switcher }}
    surfaceId="s1" title={title} identity={{ title }} files={vi.fn()} tabs={vi.fn()} />;
}

const header = (name = "Observer") => screen.getByRole("button", { name: `Switch agent: ${name}` });
const switcherOpen = () => screen.queryByRole("dialog", { name: "Switch agent" });
const settingsOpen = () => screen.queryByRole("dialog", { name: "Observer" });

function swipe(target: HTMLElement, travel: number, { ms = 200 } = {}) {
  fireEvent.pointerDown(target, { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 30 });
  const steps = 4;
  for (let i = 1; i <= steps; i++) {
    now += ms / steps;
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100, clientY: 30 - (travel * i) / steps });
  }
  fireEvent.pointerUp(target, { pointerId: 1, clientX: 100, clientY: 30 - travel });
  fireEvent.click(target);
  act(() => { vi.advanceTimersByTime(400); });
}

describe("phone header switcher", () => {
  it("a header tap opens the switcher, with the cue on the name button", () => {
    render(<Title />);
    expect(header().querySelector(".lens-phone-switch-cue")).toBeTruthy();
    expect(header().getAttribute("aria-haspopup")).toBe("dialog");
    fireEvent.click(header());
    expect(switcherOpen()).toBeTruthy();
    expect(screen.getByText("3 agents")).toBeTruthy();
    expect(settingsOpen()).toBeNull();
  });

  it("the settings button on the current row opens today's agent settings sheet", () => {
    render(<Title />);
    fireEvent.click(header());
    fireEvent.click(screen.getByRole("button", { name: "Agent settings" }));
    expect(switcherOpen()).toBeNull();
    expect(settingsOpen()).toBeTruthy();
    expect(screen.getByText("Model row")).toBeTruthy();
    expect(screen.getByText("Claude Code · Working")).toBeTruthy();
  });

  it("without a switcher the header still opens agent settings", () => {
    render(<PhoneAgentTitle agent={{ key: "k", subtitle: "Claude Code", settings: <span>Model row</span> }}
      surfaceId="s1" title="Observer" identity={{ title: "Observer" }} files={vi.fn()} tabs={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings: Observer" }));
    expect(settingsOpen()).toBeTruthy();
  });

  it("records the visit when the agent's chat shows", () => {
    const seen = vi.fn();
    render(<Title switcher={stubSwitcher(seen)} />);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("a slow swipe up opens past 32px and springs back short of it", () => {
    render(<Title />);
    swipe(header(), SWITCHER_OPEN_TRAVEL - 8);
    expect(switcherOpen()).toBeNull();
    expect(document.querySelector(".lens-phone-switch-follow")).toBeNull();
    swipe(header(), SWITCHER_OPEN_TRAVEL + 2);
    expect(switcherOpen()).toBeTruthy();
  });

  it("the sheet follows the finger mid-swipe and the backdrop darkens", () => {
    render(<Title />);
    const target = header();
    fireEvent.pointerDown(target, { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 30 });
    now += 50;
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100, clientY: 20 });
    const follow = document.querySelector<HTMLElement>(".lens-phone-switch-follow");
    expect(follow).toBeTruthy();
    const sheet = follow!.querySelector<HTMLElement>(".lens-phone-sheet")!;
    Object.defineProperty(sheet, "offsetHeight", { value: 600 });
    now += 50;
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100, clientY: 10 });
    // 20px of travel lifts the sheet 6 × 20 = 120px.
    expect(sheet.style.getPropertyValue("--sheet-drag")).toBe("480px");
    expect(Number(follow!.querySelector<HTMLElement>(".lens-phone-sheet-overlay")!.style.opacity)).toBeCloseTo(0.2);
    fireEvent.pointerCancel(target, { pointerId: 1 });
    act(() => { vi.advanceTimersByTime(400); });
    expect(document.querySelector(".lens-phone-switch-follow")).toBeNull();
    expect(switcherOpen()).toBeNull();
  });

  it("a quick flick opens before 32px", () => {
    render(<Title />);
    swipe(header(), 14, { ms: 16 });
    expect(switcherOpen()).toBeTruthy();
    expect(opensSwitcher(14, 0.1)).toBe(false);
    expect(opensSwitcher(14, 0.9)).toBe(true);
    expect(opensSwitcher(32, 0)).toBe(true);
  });

  it("sideways or downward moves are not a swipe, and the tap after a swipe is swallowed", () => {
    render(<Title />);
    const target = header();
    fireEvent.pointerDown(target, { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 30 });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 160, clientY: 20 });
    fireEvent.pointerUp(target, { pointerId: 1, clientX: 160, clientY: 20 });
    expect(document.querySelector(".lens-phone-switch-follow")).toBeNull();
    fireEvent.pointerDown(target, { button: 0, isPrimary: true, pointerId: 1, clientX: 100, clientY: 30 });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100, clientY: 60 });
    expect(document.querySelector(".lens-phone-switch-follow")).toBeNull();
    swipe(target, 10);
    // The click that ended the short swipe did not open the sheet.
    expect(switcherOpen()).toBeNull();
  });

  describe("dismiss", () => {
    it("Close", () => {
      render(<Title />);
      fireEvent.click(header());
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(switcherOpen()).toBeNull();
    });
    it("a tap outside", () => {
      render(<Title />);
      fireEvent.click(header());
      fireEvent.click(document.querySelector(".lens-phone-sheet-overlay")!);
      expect(switcherOpen()).toBeNull();
    });
    it("a swipe down on the grip", () => {
      render(<Title />);
      fireEvent.click(header());
      const grip = document.querySelector(".lens-phone-sheet-grip")!;
      fireEvent.pointerDown(grip, { button: 0, pointerId: 2, clientX: 100, clientY: 200 });
      fireEvent.pointerMove(grip, { pointerId: 2, clientX: 100, clientY: 400 });
      fireEvent.pointerUp(grip, { pointerId: 2, clientX: 100, clientY: 400 });
      expect(switcherOpen()).toBeNull();
    });
    it("phone Back", () => {
      render(<Title />);
      fireEvent.click(header());
      expect(back.close).toBeTypeOf("function");
      act(() => back.close!());
      expect(switcherOpen()).toBeNull();
    });
    it("Escape", () => {
      render(<Title />);
      fireEvent.click(header());
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Switch agent" }), { key: "Escape" });
      expect(switcherOpen()).toBeNull();
    });
  });

  it("switching changes the chat and the header", () => {
    function Lane() {
      const [agent, setAgent] = useState("Observer");
      const switcher: PhoneAgentSwitcher = {
        render: ({ close }) => <div className="lens-agent-switcher">
          <button onClick={() => { close(); setAgent("verifier"); }}>verifier</button>
        </div>,
      };
      // The surface remounts the title per agent, as MobileHeader keys it.
      return <>
        <Title key={agent} title={agent} switcher={switcher} />
        <main>Chat with {agent}</main>
      </>;
    }
    render(<Lane />);
    fireEvent.click(header("Observer"));
    fireEvent.click(screen.getByRole("button", { name: "verifier" }));
    expect(switcherOpen()).toBeNull();
    expect(header("verifier")).toBeTruthy();
    expect(screen.getByText("Chat with verifier")).toBeTruthy();
  });
});

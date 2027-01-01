// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { FirstChatView } from "./FirstChatView";

const did = { send: vi.fn(), advanced: vi.fn(), role: vi.fn(), refresh: vi.fn() };
function Page(more: Partial<Parameters<typeof FirstChatView>[0]>) {
  const [text, setText] = useState("");
  return <FirstChatView role={null} onRole={did.role} noModels="" project="" projects={[]} onProject={() => {}} creating={false} name="Harbor" kind="claude" choices={["claude"]}
    text={text} sent={false} busy={false} loading={false} error={null} keepComposer landing onName={() => {}} onKind={() => {}} onText={setText} onSend={did.send} onAdvanced={did.advanced} onRefresh={did.refresh} {...more} />;
}

afterEach(async () => { cleanup(); await wearShipped(null); delete window.lensElectron; vi.clearAllMocks(); });

/** The themes that arrange this page themselves. */
const DRAWN = ["obsidian-starlight", "paper"];

it.each(DRAWN)("asks what to do in a theme that draws the page, and everything still starts a chat (%s)", async (theme) => {
  await wearShipped(theme);
  render(<Page />);
  expect(screen.getByRole("heading", { level: 1, name: "What shall we do?" })).toBeTruthy();
  expect(document.querySelector("[data-lens-opening-mark]")).not.toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Paint the boat" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(did.send).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "New agent settings" }));
  expect(did.advanced).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Designer" }));
  expect(did.role).toHaveBeenCalled();
});

it.each(DRAWN)("does not ask while nothing can answer, and says what helps (%s)", async (theme) => {
  await wearShipped(theme);
  render(<Page choices={[]} unavailable />);
  expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Look again" }));
  expect(did.refresh).toHaveBeenCalledOnce();
});

it.each(DRAWN)("keeps what was written and the place to write when the theme comes a moment later (%s)", async (theme) => {
  window.lensElectron = {} as never;
  render(<Page />);
  fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Paint" } });
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  await wearShipped(theme);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  expect(field.value).toBe("Paint");
  expect(document.activeElement).toBe(field);
});

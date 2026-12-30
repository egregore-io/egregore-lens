// @vitest-environment jsdom
import { standOnPhone } from "@/testing/phone";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "../chatContractContext";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";

vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => { throw new Error("Plugin scope must not read the selected native session"); },
}));

afterEach(cleanup);

function mount(directory?: { path: string | null; status: "reported" | "unavailable" }) {
  standOnPhone();
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "agent-session", scope: "primary" },
    transcript: { rows: [], messages: [] },
    composer: { inFlight: false, submit() {} },
  });
  return render(<ChatContractProvider contract={{
    ...contract,
    core: { ...contract.core, composer: { ...contract.core.composer, workingDirectory: directory } },
  }}><AuxiliaryChatBar><div data-testid="input-card" /></AuxiliaryChatBar></ChatContractProvider>);
}

describe("shared composer working folder row", () => {
  it.each([
    ["/home/user/projects/egregore-lens", "…/projects/egregore-lens"],
    ["/home/user/projects/a folder/", "…/projects/a folder"],
    ["C:\\Users\\user", "C:\\Users\\user"],
    ["C:\\work\\nexus\\", "C:\\work\\nexus"],
    ["C:\\Users\\Ana\\Projects\\shop", "…\\Projects\\shop"],
    ["\\\\server\\share\\nexus", "\\\\server\\share\\nexus"],
    ["/", "/"],
    ["C:\\", "C:\\"],
  ])("shows %s below the input with its full path on hover", (path, label) => {
    const view = mount({ path, status: "reported" });
    const folder = screen.getByText(label);
    const chip = folder.closest("[title]")!;
    expect(chip.getAttribute("title")).toBe(`Reported working folder: ${path}`);
    expect(chip.classList.contains("lens-composer-scope-chip")).toBe(true);
    expect(folder.closest(".lens-composer-scope-bar")).not.toBeNull();
    expect(screen.getByTestId("input-card").compareDocumentPosition(folder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(view.container.querySelector("button")).toBeNull();
  });

  it.each([null, "", "   ", "/stale/private/path"])("does not show unavailable path %s as current", path => {
    mount({ path, status: "unavailable" });
    expect(screen.getByText("Folder unavailable")).toBeTruthy();
    expect(screen.queryByText("/stale/private/path")).toBeNull();
  });

  it("does not invent a folder when a reported path is blank", () => {
    mount({ path: "  ", status: "reported" });
    expect(screen.getByText("Folder unavailable")).toBeTruthy();
  });

  it("leaves non-session conversations without a fake folder", () => {
    const view = mount();
    expect(view.container.querySelector(".lens-composer-scope-bar")).toBeNull();
  });
});

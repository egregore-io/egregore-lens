// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => null,
}));

vi.mock("@/stores/userActions", () => ({
  fireUserAction: (action: () => unknown) => action(),
  surfaceUserActionError: vi.fn(),
}));

import {
  buildChatContract,
  createUnavailableChatAddOns,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { ComposerInput } from "./ComposerInput";

describe("ComposerInput submit boundary", () => {
  afterEach(cleanup);

  it("keeps ordinary typing local, then submits the complete draft once on Enter", async () => {
    const transport = vi.fn(async (_input: { text: string }) => undefined);
    const submit = vi.fn(async (input: { text: string }) => transport(input));
    const steer = vi.fn(async () => undefined);
    const queue = vi.fn(async () => undefined);
    const unavailable = createUnavailableChatAddOns("submit boundary test");
    const contract = buildChatContract({
      core: {
        identity: { chatId: "submit-boundary", scope: "primary" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "activity_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit,
          steer,
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: false,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: {
        ...unavailable,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [],
          sendQueuedMessages: queue,
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
    const completeDraft = "smoke the ordinary composer";
    for (let index = 1; index <= completeDraft.length; index += 1) {
      fireEvent.change(textbox, {
        target: { value: completeDraft.slice(0, index) },
      });
      expect(submit).not.toHaveBeenCalled();
      expect(queue).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    }

    expect(textbox.value).toBe(completeDraft);
    fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({ text: completeDraft });
    expect(transport).toHaveBeenCalledWith({ text: completeDraft });
    expect(queue).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it("keeps active-turn typing local, then steers the complete draft once on Enter", async () => {
    const transport = vi.fn(async (_input: { text: string }) => undefined);
    const submit = vi.fn(async () => undefined);
    const steer = vi.fn(async (input: { text: string }) => transport(input));
    const queue = vi.fn(async () => undefined);
    const unavailable = createUnavailableChatAddOns("submit boundary test");
    const contract = buildChatContract({
      core: {
        identity: { chatId: "active-submit-boundary", scope: "primary" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "activity_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit,
          steer,
          redirectMode: "native_steer",
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: true,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: {
        ...unavailable,
        queue: {
          available: true,
          authority: "runtime",
          pendingMessages: [],
          sendQueuedMessages: queue,
        },
      },
    });

    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
    const completeDraft = "steer with this complete payload";
    for (let index = 1; index <= completeDraft.length; index += 1) {
      fireEvent.change(textbox, {
        target: { value: completeDraft.slice(0, index) },
      });
      expect(submit).not.toHaveBeenCalled();
      expect(queue).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    }

    fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledWith({ text: completeDraft });
    expect(transport).toHaveBeenCalledWith({ text: completeDraft });
    expect(submit).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  it("restores the exact submitted draft after an immediate queue rejection", async () => {
    const submit = vi.fn(async () => {
      throw new Error("queue rejected");
    });
    const unavailable = createUnavailableChatAddOns("submit boundary test");
    const contract = buildChatContract({
      core: {
        identity: { chatId: "rejected-submit", scope: "primary" },
        transcript: {
          hydrationStatus: "idle",
          projectionMode: "activity_surface",
          viewport: null,
          messages: [],
          rows: [],
          toolCalls: [],
          snapshot: null,
        },
        composer: {
          mode: "stream",
          readonly: false,
          submit,
        },
        lifecycle: {
          status: "ready",
          ready: true,
          inFlight: false,
          bootError: null,
          activeSessionMeta: null,
        },
      },
      addOns: unavailable,
    });

    render(
      <ChatContractProvider contract={contract}>
        <ComposerInput />
      </ChatContractProvider>,
    );

    const textbox = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textbox, {
      target: { value: "preserve this exact draft" },
    });
    fireEvent.keyDown(textbox, { key: "Enter", code: "Enter" });

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(textbox.value).toBe("preserve this exact draft"),
    );
  });
});

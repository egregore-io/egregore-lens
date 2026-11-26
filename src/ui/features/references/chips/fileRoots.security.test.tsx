// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./referenceData";

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
  resetReferenceDataForTests();
});

it("a resolved symlink only queries metadata on mount, independent of linked folders", async () => {
  const readFile = vi.fn(async () => ({ path: "/home/u/.ssh/private", contents: "", size_bytes: 20 }));
  const list = vi.fn();
  installLensRuntime(createTestRuntime({ projects: { list }, workspace: { readFile } } as never));
  const path = "/home/u/downloads/link.txt";
  render(<StreamdownMarkdown content={path} />);
  await waitFor(() => expect(readFile).toHaveBeenCalledWith(path, null, 0));
  expect(document.querySelector(".lens-refchip--file")?.getAttribute("data-chip-state")).toBe("ready");
  expect(list).not.toHaveBeenCalled();
  expect(readFile).toHaveBeenCalledTimes(1);
});

// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useNativeSessionShellFolder } from "./useNativeSessionShellFolder";

const getDetails = vi.hoisted(() => vi.fn());
vi.mock("@/runtime", () => {
  const runtime = { sessions: { getDetails } };
  return { useLensRuntimeOptional: () => runtime };
});

async function folderFor(directory: string) {
  getDetails.mockReset().mockResolvedValue({ exists: true, session_id: "s_1", directory });
  const { result } = renderHook(() => useNativeSessionShellFolder("s_1"));
  await waitFor(() => expect(getDetails).toHaveBeenCalled());
  await new Promise((done) => setTimeout(done, 0));
  return result.current.folder;
}

it("takes the session's own folder as each system writes it", async () => {
  for (const folder of ["/home/ana/sessions/s_1", "C:\\Users\\Ana\\sessions\\s_1", "C:/Users/Ana/sessions/s_1"]) {
    await waitFor(async () => expect(await folderFor(folder)).toBe(folder));
  }
});

it("takes no folder that is another session's, on another computer, or relative", async () => {
  for (const folder of ["C:\\Users\\Ana\\sessions\\s_2", "\\\\server\\sessions\\s_1", "C:s_1", "sessions\\s_1"]) {
    expect(await folderFor(folder)).toBeUndefined();
  }
});

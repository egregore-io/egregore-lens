// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { useProjectRailData } from "./useProjectRailData";

const port = vi.hoisted(() => ({ listSessions: vi.fn(async () => []), listProjects: vi.fn() }));
vi.mock("@/stores/session/sessionArchive", () => ({ useSessionArchivePort: () => port }));
vi.mock("@/lib/useSubscribe", () => ({ useSubscribe: () => undefined }));
afterEach(cleanup);

it("re-reads the project list when the global bridge announces an archive or restore", async () => {
  port.listProjects.mockResolvedValueOnce([{ id: "p", status: "active" }])
    .mockResolvedValueOnce([{ id: "p", status: "archived" }])
    .mockResolvedValueOnce([{ id: "p", status: "active" }]);
  const { result } = renderHook(() => useProjectRailData(true));
  await waitFor(() => expect(result.current.projects[0]?.status).toBe("active"));
  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p" } })));
  await waitFor(() => expect(result.current.projects[0]?.status).toBe("archived"));
  act(() => window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p" } })));
  await waitFor(() => expect(result.current.projects[0]?.status).toBe("active"));
});

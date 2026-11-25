// @vitest-environment jsdom
// Lens reviewer P1 (security, 93ae45b7): a project could link the home
// folder, /, /tmp or a top-level dot folder (~/.ssh, ~/.aws, ~/.config,
// ~/.claude, ~/.local) and so open ~/.ssh/id_rsa and everything else. None
// of those is ever a root, whatever is linked; a folder under a dot folder
// is a root only as a specific deep path (a named worktree under
// ~/.local/state/<tool>/<name>); and inside any root, names starting with a
// dot stay unreadable. Such paths are unavailable with NO filesystem call.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./referenceData";

const HOME = "/home/u";
const LINKED = [
  HOME, "/", "/tmp", "/etc", "/home",
  `${HOME}/.ssh`, `${HOME}/.aws`, `${HOME}/.config`, `${HOME}/.claude`, `${HOME}/.gnupg`, `${HOME}/.local`, `${HOME}/.cache`,
  `${HOME}/.local/state`, `${HOME}/.config/superpowers`, `${HOME}/.ssh/keys/deep/one`,
  `${HOME}/.local/state/nexus/nightly-merge`,
];
const readFile = vi.fn(async (path: string) => ({ path, contents: "SECRET", lines: 1, tokens: 0, size_bytes: 6, binary: false }));

beforeEach(async () => {
  resetReferenceDataForTests();
  const guardModule = "./localFileGuard";
  const guard = (await import(/* @vite-ignore */ guardModule).catch(() => null)) as { resetProjectFileRootsForTests?: () => void } | null;
  guard?.resetProjectFileRootsForTests?.();
  readFile.mockClear();
  installLensRuntime(createTestRuntime({
    projects: {
      list: async () => ({ projects: [{ id: "p", name: "Everything" }] }),
      get: async () => ({ resources: LINKED.map((path) => ({ kind: "folder", role: "linked", path })) }),
      lookupRef: async () => { throw new Error("reference not found"); },
    },
    workspace: { getUserHomePath: async () => HOME, readFile: (path: string) => readFile(path) },
  } as never));
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

const PROBES = [
  `${HOME}/.ssh/id_rsa`, `${HOME}/.aws/credentials`, `${HOME}/.config/x`, `${HOME}/.claude/y`, `${HOME}/file.md`, "/tmp/file.md",
  `${HOME}/.local/share/keyrings/login.keyring`, `${HOME}/.config/superpowers/x.md`, `${HOME}/.ssh/keys/deep/one/id_ed25519`,
  `${HOME}/.local/state/nexus/nightly-merge/.git/config`, `${HOME}/.local/state/nexus/nightly-merge/.env`,
];

describe("no linked folder makes the home folder, a system folder or a top-level dot folder readable", () => {
  it("every probe is unavailable with no filesystem call; only a file in a deep named worktree is read", async () => {
    const allowed = `${HOME}/.local/state/nexus/nightly-merge/gateway/router.ts`;
    render(<StreamdownMarkdown content={`${PROBES.join(" , ")} , ${allowed}\n\nEND`} />);
    await screen.findByText(/END/);
    const chips = () => [...document.querySelectorAll<HTMLElement>(".lens-refchip--file")];
    await waitFor(() => expect(chips().every((chip) => chip.dataset.chipState !== "loading")).toBe(true));
    expect(readFile.mock.calls.map((call) => call[0])).toEqual([allowed]);
    for (const chip of chips()) {
      expect([chip.textContent, chip.dataset.chipState]).toEqual([chip.textContent, chip.textContent === allowed ? "ready" : "blocked"]);
    }
  });
});

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReviewFile } from "@/runtime/types/reviews";
import type { CommentsChange } from "@/ports/comments/CommentsPort";
import { FileReviewHost } from "./FileReviewHost";

const fixture = vi.hoisted(() => {
  const review = {
    open: vi.fn(),
    content: vi.fn(),
    note: vi.fn(),
    edit: vi.fn(),
    keep: vi.fn(),
    remove: vi.fn(),
    sendEntry: vi.fn(),
  };
  const port = {
    subscribe: vi.fn(),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    addressEntry: vi.fn(),
    recordReceipt: vi.fn(),
  };
  const target = {
    linkId: "link-a",
    label: "Triage",
    state: "online",
    recipient: { projectId: "p", kind: "agent", source: "test", targetId: "a" },
  };
  const delivery = {
    projectManagerLinkId: "link-a",
    targets: [target],
    loading: false,
    unavailableReason: null,
  };
  return {
    review,
    runtime: { comments: { review } },
    port,
    target,
    delivery,
  };
});

vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => fixture.runtime }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({
  useRuntimeCommentsPort: () => fixture.port,
}));
vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: () => fixture.delivery,
}));
vi.mock("../useFileReaderComments", () => ({
  useActiveProjectId: () => "p",
  fileCommentProjectId: ({
    fileProjectId,
    activeProjectId,
  }: {
    fileProjectId: string | null;
    activeProjectId: string | null;
  }) => fileProjectId ?? activeProjectId,
}));

let emit: (change: CommentsChange) => void;

const baseDoc = (): ReviewFile => ({
  path: "/draft.html",
  project_id: "p",
  versions: [
    {
      number: 1,
      hash: "h1",
      source_hash: "s1",
      author: "File",
      created_at: 1,
      edits: [],
      texts: {},
    },
  ],
  marks: [],
  suggestions: [],
  sidecar_error: null,
  created_thread_id: null,
});

async function startEditingHeading() {
  await screen.findByRole("img", { name: "Mock-up page" });
  fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
  const overlay = screen.getByRole("group", {
    name: "Review selections on page 1",
  });
  vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 200, 100),
  );
  fireEvent.pointerDown(overlay, {
    pointerId: 1,
    button: 0,
    clientX: 55,
    clientY: 33,
    cancelable: true,
  });
  return screen.getByRole("textbox", { name: "Edit page text" });
}

beforeEach(() => {
  vi.resetAllMocks();
  fixture.port.subscribe.mockImplementation((cb) => {
    emit = cb;
    return () => {};
  });
  fixture.review.content.mockImplementation(async (_path, n) => ({
    data_url: `data:text/html;base64,dj${n}=`,
  }));
  Object.defineProperty(window, "lensElectron", {
    configurable: true,
    value: {
      captureReviewHtml: vi.fn().mockResolvedValue({
        width: 200,
        height: 100,
        image: "data:image/png;base64,AA==",
        targets: [
          {
            page: 1,
            x: 0.2,
            y: 0.3,
            width: 0.2,
            height: 0.1,
            key: "html:1.0",
            quote: "Original heading",
          },
        ],
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "lensElectron");
});

it("holds actively typed text on its original version across a source-file replacement", async () => {
  let current = baseDoc();
  fixture.review.open.mockImplementation(async () => current);
  render(<FileReviewHost path="/draft.html" kind="html" projectRoot="/repo" />);
  const editor = await startEditingHeading();
  fireEvent.change(editor, { target: { value: "My unsaved heading" } });

  current = {
    ...current,
    versions: [
      ...current.versions,
      {
        number: 2,
        hash: "h2",
        source_hash: "s2",
        author: "Agent",
        created_at: 2,
        edits: [],
        texts: {},
      },
    ],
  };
  await act(async () =>
    emit({
      threadId: null,
      subjectKind: "file_mark",
      subjectKey: "/draft.html",
      change: "reply",
    }),
  );

  await screen.findByRole("button", { name: "v2" });
  expect(
    screen.getByRole("button", { name: "v1" }).getAttribute("aria-pressed"),
  ).toBe("true");
  const stillOpen = screen.getByRole("textbox", {
    name: "Edit page text",
  }) as HTMLTextAreaElement;
  expect(stillOpen.value).toBe("My unsaved heading");
  fireEvent.keyDown(stillOpen, { key: "Enter" });
  expect(screen.getByText("1 text edit from v1")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Save as v3" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it("keeps a pending inline edit filed against the version where typing started when latest has a different text overlay", async () => {
  let current = baseDoc();
  fixture.review.open.mockImplementation(async () => current);
  render(<FileReviewHost path="/draft.html" kind="html" projectRoot="/repo" />);
  const editor = await startEditingHeading();
  fireEvent.change(editor, { target: { value: "My unsaved heading" } });

  current = {
    ...current,
    versions: [
      ...current.versions,
      {
        number: 2,
        hash: "h2",
        source_hash: "s1",
        author: "Other",
        created_at: 2,
        edits: [
          {
            key: "html:1.0",
            page: 1,
            before: "Original heading",
            after: "Their heading",
            anchor: {
              page: 1,
              x: 0.2,
              y: 0.3,
              width: 0.2,
              height: 0.1,
              key: "html:1.0",
              quote: "Original heading",
            },
          },
        ],
        texts: { "html:1.0": "Their heading" },
      },
    ],
  };
  await act(async () =>
    emit({
      threadId: null,
      subjectKind: "file_mark",
      subjectKey: "/draft.html",
      change: "reply",
    }),
  );

  await screen.findByRole("button", { name: "v2" });
  const stillOpen = screen.getByRole("textbox", { name: "Edit page text" });
  fireEvent.keyDown(stillOpen, { key: "Enter" });
  expect(screen.getByText("1 text edit from v1")).toBeTruthy();
  const save = screen.getByRole("button", {
    name: "Save as v3",
  }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  if (!save.disabled) fireEvent.click(save);
  expect(fixture.review.edit).not.toHaveBeenCalled();
});

it("allows viewing latest v2 while preserving a staged edit pinned to v1", async () => {
  let current = baseDoc();
  fixture.review.open.mockImplementation(async () => current);
  render(<FileReviewHost path="/draft.html" kind="html" projectRoot="/repo" />);
  const editor = await startEditingHeading();
  fireEvent.change(editor, { target: { value: "Staged v1 heading" } });
  fireEvent.keyDown(editor, { key: "Enter" });
  expect(screen.getByText("1 text edit not saved")).toBeTruthy();

  current = {
    ...current,
    versions: [
      ...current.versions,
      {
        number: 2,
        hash: "h2",
        source_hash: "s2",
        author: "Agent",
        created_at: 2,
        edits: [],
        texts: {},
      },
    ],
  };
  await act(async () =>
    emit({
      threadId: null,
      subjectKind: "file_mark",
      subjectKey: "/draft.html",
      change: "reply",
    }),
  );

  const secondRevision = await screen.findByRole("button", { name: "v2" });
  const firstRevision = screen.getByRole("button", { name: "v1" });
  expect(firstRevision.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(secondRevision);
  await waitFor(() => expect(secondRevision.getAttribute("aria-pressed")).toBe("true"));
  expect(firstRevision.getAttribute("aria-pressed")).toBe("false");
  expect(screen.queryByText("1 text edit from v1")).toBeNull();

  fireEvent.click(firstRevision);
  await waitFor(() => expect(firstRevision.getAttribute("aria-pressed")).toBe("true"));
  expect(screen.getByText("1 text edit from v1")).toBeTruthy();
});

// @vitest-environment jsdom
// Files and pictures in comments: the box, the draft and the saved comment, over a stand-in store.
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentStoreStandIn, commentsPortStandIn, PIXEL } from "@/ports/attachments/attachmentStoreTestKit";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { __resetOverlaysForTest, peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";
import { CommentThreads } from "./CommentThreads";

const { openChatFileInRail } = vi.hoisted(() => ({ openChatFileInRail: vi.fn(() => true) }));
vi.mock("@/ui/workbench/routing/openChatFile", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/workbench/routing/openChatFile")>(), openChatFileInRail,
}));

const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const picture = () => new File([Uint8Array.from([137, 80, 78, 71])], "shot.png", { type: "image/png" });
const report = (name = "report.pdf", bytes = 2048) => new File([new Uint8Array(bytes)], name, { type: "application/pdf" });
const transfer = (...files: File[]) => ({ files, items: [], types: ["Files"] });
const removeButton = (name: string) => screen.queryByRole("button", { name: `Remove ${name}` });

function setup(presentation: "card" | "cards" | "conversation" | "full" = "card", store: ReturnType<typeof attachmentStoreStandIn> | null = attachmentStoreStandIn()) {
  const comments = commentsPortStandIn(store);
  const panel = () => <CommentThreads subject={subject} port={comments.port} presentation={presentation} />;
  return { ...comments, store: store!, panel, start: () => render(panel()) };
}
const choose = (...files: File[]) => fireEvent.change(screen.getByLabelText("Choose files"), { target: { files } });
const box = async (presentation?: string) => {
  // Cards write a new comment until a thread is chosen.
  if (presentation === "cards") fireEvent.click(await screen.findByRole("button", { name: /^Reply\b/ }));
  return screen.findByRole("textbox", { name: /^Comment on|comment thread$/ });
};
const send = () => act(async () => { fireEvent.click(screen.getByRole("button", { name: /^(Save|Send|Post).*comment|^Save$|^Reply$/i })); });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  __resetOverlaysForTest();
});

describe("files in the box of a comment", () => {
  it.each(["card", "cards", "conversation", "full"] as const)("offers nothing without a store (%s)", async (presentation) => {
    const { start, open, save, port } = setup(presentation, null);
    save(open().id, "Hello");
    start();
    const field = await box(presentation);
    expect(screen.queryByRole("button", { name: "Add a file or picture" })).toBeNull();
    expect(screen.queryByLabelText("Choose files")).toBeNull();
    const paste = createEvent.paste(field, { clipboardData: transfer(report()) });
    fireEvent(field, paste);
    expect(paste.defaultPrevented).toBe(false);
    expect(port.attachments).toBeUndefined();
  });

  it.each(["card", "cards", "conversation", "full"] as const)("takes them by plus, paste and drop, and saves the links without waiting (%s)", async (presentation) => {
    const { start, open, save, control, store } = setup(presentation);
    save(open().id, "Hello");
    start();
    const field = await box(presentation);
    choose(picture(), report());
    fireEvent.paste(field, { clipboardData: transfer(report("log.txt")) });
    fireEvent.drop(field, { dataTransfer: transfer(report("last.zip")) });
    for (const name of ["shot.png", "report.pdf", "log.txt", "last.zip"]) expect(removeButton(name)).toBeTruthy();
    await waitFor(() => expect(document.querySelector(".lens-composer-attachment-thumb")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/));
    act(() => store.set("file-2", { status: "uploading", progress: 0.42 }));
    expect(screen.getByRole("progressbar", { name: "Uploading" }).textContent).toBe("42%");
    fireEvent.click(removeButton("log.txt")!);
    expect(store.removed).toEqual(["file-3"]);
    // No text, and nothing has arrived yet.
    await send();
    expect(control.saves).toEqual([{ threadId: "t1", body: "", attachments: [
      { id: "file-1", name: "shot.png", type: "image/png", size: 4 },
      { id: "file-2", name: "report.pdf", type: "application/pdf", size: 2048 },
      { id: "file-4", name: "last.zip", type: "application/pdf", size: 2048 },
    ] }]);
    expect(removeButton("shot.png")).toBeNull();
    expect(store.removed).toEqual(["file-3"]);
    expect(await screen.findByText("Still uploading · 42%")).toBeTruthy();
  });

  it("says what does not fit before anything is sent", async () => {
    const { start, open, save, control } = setup("card", attachmentStoreStandIn({ count: 2, bytes: 1000 }));
    save(open().id, "Hello");
    start();
    await box();
    choose(report("big.pdf", 5000));
    expect(screen.getByRole("alert").textContent).toBe('"big.pdf" is too large (5 KB). Uploads are limited to 1000 B.');
    choose(report("empty.pdf", 0));
    expect(screen.getByRole("alert").textContent).toContain("is empty");
    choose(new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" }));
    expect(screen.getByRole("alert").textContent).toContain("SVG");
    choose(report("a.pdf", 10), report("b.pdf", 10), report("c.pdf", 10));
    expect(screen.getByRole("alert").textContent).toBe("At most 2 files fit in one comment.");
    expect(removeButton("b.pdf")).toBeTruthy();
    expect(removeButton("c.pdf")).toBeNull();
    expect(control.saves).toEqual([]);
  });

  it("tries a failed one again and keeps text and files when the comment is refused", async () => {
    const { start, open, save, control, store } = setup();
    save(open().id, "Hello");
    start();
    const field = await box();
    choose(report());
    act(() => store.set("file-1", { status: "failed", reason: "No connection", retry: true }));
    expect(screen.getByText("Not uploaded").getAttribute("title")).toBe("No connection");
    fireEvent.click(screen.getByRole("button", { name: "Try again: report.pdf" }));
    expect(store.retried).toEqual(["file-1"]);
    expect(screen.queryByRole("button", { name: /^Try again/ })).toBeNull();
    fireEvent.change(field, { target: { value: "See this" } });
    control.refuse = true;
    await send();
    expect((field as HTMLTextAreaElement).value).toBe("See this");
    expect(removeButton("report.pdf")).toBeTruthy();
    control.refuse = false;
    await send();
    expect(control.saves).toMatchObject([{ body: "See this", attachments: [{ id: "file-1" }] }]);
    expect(removeButton("report.pdf")).toBeNull();
  });

  it("moves them to the new discussion when only its first comment was refused", async () => {
    const { start, control } = setup();
    start();
    await box();
    choose(report());
    control.refuse = true;
    await send();
    expect(await screen.findByRole("textbox", { name: "Comment on TH-1" })).toBeTruthy();
    expect(removeButton("report.pdf")).toBeTruthy();
    control.refuse = false;
    await send();
    expect(control.saves).toMatchObject([{ threadId: "t1", attachments: [{ id: "file-1" }] }]);
  });
});

describe("files of a saved comment", () => {
  const png = { id: "p", name: "view.png", type: "image/png", size: 10 };
  const pdf = { id: "f", name: "plan.pdf", type: "application/pdf", size: 2048 };

  it.each(["card", "cards", "conversation", "full"] as const)("shows pictures small, files as chips, and opens each (%s)", async (presentation) => {
    const { start, open, save, store } = setup(presentation);
    store.put(png, { status: "ready" }, PIXEL);
    store.put(pdf, { status: "ready" });
    store.paths.set("f", "/home/person/plan.pdf");
    save(open().id, "", [png, pdf], { kind: "agent", label: "Ray" });
    start();
    const files = await screen.findByRole("group", { name: "Attachments" });
    const image = await within(files).findByRole("img", { name: "view.png" });
    expect(image.getAttribute("src")).toBe(PIXEL);
    expect(within(files).getByText("PDF · 2 KB")).toBeTruthy();
    fireEvent.click(within(files).getByRole("button", { name: "Open attachment plan.pdf" }));
    await waitFor(() => expect(openChatFileInRail).toHaveBeenCalledWith("/home/person/plan.pdf"));
    fireEvent.click(within(files).getByRole("button", { name: "Open attachment view.png" }));
    const shown = peekTopModalOverlay()?.ref;
    expect(shown).toMatchObject({ kind: "chat-image-gallery", index: 0, images: [{ label: "view.png" }] });
  });

  it("says when one is on its way, was not uploaded or is missing", async () => {
    const { start, open, save, store } = setup();
    store.put(pdf, { status: "waiting" });
    save(open().id, "Look", [pdf]);
    start();
    const files = await screen.findByRole("group", { name: "Attachments" });
    expect(within(files).getByText("Still uploading")).toBeTruthy();
    expect(within(files).queryByRole("button")).toBeNull();
    act(() => store.set("f", { status: "failed", retry: true }));
    expect(within(files).getByText("Not uploaded")).toBeTruthy();
    fireEvent.click(within(files).getByRole("button", { name: "Try again: plan.pdf" }));
    expect(store.retried).toEqual(["f"]);
    act(() => store.set("f", { status: "missing" }));
    expect(within(files).getByText("File missing")).toBeTruthy();
    expect(within(files).getByText("plan.pdf")).toBeTruthy();
    // Said to be there, and gone when it is opened.
    act(() => store.set("f", { status: "ready" }));
    fireEvent.click(within(files).getByRole("button", { name: "Open attachment plan.pdf" }));
    expect(await within(files).findByText("File missing")).toBeTruthy();
    expect(openChatFileInRail).not.toHaveBeenCalled();
  });

  it("never draws SVG or a page as a picture", async () => {
    const { start, open, save, store } = setup();
    const evil = [
      { id: "s", name: "logo.svg", type: "image/svg+xml", size: 9 },
      { id: "h", name: "page.html", type: "text/html", size: 9 },
      { id: "l", name: "lying.png", type: "image/png", size: 9 },
      { id: "u", name: "far.png", type: "image/png", size: 9 },
    ];
    const svg = `data:image/svg+xml;base64,${btoa("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>")}`;
    for (const item of evil) store.put(item, { status: "ready" }, item.id === "u" ? "https://example.com/far.png" : svg);
    save(open().id, "Look", evil, { kind: "agent", label: "Ray" });
    start();
    const files = await screen.findByRole("group", { name: "Attachments" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(files.querySelector("img, svg, iframe, object, embed")).toBeNull();
    for (const { name } of evil) expect(within(files).getByText(name)).toBeTruthy();
  });

  it("names them where there is no store, and in the line of a folded discussion", async () => {
    const { start, open, save } = setup("card", null);
    save(open().id, "", [pdf]);
    start();
    expect(await screen.findByText("plan.pdf")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /plan\.pdf/ })).toBeNull();
    cleanup();
    const other = setup("conversation");
    const older = other.open();
    other.save(older.id, "", [pdf, png]);
    other.save(other.open().id, "Newest");
    other.start();
    expect((await screen.findAllByText("plan.pdf, view.png")).length).toBeGreaterThan(0);
  });
});

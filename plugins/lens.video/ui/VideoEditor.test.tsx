// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VideoEditor } from "./VideoEditor";
import { sampleProject } from "./Project";
import { createWorkspace } from "./useEditorWorkspace";
import { recover } from "./library";
import { FRAMES, picture, sample, timecode } from "./cut";

afterEach(cleanup);

const sampleFixture = () => [createWorkspace(sampleProject(), true)];
const renderFixture = () => render(<VideoEditor initialProjects={sampleFixture()} />);

const clickButton = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const clickTab = (name: string | RegExp) => {
  const tabs = screen.getAllByRole("tab", { name });
  fireEvent.click(tabs[0]);
};
const slider = (name: string) => screen.getByRole("slider", { name });
const value = (name: string) => Number(slider(name).getAttribute("aria-valuenow"));
const move = (name: string, key: string, shiftKey = false) =>
  fireEvent.keyDown(slider(name), { key, shiftKey });

describe("Video editor empty state and legacy sample cleanup", () => {
  it("starts empty with no dummy film, layers, numbers, names, or dead controls", () => {
    const { container } = render(<VideoEditor />);
    expect(screen.getByText("No film yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Choose a film" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New film" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a clip" })).toBeTruthy();
    expect(screen.getByText("Say what should change, an agent does it.")).toBeTruthy();
    expect((screen.getByLabelText("Range comment") as HTMLTextAreaElement).disabled).toBe(true);
    expect(container.querySelector(".lv-tl-rule-only")).toBeTruthy();
    expect(container.querySelectorAll("[data-track]")).toHaveLength(0);
    expect(container.querySelectorAll(".lv-clip-card")).toHaveLength(0);
    expect(container.querySelector(".lv-ed")?.getAttribute("data-empty")).toBe("1");
    expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByText("Video")).toBeNull();
    expect(screen.queryByText(/Context trees/)).toBeNull();
    expect(screen.queryByText(/Changes ·/)).toBeNull();

    clickTab("Sound");
    expect(screen.getByText(/Sounds loaded into your film/)).toBeTruthy();
    clickTab("Lookbook");
    expect(screen.getByText(/Visual direction for your film/)).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Lookbook scope" })).toBeNull();
    clickTab("Storyboard");
    expect(screen.getByText(/Plan the scenes of your film/)).toBeTruthy();
    expect(screen.queryByText("Direction peg")).toBeNull();
  });

  it("drops untouched legacy sample projects on load while keeping any film that grew out of the sample", () => {
    const untouched = createWorkspace(sampleProject(), true);
    const untouchedSecondary = createWorkspace({ ...sampleProject(), id: "memory", name: "Agent memory" }, false);
    const untouchedTertiary = createWorkspace({ ...sampleProject(), id: "playback", name: "Playback study" }, false);
    const edited = {
      ...createWorkspace(sampleProject(), true),
      revision: 2,
      project: { ...sampleProject(), id: "sample", direction: "Warm late afternoon light." },
    };
    const editedNoteContent = {
      ...createWorkspace(sampleProject(), true),
      cut: {
        ...createWorkspace(sampleProject(), true).cut,
        notes: createWorkspace(sampleProject(), true).cut.notes.map((n) =>
          n.id === 3 ? { ...n, body: "Keep the fork slower." } : n,
        ),
      },
    };

    const allUntouched = recover({
      version: 1,
      projects: [untouched, untouchedSecondary, untouchedTertiary],
      index: 0,
    });
    expect(allUntouched.projects).toHaveLength(0);
    expect(allUntouched.index).toBe(-1);

    const mixed = recover({ version: 1, projects: [untouchedSecondary, edited], index: 1 });
    expect(mixed.projects).toHaveLength(1);
    expect(mixed.projects[0]?.project.direction).toBe("Warm late afternoon light.");
    expect(mixed.index).toBe(0);

    const keptNoteEdit = recover({ version: 1, projects: [editedNoteContent], index: 0 });
    expect(keptNoteEdit.projects).toHaveLength(1);
    expect(keptNoteEdit.projects[0]?.cut.notes.find((n) => n.id === 3)?.body).toBe("Keep the fork slower.");
  });

  it("keeps a draft-only edit in a legacy workspace through recovery, save, and reload", async () => {
    const untouchedSample = createWorkspace(sampleProject(), true);
    const draftMemory = {
      ...createWorkspace({ ...sampleProject(), id: "memory", name: "Agent memory" }, false),
      body: "Tighten the opening pause before narration starts.",
    };
    const untouchedPlayback = createWorkspace({ ...sampleProject(), id: "playback", name: "Playback study" }, false);

    let savedState: unknown = {
      version: 1,
      index: 1,
      projects: [untouchedSample, draftMemory, untouchedPlayback],
    };
    let savedRevision = 1;
    const store = {
      load: async <T,>() => ({ revision: savedRevision, state: structuredClone(savedState) as T }),
      save: async (value: unknown, rev: number) => {
        savedState = structuredClone(value);
        savedRevision = rev + 1;
        return savedRevision;
      },
      putMedia: async () => "m1",
      getMedia: async () => new Blob(),
    };

    const first = render(<VideoEditor store={store} />);
    await screen.findByRole("button", { name: "Agent memory" });
    const field = screen.getByLabelText("Range comment") as HTMLTextAreaElement;
    expect(field.value).toBe("Tighten the opening pause before narration starts.");

    // Trigger another draft edit and wait for debounced save, then unmount & reload from persisted state.
    fireEvent.change(field, { target: { value: "Tighten the opening pause and add a subtle fade." } });
    await new Promise((r) => setTimeout(r, 260));
    first.unmount();

    render(<VideoEditor store={store} />);
    await screen.findByRole("button", { name: "Agent memory" });
    expect((screen.getByLabelText("Range comment") as HTMLTextAreaElement).value).toBe(
      "Tighten the opening pause and add a subtle fade.",
    );
    expect(savedRevision).toBeGreaterThan(1);
  });
});

describe("Video editor layout and range review", () => {
  it("renders four left tabs, four right tabs, in-picture stage, and resets right scroll on switch", () => {
    const { container } = renderFixture();
    const leftTablist = screen.getByRole("tablist", { name: "Film materials tabs" });
    const rightTablist = screen.getByRole("tablist", { name: "Inspector tabs" });
    expect(within(leftTablist).getAllByRole("tab").map((t) => t.textContent)).toEqual([
      "Clips",
      "Sound",
      "Lookbook",
      "Storyboard",
    ]);
    expect(
      within(rightTablist)
        .getAllByRole("tab")
        .map((t) => t.textContent?.replace(/\d+$/, "").trim()),
    ).toEqual(["Changes", "Look", "Text", "Mixer"]);

    const rightScroll = container.querySelector(".lv-right .lv-scroll") as HTMLElement;
    rightScroll.scrollTop = 240;
    clickTab("Look");
    expect(rightScroll.scrollTop).toBe(0);
    rightScroll.scrollTop = 180;
    clickTab("Text");
    expect(rightScroll.scrollTop).toBe(0);
  });

  it("keeps the end exclusive and allows a single frame at either edge", () => {
    renderFixture();
    move("Range start", "Home");
    move("Range end", "Home");
    expect(value("Range end")).toBe(1);
    move("Range start", "ArrowRight");
    expect(value("Range start")).toBe(0);
    move("Range end", "End");
    move("Range start", "End");
    expect(value("Range start")).toBe(FRAMES - 1);
    move("Range start", "ArrowLeft", true);
    expect(value("Range start")).toBe(FRAMES - 31);
    expect(timecode(FRAMES - 1)).toBe("00:43:29");
  });

  it("compares in-picture on one clock with wipe split, audition in Mixer, and commits proposal cleanly", () => {
    const { container } = renderFixture();
    // Open the Ready change from Changes -> activates in-picture Compare wipe.
    fireEvent.click(screen.getByRole("button", { name: /Sync the fork to “branch”/ }));
    expect(container.querySelectorAll("video")).toHaveLength(1);
    expect(container.querySelectorAll(".lv-film-new canvas")).toHaveLength(1);
    expect(screen.getByRole("slider", { name: "Compare split" })).toBeTruthy();

    // Audio audition lives in Mixer while comparing.
    clickTab("Mixer");
    const auditionGroup = screen.getByRole("group", { name: "Monitor audio" });
    const proposedBtn = within(auditionGroup).getByRole("button", { name: "Proposed" });
    const beforeBtn = within(auditionGroup).getByRole("button", { name: "Before" });
    expect(proposedBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(beforeBtn);
    expect(beforeBtn.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(proposedBtn);
    expect(proposedBtn.getAttribute("aria-pressed")).toBe("true");

    // Proposal fork renders only within its cue/range.
    const forkCount = () => container.querySelectorAll('[data-fork="true"]').length;
    expect(forkCount()).toBe(1);
    move("Playhead", "Home");
    expect(value("Playhead")).toBe(930);
    expect(forkCount()).toBe(0);
    move("Playhead", "End");
    expect(value("Playhead")).toBe(1139);

    clickButton("Use it");
    expect(screen.queryByRole("slider", { name: "Compare split" })).toBeNull();
    expect(forkCount()).toBe(1);
    clickButton("Next frame");
    expect(forkCount()).toBe(0);
  });

  it("returns Ask again to the range comment composer with draft preserved", async () => {
    renderFixture();
    fireEvent.change(screen.getByLabelText("Range comment"), { target: { value: "Keep music" } });
    fireEvent.click(screen.getByRole("button", { name: /Sync the fork to “branch”/ }));
    expect(value("Playhead")).toBe(990);
    expect(screen.getByText("Before")).toBeTruthy();
    expect(screen.getByText("New · v2")).toBeTruthy();
    move("Playhead", "ArrowLeft");
    expect(document.querySelector('[data-fork="true"]')).toBeNull();
    clickButton("Ask again");
    const input = screen.getByDisplayValue("Sync the fork to “branch”.");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(input);
  });

  it("layers accepted titles in acceptance order without changing the source", () => {
    const edit = { ...sample[0], title: "Later" };
    expect(picture(90, [sample[0], edit]).title).toBe("Later");
    expect(picture(210, [edit]).title).toBe("Memory");
    expect(picture(90, []).title).toBe("Context");
  });
});

it("keeps the playhead at zero when the handle is clamped", () => {
  renderFixture();
  move("Range start", "Home");
  move("Range start", "ArrowLeft");
  expect(value("Playhead")).toBe(0);
});

it("blocks acceptance of an old proposal after a split", () => {
  renderFixture();
  clickButton("Split");
  fireEvent.click(screen.getByRole("button", { name: /Sync the fork to “branch”/ }));
  expect((screen.getByRole("button", { name: "Use it" }) as HTMLButtonElement).disabled).toBe(true);
});

it("applies direct Look and Text adjustments without creating comments and restricts them to the selection", () => {
  renderFixture();
  clickTab("Text");
  fireEvent.change(screen.getByLabelText("Caption text"), { target: { value: "New caption" } });
  clickTab("Look");
  fireEvent.change(slider("Contrast"), { target: { value: "80" } });
  fireEvent.click(screen.getByRole("button", { name: "Upright" }));
  expect((document.querySelector(".lv-film") as HTMLElement).style.getPropertyValue("--lv-ar")).toBe("9 / 16");
  expect((document.querySelector(".lv-layer") as HTMLElement).style.clipPath).toBe("");
  clickTab(/^Changes/);
  expect(document.querySelector(".lv-caption")?.textContent).toBe("New caption");
  expect(screen.getByText("Changes · 3")).toBeTruthy();
  const layer = () => (document.querySelector(".lv-layer") as HTMLElement).style.filter;
  expect(layer()).toContain("contrast(80%)");
  move("Playhead", "Home");
  expect(layer()).toContain("contrast(100%)");
  expect(document.querySelector(".lv-caption")).toBeNull();
});

it("preserves drafts per project across Projects view and film menu", () => {
  renderFixture();
  fireEvent.change(screen.getByLabelText("Range comment"), { target: { value: "Please retime" } });
  fireEvent.click(screen.getByRole("button", { name: "Context trees" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "All projects…" }));
  clickButton("New film");
  expect(screen.getByText("No film yet")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Untitled/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Context trees" }));
  expect(screen.getByDisplayValue("Please retime")).toBeTruthy();
});

it("shows real clips and opens Look transition editing from timeline without dummy placeholder chips", () => {
  const { container } = renderFixture();
  expect(container.querySelectorAll(".lv-clip-card .lv-art")).toHaveLength(5);
  expect(container.querySelectorAll('[data-track="Video"] svg')).toHaveLength(5);
  expect(container.querySelectorAll('[data-track="Captions"] span')).toHaveLength(0);
  expect(screen.queryByText("Impact")).toBeNull();
  clickButton("Transition");
  expect(screen.getByRole("group", { name: "Transition" })).toBeTruthy();
});

it("edits storyboard inline in LeftRail without dead peg buttons, reopens approval on change, and reflects approval in Export popover", () => {
  renderFixture();
  clickTab("Storyboard");
  expect(screen.queryByText("Direction peg")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Approved · Request changes/ }));
  expect(screen.getByText("Awaiting approval")).toBeTruthy();
  clickButton("Approve both");
  fireEvent.change(screen.getByLabelText("Branching"), { target: { value: "Delay the fork." } });
  expect(screen.getByText("Awaiting approval")).toBeTruthy();

  clickButton("Export");
  const dialog = screen.getByRole("dialog", { name: "Export" });
  expect(within(dialog).getByRole("group", { name: "Frame rate" })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: /Approve the storyboard/ }));
  expect(screen.getByDisplayValue("Delay the fork.")).toBeTruthy();
  clickButton("Approve both");
  clickButton("Export");
  expect(screen.queryByText(/Approve the storyboard/)).toBeNull();
});

it("uses sample keyframes in Look and caption text in Text only in the source range", () => {
  const { container } = renderFixture();
  clickTab("Look");
  const keys = container.querySelectorAll(".lv-keyline button");
  expect(keys).toHaveLength(3);
  fireEvent.click(keys[1]);
  expect(value("Playhead")).toBe(1035);
  clickTab("Text");
  expect(screen.getByDisplayValue("Branch, rewind and replay.")).toBeTruthy();
  move("Range end", "ArrowLeft");
  expect((screen.getByLabelText("Caption text") as HTMLTextAreaElement).value).toBe("");
});

it("tucks speech model behind a disclosure inside Text Auto captions and folds rails via drawer buttons", () => {
  const { container } = renderFixture();
  clickTab("Text");
  clickButton("Write captions from the voice");
  const disclosure = container.querySelector("details.lv-model-disclosure") as HTMLDetailsElement;
  expect(disclosure).toBeTruthy();
  expect(disclosure.open).toBe(false);

  clickButton("Clips, sound and plan");
  expect(container.querySelector(".lv-ed")?.getAttribute("data-open")).toBe("left");
  clickButton("Changes and settings");
  expect(container.querySelector(".lv-ed")?.getAttribute("data-open")).toBe("right");
});

it("keeps untouched ultrawide source uncropped until Wide is explicitly selected", async () => {
  const base = createWorkspace(
    {
      ...sampleProject(),
      id: "wide-src",
      name: "Ultrawide",
      approved: true,
      media: { id: "m1", name: "wide.mp4", frames: 300, width: 2560, height: 1080 },
      storyboard: [],
      direction: "",
    },
    false,
  );
  const ultrawide = {
    version: 1,
    index: 0,
    projects: [
      {
        ...base,
        frame: 0,
        range: { start: 0, end: 300 },
        cut: {
          ...base.cut,
          sequence: { ...base.cut.sequence, clips: [{ start: 0, end: 300 }] },
        },
      },
    ],
  };
  const store = {
    load: async <T,>() => ({ revision: 1, state: structuredClone(ultrawide) as T }),
    save: async (_v: unknown, r: number) => r + 1,
    putMedia: async () => "m1",
    getMedia: async () => new Blob(),
  };
  render(<VideoEditor store={store} />);
  await screen.findByRole("button", { name: "Ultrawide" });
  const film = () => document.querySelector(".lv-film") as HTMLElement;
  const layer = () => document.querySelector(".lv-layer") as HTMLElement;
  expect(film().style.getPropertyValue("--lv-ar")).toBe("2560 / 1080");
  expect(layer().style.clipPath).toBe("");
  clickTab("Look");
  fireEvent.click(screen.getByRole("button", { name: "Wide" }));
  expect(film().style.getPropertyValue("--lv-ar")).toBe("16 / 9");
  expect(layer().style.clipPath).toBe("");
});

it("adds, renames, hides, mutes, reorders within kind, drops clips to make a layer, and removes layers with undo", () => {
  const { container } = renderFixture();

  // Add picture, text, and sound layers via the '+' controls.
  fireEvent.click(screen.getByRole("button", { name: "Add picture layer" }));
  fireEvent.click(screen.getByRole("button", { name: "Add text layer" }));
  fireEvent.click(screen.getByRole("button", { name: "Add sound layer" }));

  expect(container.querySelectorAll('.lv-lab-row[data-kind="picture"]')).toHaveLength(2);
  expect(container.querySelectorAll('.lv-lab-row[data-kind="text"]')).toHaveLength(2);
  expect(container.querySelectorAll('.lv-lab-row[data-kind="sound"]')).toHaveLength(4);

  // Double-click label to rename.
  const pic2Btn = screen.getByRole("button", { name: "Picture 2" });
  fireEvent.doubleClick(pic2Btn);
  const renameInput = screen.getByLabelText("Rename Picture 2") as HTMLInputElement;
  fireEvent.change(renameInput, { target: { value: "B-roll" } });
  fireEvent.keyDown(renameInput, { key: "Enter" });
  expect(screen.getByRole("button", { name: "B-roll" })).toBeTruthy();

  // Hide picture layer and mute sound layer at the label.
  fireEvent.click(screen.getByRole("button", { name: "Hide B-roll" }));
  expect(screen.getByRole("button", { name: "Show B-roll" }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Mute Voice" }));
  expect(screen.getByRole("button", { name: "Unmute Voice" }).getAttribute("aria-pressed")).toBe("true");

  // Removing an EMPTY layer happens immediately without confirmation, and Undo restores it.
  fireEvent.click(screen.getByRole("button", { name: "Remove B-roll" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "B-roll" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
  expect(screen.getByRole("button", { name: "B-roll" })).toBeTruthy();

  // Dragging a clip above Picture creates a new picture layer named after the clip and shows it in preview.
  const dropZone = container.querySelector('[data-drop-new-picture="true"]') as HTMLElement;
  const clipPayload = JSON.stringify({ name: "Branch", sourceStart: 900, duration: 120 });
  fireEvent.drop(dropZone, {
    dataTransfer: {
      types: ["application/x-lens-video-clip"],
      getData: (mime: string) => (mime === "application/x-lens-video-clip" ? clipPayload : ""),
    },
  });
  expect(screen.getByRole("button", { name: "Branch" })).toBeTruthy();
  expect(container.querySelector(".lv-pip-layer")?.getAttribute("aria-label")).toContain("Branch");

  // Removing a NON-EMPTY layer asks for confirmation first, then removes and allows Undo.
  fireEvent.click(screen.getByRole("button", { name: "Remove Branch" }));
  expect(screen.getByRole("alertdialog", { name: "Remove Branch" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(screen.queryByRole("button", { name: "Branch" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
  expect(screen.getByRole("button", { name: "Branch" })).toBeTruthy();

  // Reorder upper picture layers by dragging label within picture kind.
  const beforeOrder = Array.from(container.querySelectorAll('.lv-lab-row[data-kind="picture"]')).map((el) =>
    el.querySelector(".lv-lab-name")?.textContent,
  );
  expect(beforeOrder).toEqual(["Branch", "B-roll", "Picture"]);
  const rows = container.querySelectorAll('.lv-lab-row[data-kind="picture"]');
  const dragData: Record<string, string> = {};
  const dt = {
    types: ["application/x-lens-video-layer"],
    setData: (k: string, v: string) => {
      dragData[k] = v;
    },
    getData: (k: string) => dragData[k] ?? "",
    effectAllowed: "move",
    dropEffect: "move",
  };
  fireEvent.dragStart(rows[0]!, { dataTransfer: dt });
  fireEvent.dragOver(rows[1]!, { dataTransfer: dt });
  fireEvent.drop(rows[1]!, { dataTransfer: dt });
  const afterOrder = Array.from(container.querySelectorAll('.lv-lab-row[data-kind="picture"]')).map((el) =>
    el.querySelector(".lv-lab-name")?.textContent,
  );
  expect(afterOrder).toEqual(["B-roll", "Branch", "Picture"]);
});

it("opens Mixer, Text, and Look when selecting Sound, Titles, and Picture tracks in the timeline", () => {
  renderFixture();
  const rightTablist = screen.getByRole("tablist", { name: "Inspector tabs" });
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  expect(within(rightTablist).getByRole("tab", { name: "Mixer" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Titles" }));
  expect(within(rightTablist).getByRole("tab", { name: "Text" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Picture" }));
  expect(within(rightTablist).getByRole("tab", { name: "Look" }).getAttribute("aria-selected")).toBe("true");
});

it("cuts sounds independently in the timeline (drop, fade, split, remove, undo) and shares the Sound library across films", async () => {
  const mediaBlobs = new Map<string, Blob>();
  let savedState: unknown = null;
  const store: import("./storage").VideoStorage = {
    load: async <T,>() => ({ revision: 0, state: savedState as T | null }),
    save: async (state: unknown, rev: number) => {
      savedState = state;
      return rev + 1;
    },
    putMedia: async (blob: Blob) => {
      const id = `sndmedia-${mediaBlobs.size + 1}`.padEnd(32, "0");
      mediaBlobs.set(id, blob);
      return id;
    },
    getMedia: async (id: string) => mediaBlobs.get(id) ?? new Blob(["audio"], { type: "audio/wav" }),
  };

  const firstFilm = createWorkspace(sampleProject(), true);
  const secondFilm = createWorkspace({ ...sampleProject(), id: "second-film", name: "Second cut" }, false);
  const { container } = render(<VideoEditor store={store} initialProjects={[firstFilm, secondFilm]} />);

  // Open Sound left tab and verify both "In this film" and "Library" scopes exist.
  await screen.findAllByRole("tab", { name: "Sound" });
  clickTab("Sound");
  expect(screen.getByRole("button", { name: "In this film" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Library" })).toBeTruthy();

  // Load a real audio file -> saves to shared Library and places a sound clip at the playhead.
  const audioInput = screen.getByLabelText("Load a sound") as HTMLInputElement;
  const audioFile = new File([new Uint8Array([1, 2, 3, 4])], "Harbour bell.wav", { type: "audio/wav" });
  fireEvent.change(audioInput, { target: { files: [audioFile] } });

  const placedClip = await screen.findByLabelText(/Harbour bell on Voice/i);
  expect(placedClip).toBeTruthy();
  expect(screen.getByText(/Only .Harbour bell./)).toBeTruthy();

  // Adjust clip fade-in in Mixer card.
  const fadeInSlider = screen.getByRole("slider", { name: /Clip fade in/i }) as HTMLInputElement;
  fireEvent.change(fadeInSlider, { target: { value: "0.8" } });
  expect(fadeInSlider.value).toBe("0.8");

  // Move playhead into middle of the sound clip and split it via the Split toolbar button.
  const playhead = screen.getByRole("slider", { name: "Playhead" });
  fireEvent.keyDown(playhead, { key: "ArrowRight", shiftKey: true });
  fireEvent.keyDown(playhead, { key: "ArrowRight", shiftKey: true });
  fireEvent.click(screen.getByRole("button", { name: "Split" }));
  expect(container.querySelectorAll(".lv-snd-clip")).toHaveLength(2);

  // Remove the selected second half and verify Undo restores it.
  fireEvent.click(screen.getByRole("button", { name: "Remove sound clip" }));
  expect(container.querySelectorAll(".lv-snd-clip")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
  expect(container.querySelectorAll(".lv-snd-clip")).toHaveLength(2);

  // Switch to the second film and verify "Harbour bell" is available in the shared Sound Library.
  fireEvent.click(screen.getByRole("button", { name: "Context trees" }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Second cut" }));
  clickTab("Sound");
  fireEvent.click(screen.getByRole("button", { name: "Library" }));
  expect(screen.getByRole("button", { name: "Put Harbour bell into the film" })).toBeTruthy();
});

it("takes a video opened from Files in, however long and wide, as a film of its own and leaves the film in work as it was", async () => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:film", revokeObjectURL: () => {} }));
  const element = HTMLVideoElement.prototype;
  vi.spyOn(element, "videoWidth", "get").mockReturnValue(5120);
  vi.spyOn(element, "videoHeight", "get").mockReturnValue(1440);
  vi.spyOn(element, "duration", "get").mockReturnValue(3 * 3600);
  vi.spyOn(element, "src", "set").mockImplementation(function (this: HTMLVideoElement) {
    queueMicrotask(() => this.onloadeddata?.(new Event("loadeddata")));
  });
  let saved: { projects: Array<{ project: { name: string }; cut: unknown }> } | null = null;
  const putMedia = vi.fn(async () => "m1");
  const store: import("./storage").VideoStorage = {
    load: async <T,>() => ({ revision: 0, state: saved as T | null }),
    save: async (state: unknown, revision: number) => { saved = structuredClone(state) as typeof saved; return revision + 1; },
    putMedia,
    getMedia: async () => new Blob(),
  };
  const inWork = createWorkspace(sampleProject(), true);
  const film = new File([new Uint8Array([1, 2, 3])], "harbour.mp4", { type: "video/mp4" });
  Object.defineProperty(film, "size", { value: 6e9 });
  let left: File | null = film;
  const handedFile = { name: film.name, take: () => { const file = left; left = null; return file ? Promise.resolve(file) : null; } };

  render(<VideoEditor store={store} initialProjects={[inWork]} handedFile={handedFile} />);

  await screen.findByRole("button", { name: "harbour.mp4" });
  expect(putMedia).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(saved?.projects.map(({ project }) => project.name)).toEqual([inWork.project.name, "harbour.mp4"]));
  expect(saved!.projects[0]!.cut).toEqual(inWork.cut);
  vi.restoreAllMocks();
});

it("shows no channel mixer until a sound layer is highlighted, then opens its channel strip, presets, solo, and whole-film dial", () => {
  const { container } = renderFixture();

  // Nothing highlighted -> Mixer shows empty prompt, no channel fader or presets, but whole-film dial is present.
  clickTab("Mixer");
  expect(screen.getByText("No layer is chosen")).toBeTruthy();
  expect(screen.queryByRole("group", { name: "Channel presets" })).toBeNull();
  const masterDial = screen.getByRole("slider", { name: "Volume of the whole film" });
  expect(masterDial.getAttribute("aria-valuenow")).toBe("0");
  fireEvent.keyDown(masterDial, { key: "ArrowDown", shiftKey: true });
  expect(masterDial.getAttribute("aria-valuenow")).toBe("-3");

  // Highlighting a picture layer -> still no mixer channel.
  fireEvent.click(screen.getByRole("button", { name: "Picture" }));
  clickTab("Mixer");
  expect(screen.getByText("Picture has no sound")).toBeTruthy();

  // Highlighting Voice opens the Voice channel strip with all controls.
  fireEvent.click(screen.getByRole("button", { name: "Voice" }));
  expect(screen.getByRole("slider", { name: "Voice volume" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Gain" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Pan" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "EQ Low" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "EQ Low mid" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "EQ High mid" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "EQ High" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Threshold" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Ratio" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Make-up" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Noise off" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "De-esser" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Reverb" })).toBeTruthy();
  expect(screen.getByRole("slider", { name: "Delay" })).toBeTruthy();

  // Applying "Clear voice" preset turns on EQ, Compressor, and Noise switches with preset values.
  fireEvent.click(screen.getByRole("button", { name: "Clear voice" }));
  expect(screen.getByRole("switch", { name: "Equalizer" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("switch", { name: "Compressor" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("switch", { name: "Noise" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByRole("slider", { name: "EQ Low" }).getAttribute("aria-valuenow")).toBe("-8");

  // Soloing Voice dims non-soloed sound layers (Music, Effects) in the timeline.
  const soloBtn = screen.getByRole("button", { name: "Solo Voice" });
  fireEvent.click(soloBtn);
  expect(soloBtn.getAttribute("aria-pressed")).toBe("true");
  const musicLane = container.querySelector('.lv-tl-lane[data-track="Music"]');
  const voiceLane = container.querySelector('.lv-tl-lane[data-track="Voice"]');
  expect(musicLane?.getAttribute("data-muted")).toBe("true");
  expect(voiceLane?.getAttribute("data-muted")).toBeNull();
});

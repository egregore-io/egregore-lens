import { describe, expect, it } from "vitest";
import type { PersistedActionItem } from "@/runtime/types/projects";
import {
  buildMockupApprovalUpdate,
  deriveMockupState,
  findTicketByIdOrRef,
  formatApprovalUpdateNote,
  normalizeMockupPath,
  readMockupApproval,
  sameMockupFamily,
} from "./mockupApproval";

function ticket(overrides: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id: "uuid-1040",
    ref: "T-1040",
    title: "Mockups pane approval",
    egregoreProjectId: "proj-1",
    updatedAt: 1700000000,
    metadata: {},
    ...overrides,
  } as unknown as PersistedActionItem;
}

describe("normalizeMockupPath", () => {
  it("normalizes backslashes, repeated slashes, and trailing slashes", () => {
    expect(normalizeMockupPath("C:\\work\\mockups\\\\notify.html/")).toBe("C:/work/mockups/notify.html");
    expect(normalizeMockupPath("/work/mockups/notify.html")).toBe("/work/mockups/notify.html");
    expect(normalizeMockupPath("/")).toBe("/");
  });
});

describe("readMockupApproval", () => {
  it("reads valid approval metadata", () => {
    expect(
      readMockupApproval({
        mockup_approved_path: "/work/mockups/notify-v2.html",
        mockup_approved_version: "v2",
        mockup_approved_hash: "h2",
        mockup_approved_at: "2026-12-06T04:00:00.000Z",
      }),
    ).toEqual({
      path: "/work/mockups/notify-v2.html",
      version: "v2",
      hash: "h2",
      approvedAt: "2026-12-06T04:00:00.000Z",
    });
  });

  it("returns null when path or version is missing or empty, and ignores non-string optional fields", () => {
    expect(readMockupApproval(undefined)).toBeNull();
    expect(readMockupApproval({})).toBeNull();
    expect(readMockupApproval({ mockup_approved_path: "", mockup_approved_version: "v1" })).toBeNull();
    expect(readMockupApproval({ mockup_approved_path: "/a.html", mockup_approved_version: "  " })).toBeNull();
    expect(
      readMockupApproval({
        mockup_approved_path: 42 as unknown as string,
        mockup_approved_version: "v1",
      }),
    ).toBeNull();
    expect(
      readMockupApproval({
        mockup_approved_path: "/a.html",
        mockup_approved_version: "v1",
        mockup_approved_hash: 123,
        mockup_approved_at: null,
      }),
    ).toEqual({
      path: "/a.html",
      version: "v1",
      hash: "",
      approvedAt: "",
    });
  });
});

describe("sameMockupFamily", () => {
  it("matches exact paths across separators and sibling -vN files in the same folder", () => {
    expect(sameMockupFamily("C:\\work\\mockups\\notify.html", "C:/work/mockups/notify.html")).toBe(true);
    expect(sameMockupFamily("/work/mockups/notify-v1a.html", "/work/mockups/notify-v1b.html")).toBe(true);
    expect(sameMockupFamily("/work/mockups/notify_v1.html", "/work/mockups/notify-v2.htm")).toBe(true);
  });

  it("rejects different folders or different stems", () => {
    expect(sameMockupFamily("/work/a/notify-v1a.html", "/work/b/notify-v1b.html")).toBe(false);
    expect(sameMockupFamily("/work/mockups/notify-v1.html", "/work/mockups/other-v1.html")).toBe(false);
    expect(sameMockupFamily("/work/mockups/notify.html", "/work/mockups/notify-v2.html")).toBe(false);
  });
});

describe("deriveMockupState", () => {
  const approval = {
    path: "/work/mockups/notify-v1b.html",
    version: "v1b",
    hash: "hash-1b",
    approvedAt: "2026-12-06T04:00:00.000Z",
  };

  it("returns in-review when no approval exists", () => {
    expect(
      deriveMockupState({ path: "/work/mockups/notify-v1b.html", versionLabel: "v1b", approval: null }),
    ).toBe("in-review");
  });

  it("returns approved when path, version, and hash match", () => {
    expect(
      deriveMockupState({
        path: "/work/mockups/notify-v1b.html",
        versionLabel: "v1b",
        sourceHash: "hash-1b",
        approval,
      }),
    ).toBe("approved");
    expect(
      deriveMockupState({
        path: "\\work\\mockups\\notify-v1b.html",
        versionLabel: "v1b",
        approval,
      }),
    ).toBe("approved");
  });

  it("returns superseded when version, hash, or sibling path differs", () => {
    expect(
      deriveMockupState({
        path: "/work/mockups/notify-v2.html",
        versionLabel: "v2",
        approval,
      }),
    ).toBe("superseded");
    expect(
      deriveMockupState({
        path: "/work/mockups/notify-v1b.html",
        versionLabel: "v2",
        approval,
      }),
    ).toBe("superseded");
    expect(
      deriveMockupState({
        path: "/work/mockups/notify-v1b.html",
        versionLabel: "v1b",
        sourceHash: "hash-edited",
        approval,
      }),
    ).toBe("superseded");
  });
});

describe("buildMockupApprovalUpdate", () => {
  it("preserves existing metadata, writes flat primitive approval keys, and sets expected guards + note", () => {
    const now = new Date("2026-12-06T12:34:56.000Z");
    const item = ticket({
      metadata: {
        mockup_path: "/work/mockups/notify-v1a.html",
        custom_flag: true,
        priority_rank: 2,
      },
    });

    expect(formatApprovalUpdateNote("notify", "v1b", now)).toBe("Approved notify v1b · 2026-12-06");
    expect(
      buildMockupApprovalUpdate(item, {
        path: "/work/mockups/notify-v1b.html",
        name: "notify",
        versionLabel: "v1b",
        sourceHash: "h1b",
        now,
      }),
    ).toEqual({
      patch: {
        metadata: {
          mockup_path: "/work/mockups/notify-v1a.html",
          custom_flag: true,
          priority_rank: 2,
          mockup_approved_path: "/work/mockups/notify-v1b.html",
          mockup_approved_version: "v1b",
          mockup_approved_hash: "h1b",
          mockup_approved_at: "2026-12-06T12:34:56.000Z",
        },
      },
      options: {
        expectedProjectId: "proj-1",
        expectedUpdatedAt: 1700000000,
        updateNote: "Approved notify v1b · 2026-12-06",
      },
    });
  });
});

describe("findTicketByIdOrRef", () => {
  it("matches by UUID and case-insensitive ref", () => {
    const items = [
      ticket({ id: "uuid-1", ref: "T-1040" }),
      ticket({ id: "uuid-2", ref: "T-1041" }),
    ];
    expect(findTicketByIdOrRef("uuid-2", items)?.id).toBe("uuid-2");
    expect(findTicketByIdOrRef("t-1040", items)?.id).toBe("uuid-1");
    expect(findTicketByIdOrRef("T-9999", items)).toBeNull();
    expect(findTicketByIdOrRef(undefined, items)).toBeNull();
  });
});

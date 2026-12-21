import { describe, expect, it } from "vitest";
import type { PersistedActionItem } from "@/runtime/types/projects";
import {
  buildMockupApprovalLink,
  deriveMockupState,
  findTicketByIdOrRef,
  normalizeMockupPath,
  readMockupApproval,
  sameMockupFamily,
  ticketsAttachingMockup,
} from "./mockupApproval";
import type { ActionItemDocument } from "@/runtime/types/projects";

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

describe("buildMockupApprovalLink", () => {
  it("writes one versioned typed approval with revision guards, not unrelated ticket metadata", () => {
    const item = ticket({metadata:{ private:"not copied" }});
    expect(buildMockupApprovalLink(item, {
      path:"/work/mockups/notify-v1b.html", versionLabel:"v1b", sourceHash:"h1b",
      now:new Date("2026-12-06T12:34:56.000Z"),
    })).toEqual({
      fromId:item.id, kind:"documented_by", toType:"document",
      toRef:"/work/mockups/notify-v1b.html", toVersion:"v1b",
      expectedProjectId:"proj-1", expectedUpdatedAt:1700000000,
      metadata:{ docType:"mockup", docKind:"mockup", approved:true, sourceHash:"h1b", approvedAt:"2026-12-06T12:34:56.000Z" },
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

describe("ticketsAttachingMockup", () => {
  const folder = "/home/e/p/egregore-nexus/.git/internal-docs/mockups/gateway-signup-mockups";
  function attached(itemId: string, target: string, kind: ActionItemDocument["kind"] = "file"): ActionItemDocument {
    return {
      id: `doc-${itemId}-${target}`, item_id: itemId, kind, target, label: "", file_name: target.split("/").pop() ?? "",
      location: "", exists: true, is_image: false, created_at: 1, created_by: "director",
    };
  }
  const primaryTicket = ticket({ id: "uuid-1108", ref: "T-1108", title: "Gateway signup" });
  const secondaryTicket = ticket({ id: "uuid-1200", ref: "T-1200", title: "Other" });

  it("finds the ticket a newer version inherits from a file attached in the same <topic>-mockups folder", () => {
    const matches = ticketsAttachingMockup(`${folder}/signup-v2.html`, [attached("uuid-1108", `${folder}/signup-v1.html`)], [primaryTicket, secondaryTicket]);
    expect(matches.map((item) => item.ref)).toEqual(["T-1108"]);
  });

  it("inherits a typed Board mock-up from the topic folder but ignores removed links", () => {
    const link = { id:"l", fromId:primaryTicket.id, kind:"documented_by", toType:"document", toRef:folder+"/signup-v1.html",
      toVersion:"v1", state:"active", metadata:{docKind:"mockup"}, createdAt:1, updatedAt:1 };
    const linked = { ...primaryTicket, boardLinks:[link] };
    expect(ticketsAttachingMockup(folder+"/signup-v2.html", [], [linked])).toEqual([linked]);
    expect(ticketsAttachingMockup(folder+"/signup-v2.html", [], [{...linked, boardLinks:[{...link,state:"pruned"}]}])).toEqual([]);
  });

  it("prefers the ticket with the exact file attached over a folder match", () => {
    const matches = ticketsAttachingMockup(
      `${folder}/signup-v2.html`,
      [attached("uuid-1108", `${folder}/signup-v1.html`), attached("uuid-1200", `${folder}//signup-v2.html`)],
      [primaryTicket, secondaryTicket],
    );
    expect(matches.map((item) => item.ref)).toEqual(["T-1200"]);
  });

  it("returns every ticket that matches so the caller can ask, once per ticket", () => {
    const matches = ticketsAttachingMockup(
      `${folder}/signup-v2.html`,
      [
        attached("uuid-1108", `${folder}/signup-v1.html`),
        attached("uuid-1108", `${folder}/index.html`),
        attached("uuid-1200", `${folder}/signup-v1.html`),
      ],
      [primaryTicket, secondaryTicket],
    );
    expect(matches.map((item) => item.ref)).toEqual(["T-1108", "T-1200"]);
  });

  it("ignores links, other folders, a plain mockups/ folder and tickets it cannot see", () => {
    expect(ticketsAttachingMockup(`${folder}/signup-v2.html`, [attached("uuid-1108", `https://x.test${folder}/a.html`, "url")], [primaryTicket])).toEqual([]);
    expect(ticketsAttachingMockup(`${folder}/signup-v2.html`, [attached("uuid-1108", "/work/other-mockups/a.html")], [primaryTicket])).toEqual([]);
    expect(ticketsAttachingMockup("/work/mockups/b.html", [attached("uuid-1108", "/work/mockups/a.html")], [primaryTicket])).toEqual([]);
    expect(ticketsAttachingMockup(`${folder}/signup-v2.html`, [attached("uuid-9", `${folder}/signup-v1.html`)], [primaryTicket])).toEqual([]);
  });
});

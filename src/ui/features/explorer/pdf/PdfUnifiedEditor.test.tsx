// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { fileOwnerRecipient, type CommentDeliveryBatchView, type CommentRecipientView } from "@/ports/comments/CommentsPort";
import type {
  ReviewFile,
  ReviewMark,
  ReviewRecordSaveInput,
  ReviewRestoreVersionResult,
  ReviewSuggestion,
  ReviewVersion,
} from "@/runtime/types/reviews";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import {
  consumeExplorerFileOpenRequest,
  requestExplorerFileOpen,
  useExplorerFileOpenRequest,
} from "@/stores/workbench/explorer/explorerOpenRequests";
import { FileViewer } from "../FileViewer";
import type { RequestedFileThreadFocus, StandaloneFileAgent } from "../useFileReaderComments";
import { sha256Hex } from "./pdfSha256";
import { LaneInbox, useLaneInboxState } from "../../../../../plugins/lens.nexus/ui/LaneInbox";
import { rowInboxItems, type InboxItem, type InboxReads } from "../../../../../plugins/lens.nexus/ui/laneInbox";
import { isFileDiscussion } from "../../../../../plugins/lens.nexus/ui/messageThread";

const pdfStyles = readFileSync(resolve(__dirname, "./PdfEditor.css"), "utf8");

const mocks = vi.hoisted(() => ({
  defaultSend: vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "nexus", messageId: "m1" })),
  projectDeliveryFor: vi.fn<(_projectId: string | null) => CommentDelivery | null | undefined>(),
  port: {
    subscribe: vi.fn(() => () => {}),
    appendComment: vi.fn(),
    closeThread: vi.fn(),
    reopenThread: vi.fn(),
    listRecipients: vi.fn(async (_threadId: string): Promise<CommentRecipientView[]> => []),
    addRecipient: vi.fn(),
    admitForDelivery: vi.fn(),
    recordReceipt: vi.fn(),
    prepareDeliveryBatch: vi.fn(),
    recordBatchReceipt: vi.fn(),
  },
  targets: [
    {
      linkId: "link-triage",
      label: "triage",
      state: "online",
      recipient: { projectId: "proj-1", kind: "nexus", source: "nexus", targetId: "triage" },
    },
    {
      linkId: "link-pulse",
      label: "pulse",
      state: "online",
      recipient: { projectId: "proj-1", kind: "nexus", source: "nexus", targetId: "pulse" },
    },
  ] as CommentDeliveryTarget[],
}));

vi.mock("@/ports/comments/runtimeCommentsPort", () => ({
  useRuntimeCommentsPort: () => mocks.port,
}));

vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: ({ projectId }: { projectId: string | null }) => mocks.projectDeliveryFor(projectId) ?? ({
    projectManagerLinkId: "link-triage",
    targets: mocks.targets,
    loading: false,
    unavailableReason: null,
    storedRecipientLabel: () => null,
    askerLinkId: null,
    assigneeLinkId: null,
    send: mocks.defaultSend,
  }),
}));

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", async () => {
  const { PDFDocument: PdfLibDoc } = await import("@cantoo/pdf-lib");
  const { buildPageViewportGeometry: buildGeom } = await import("./pdfDocumentModel");
  return {
    GlobalWorkerOptions: { workerSrc: "" },
    Util: {
      transform: (m1: number[], m2: number[]) => [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
      ],
    },
    getDocument: ({ data, password }: { data: Uint8Array; password?: string }) => {
      const promise = (async () => {
        let doc: Awaited<ReturnType<typeof PdfLibDoc.load>>;
        try {
          doc = await PdfLibDoc.load(data, {
            ...(password ? { password } : {}),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/encrypt|password/i.test(msg)) {
            throw Object.assign(new Error("Password required"), { name: "PasswordException" });
          }
          throw err;
        }
        const pages = doc.getPages();
        return {
          numPages: pages.length,
          getPage: async (pageNum: number) => {
            const page = pages[pageNum - 1];
            const media = page.getMediaBox();
            const crop = page.getCropBox();
            const viewBox: [number, number, number, number] = [
              Math.max(media.x, crop.x),
              Math.max(media.y, crop.y),
              Math.min(media.x + media.width, crop.x + crop.width),
              Math.min(media.y + media.height, crop.y + crop.height),
            ];
            const pageRotate = page.getRotation().angle;
            return {
              rotate: pageRotate,
              getViewport: ({
                scale = 1,
                rotation = pageRotate,
              }: {
                scale?: number;
                rotation?: number;
              }) => {
                const geom = buildGeom(viewBox, rotation);
                const t = geom.transform.map((v) => v * scale);
                return {
                  scale,
                  rotation: geom.rotation,
                  viewBox: geom.viewBox,
                  width: geom.width * scale,
                  height: geom.height * scale,
                  transform: t,
                  convertToViewportPoint: (x: number, y: number) => [
                    t[0] * x + t[2] * y + t[4],
                    t[1] * x + t[3] * y + t[5],
                  ],
                };
              },
              render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
              getAnnotations: async () => [],
              getTextContent: async () => ({
                items: [
                  {
                    str: "2.4x under burst load",
                    transform: [1, 0, 0, 1, 70, 620],
                    width: 180,
                    height: 16,
                  },
                ],
              }),
              cleanup: () => {},
            };
          },
          destroy: async () => {},
        };
      })();
      return { promise, destroy: async () => {} };
    },
  };
});

async function makePdfBytes(pageCount = 1, label = "Initial clause"): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i += 1) {
    const p = doc.addPage([612, 792]);
    p.drawText(`${label} — Page ${i}`, { x: 48, y: 700, size: 14, font });
  }
  return new Uint8Array(await doc.save());
}

async function makeEncryptedPdfBytes(pageCount = 1, password = "secret"): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i += 1) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Encrypted Page ${i}`, { x: 48, y: 700, size: 14, font });
  }
  doc.encrypt({ ownerPassword: `${password}-owner`, userPassword: password });
  return new Uint8Array(await doc.save({ useObjectStreams: false }));
}

function bytesToDataUrl(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return `data:application/pdf;base64,${btoa(bin)}`;
}

function makeSuggestion(overrides: Partial<ReviewSuggestion> = {}): ReviewSuggestion {
  return {
    id: "SUG-1",
    path: "/repo/brief.pdf",
    thread_id: null,
    author: "triage",
    summary: "Tighten SLA figure",
    base_hash: "h1",
    kind: "text_replace",
    page: 1,
    rect: { x: 0.1, y: 0.2, width: 0.4, height: 0.05 },
    before_text: "2.4x under burst load",
    after_text: "3.1x under peak load",
    anchor_key: "p1:b1",
    payload: {},
    status: "pending",
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

async function createUnifiedHarness(options: {
  path?: string;
  initialPages?: number;
  initialMarks?: ReviewMark[];
  projectId?: string | null;
  activeProjectId?: string | null;
  suggestions?: ReviewSuggestion[];
  failNextSave?: boolean;
  failNextRecordSave?: boolean;
  extraVersions?: Array<{
    version: number;
    bytes: Uint8Array;
    kind?: ReviewVersion["kind"];
    summary?: string;
    isCurrentDisk?: boolean;
  }>;
} = {}) {
  const path = options.path ?? "/repo/brief.pdf";
  const projectId = options.projectId === undefined ? "proj-1" : options.projectId;
  let diskBytes = await makePdfBytes(options.initialPages ?? 1, "Initial brief");
  const v1Bytes = diskBytes.slice();
  const versionBytes = new Map<number, Uint8Array>([[1, v1Bytes]]);
  const v1Sha = await sha256Hex(v1Bytes);
  const versions: ReviewVersion[] = [
    {
      number: 1,
      hash: v1Sha,
      source_hash: v1Sha,
      author: "File",
      created_at: 1000,
      edits: [],
      texts: {},
      kind: "initial",
      summary: "Initial PDF baseline",
      merged_count: 1,
    },
  ];
  for (const extra of options.extraVersions ?? []) {
    versionBytes.set(extra.version, extra.bytes.slice());
    const extraSha = await sha256Hex(extra.bytes);
    versions.push({
      number: extra.version,
      hash: extraSha,
      source_hash: extraSha,
      author: "You",
      created_at: 1000 + extra.version,
      edits: [],
      texts: {},
      kind: extra.kind ?? "manual",
      summary: extra.summary ?? `Saved v${extra.version}`,
      merged_count: 1,
    });
    if (extra.isCurrentDisk) {
      diskBytes = extra.bytes.slice();
    }
  }
  const initialDiskSha = await sha256Hex(diskBytes);
  const marks: ReviewMark[] = (options.initialMarks ?? []).map((m) => ({
    ...m,
    entries: [...m.entries],
  }));
  const suggestions: ReviewSuggestion[] = (options.suggestions ?? []).map((s) => ({
    ...s,
    base_hash: s.base_hash === "h1" ? initialDiskSha : s.base_hash,
  }));
  let nextThreadSeq = 1;
  let nextGrantSeq = 1;
  let failSave = Boolean(options.failNextSave);
  let failRecordSave = Boolean(options.failNextRecordSave);

  const snapshotReview = (createdId: string | null = null): ReviewFile => ({
    path,
    project_id: projectId,
    versions: versions.map((v) => ({ ...v })),
    marks: marks.map((m) => ({ ...m, entries: [...m.entries] })),
    suggestions: suggestions.map((s) => ({ ...s })),
    sidecar_error: null,
    created_thread_id: createdId,
  });

  const callOrder: string[] = [];

  const reviewApi = {
    open: vi.fn(async () => snapshotReview()),
    content: vi.fn(async (_p: string, ver: number) => ({
      data_url: bytesToDataUrl(versionBytes.get(ver) ?? diskBytes),
    })),
    note: vi.fn(async (input: {
      page: number; rect: [number, number, number, number]; quote?: string; body: string; project_id?: string;
    }) => {
      callOrder.push("review.note");
      const id = `th-${nextThreadSeq++}`;
      marks.push({
        number: marks.length + 1,
        version: versions.at(-1)!.number,
        page: input.page,
        rect: input.rect,
        key: null,
        quote: input.quote ?? null,
        kept_version: null,
        addressed_version: null,
        sent: false,
        working: false,
        agent: null,
        thread: {
          id,
          ref: `thread:${id}`,
          subject_kind: "file_mark",
          subject_key: path,
          subject: { kind: "file_mark" } as unknown as ReviewMark["thread"]["subject"],
          subject_ref: null,
          project_id: input.project_id ?? projectId,
          title: null,
          state: "open",
          entry_count: 1,
          created_at: Date.now(),
          closed_at: null,
        },
        entries: [
          {
            id: `ent-${id}-1`,
            ref: `entry:ent-${id}-1`,
            thread_id: id,
            number: 1,
            kind: "note",
            author: { type: "user", id: "owner", label: "Owner" },
            source: "local_user",
            relay: null,
            body: input.body,
            created_at: Date.now(),
            recipients: [],
          },
        ],
      });
      return snapshotReview(id);
    }),
    edit: vi.fn(async () => snapshotReview()),
    sendEntry: vi.fn(async (_p: string, threadId: string, _version?: number, entryId?: string) => {
      callOrder.push("review.sendEntry");
      const mark = marks.find((m) => m.thread.id === threadId);
      if (mark) mark.sent = true;
      if (entryId) {
        const exact = mark?.entries.find((e) => e.id === entryId);
        if (!exact) throw new Error(`Unknown entry ${entryId}`);
        return exact;
      }
      return mark!.entries.at(-1)!;
    }),
    keep: vi.fn(async () => snapshotReview()),
    remove: vi.fn(async (_p: string, threadId: string) => {
      const idx = marks.findIndex((m) => m.thread.id === threadId);
      if (idx >= 0) marks.splice(idx, 1);
      return snapshotReview();
    }),
    recordSave: vi.fn(async (input: ReviewRecordSaveInput) => {
      callOrder.push(`recordSave:${input.kind ?? "manual"}`);
      if (failRecordSave) {
        throw new Error("History database is locked");
      }
      if (input.expectedSha256) {
        const currentDiskSha = await sha256Hex(diskBytes);
        if (currentDiskSha !== input.expectedSha256) {
          throw new Error(
            "Saved file changed on disk before history could record the save receipt.",
          );
        }
      }
      const last = versions.at(-1)!;
      const diskSha = input.expectedSha256 ?? (await sha256Hex(diskBytes));
      if (
        input.kind === "manual" &&
        !(input.acceptedSuggestionIds?.length) &&
        last.kind === "manual"
      ) {
        last.hash = diskSha;
        last.source_hash = diskSha;
        last.merged_count = (last.merged_count ?? 1) + 1;
        last.updated_at = Date.now();
        versionBytes.set(last.number, diskBytes.slice());
      } else {
        const num = last.number + 1;
        versions.push({
          number: num,
          hash: diskSha,
          source_hash: diskSha,
          author: input.author ?? "You",
          created_at: Date.now(),
          edits: [],
          texts: {},
          kind: input.kind ?? "manual",
          summary: input.summary ?? "Manual edit",
          merged_count: 1,
          updated_at: Date.now(),
        });
        versionBytes.set(num, diskBytes.slice());
      }
      if (input.acceptedSuggestionIds?.length) {
        const acceptedSet = new Set(input.acceptedSuggestionIds);
        for (const s of suggestions) {
          if (acceptedSet.has(s.id) && s.status === "pending") {
            s.status = "accepted";
          }
        }
      }
      return snapshotReview();
    }),
    suggestionCreate: vi.fn(async () => snapshotReview()),
    suggestionSetStatus: vi.fn(
      async (input: { path: string; suggestionId: string; status: ReviewSuggestion["status"] }) => {
        callOrder.push(`suggestionSetStatus:${input.suggestionId}:${input.status}`);
        const target = suggestions.find((s) => s.id === input.suggestionId);
        if (target) target.status = input.status;
        return snapshotReview();
      },
    ),
    restoreVersion: vi.fn(
      async (_p: string, version: number): Promise<ReviewRestoreVersionResult> => {
        const bytes = versionBytes.get(version) ?? diskBytes;
        return {
          path,
          version,
          hash: await sha256Hex(bytes),
          data_url: bytesToDataUrl(bytes),
        };
      },
    ),
  };

  const beginBinaryFileEdit = vi.fn(async () => {
    const digest = await sha256Hex(diskBytes);
    return {
      path,
      editable: true,
      reason: null,
      grant_id: `grant-${nextGrantSeq++}`,
      size_bytes: diskBytes.byteLength,
      sha256: digest,
      max_bytes: 50 * 1024 * 1024,
    };
  });

  const saveBinaryFileEdit = vi.fn(async ({ bytes }: { bytes: Uint8Array }) => {
    callOrder.push("saveBinaryFileEdit");
    if (failSave) {
      return {
        path,
        status: "refused" as const,
        refusal: "read_only" as const,
        message: "Disk is read-only",
        replayed: false,
        written: false,
        size_bytes: diskBytes.byteLength,
      };
    }
    diskBytes = bytes.slice();
    return {
      path,
      status: "saved" as const,
      refusal: null,
      message: null,
      replayed: false,
      written: true,
      size_bytes: diskBytes.byteLength,
    };
  });

  mocks.port.appendComment.mockImplementation(async (threadId: string, body: string) => {
    const mark = marks.find((m) => m.thread.id === threadId);
    if (mark) {
      const created = {
        id: `ent-${threadId}-${mark.entries.length + 1}`,
        ref: `entry:${threadId}:${mark.entries.length + 1}`,
        thread_id: threadId,
        number: mark.entries.length + 1,
        kind: "note" as const,
        author: { type: "user" as const, id: "owner", label: "Owner" },
        source: "local_user" as const,
        relay: null,
        body,
        created_at: Date.now(),
        recipients: [],
      };
      mark.entries.push(created);
      return created;
    }
    return undefined;
  });

  const addedRecipients = new Map<string, CommentRecipientView[]>();
  mocks.port.listRecipients.mockImplementation(async (threadId: string) => addedRecipients.get(threadId) ?? []);
  mocks.port.addRecipient.mockImplementation(async (threadId: string, recipient: CommentDeliveryTarget["recipient"]) => {
    const row: CommentRecipientView = {
      ...recipient,
      id: `tr-${recipient.targetId}`,
      label: recipient.targetId,
      removed: false,
    };
    addedRecipients.set(threadId, [...(addedRecipients.get(threadId) ?? []), row]);
    return row;
  });
  mocks.port.admitForDelivery.mockImplementation(
    async (
      entryId: string,
      recipients: readonly { threadRecipientId: string; label: string }[],
      options?: { fileOwner?: { providerId: string; gatewayUrl: string; agentId: string; node: string | null }; directRecipient?: { endpoint: { providerId: string; gatewayUrl: string; agentId: string; node: string | null }; label: string }; expectedLinks?: readonly { recipient: CommentRecipientView }[] },
    ) => {
      const directEp = options?.directRecipient?.endpoint ?? options?.fileOwner;
      const recipient = directEp
        ? fileOwnerRecipient(directEp)
        : options?.expectedLinks?.[0]?.recipient ?? mocks.targets[0]!.recipient;
      const label = options?.directRecipient?.label ?? recipients[0]?.label ?? recipient.targetId;
      return {
        entryId,
        entryAlias: "TH-1#1",
        replayed: false,
        recipients: [{ snapshotId: `snap-${entryId}`, recipient, label, deliveryState: null, message: "" }],
      };
    },
  );
  mocks.port.prepareDeliveryBatch.mockImplementation(
    async (args: { path: string; recipient: CommentRecipientView; recipientLabel: string; members: readonly { threadId: string; entryId: string; entryRecipientId: string }[]; reviewSnapshot?: { sha256: string | null } }) => {
      callOrder.push("sendReviewSnapshot");
      const sha = args.reviewSnapshot?.sha256;
      const trailer = sha
        ? `\n\nAttachments:\n- Review snapshot: /lens/review-snapshots/${sha}.png\n  thumbnail: /lens/review-snapshots/${sha}.png`
        : ""; // T-1128: a local owner's text-only batch has no image line.
      return {
        replayed: false,
        batch: {
          id: `batch-${args.members[0]?.entryId ?? "1"}`,
          path: args.path,
          recipient: args.recipient,
          recipientLabel: args.recipientLabel,
          messageBody: `PDF review comments on ${args.path}:${trailer}`,
          idempotencyKey: `lens-comment-review-batch:${args.members[0]?.entryRecipientId ?? "1"}`,
          state: "pending",
          providerId: null,
          messageId: null,
          detail: "",
          members: args.members.map((m, idx) => ({ ordinal: idx + 1, ...m })),
          createdAt: 1,
          updatedAt: 1,
        },
      };
    },
  );
  mocks.port.recordBatchReceipt.mockImplementation(async (batchId: string) => ({
    id: batchId,
    state: "accepted_by_bus",
  }));

  const saveBinaryFileCopy = vi.fn(async ({ bytes }: { bytes: Uint8Array }) => ({
    path: "/repo/brief copy.pdf",
    status: "saved" as const,
    refusal: null,
    message: null,
    replayed: false,
    written: true,
    size_bytes: bytes.byteLength,
  }));

  const readBinaryFile = vi.fn(async (targetPath: string) =>
    targetPath === path ? diskBytes.slice() : diskBytes.slice(),
  );
  const baseTestRuntime = createTestRuntime();
  const runtime = createTestRuntime({
    workspace: {
      ...baseTestRuntime.workspace,
      readBinaryFile,
      beginBinaryFileEdit,
      saveBinaryFileEdit,
      saveBinaryFileCopy,
    },
    comments: {
      ...baseTestRuntime.comments,
      review: reviewApi,
    },
  });

  const viewerWithOwner = (standaloneAgent?: StandaloneFileAgent | null) => (
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          file={{
            path,
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: diskBytes.byteLength,
            truncated: false,
            binary: true,
          }}
          projectRoot="/repo"
          projectId={options.activeProjectId === undefined ? "proj-1" : options.activeProjectId}
          standaloneAgent={standaloneAgent}
          openPaths={[path]}
          activePath={path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={vi.fn()}
          canEditFile={true}
          fileVisit={1}
          fileEditOwner="pane-unified-1"
          renderReview={() => <div data-testid="legacy-review-host" />}
        />
      </LensRuntimeProvider>
  );

  const renderViewer = (standaloneAgent?: StandaloneFileAgent | null) => {
    const mounted = render(viewerWithOwner(standaloneAgent));
    return { ...mounted, rerenderOwner: (state: StandaloneFileAgent | null) => mounted.rerender(viewerWithOwner(state)) };
  };

  return {
    path,
    runtime,
    reviewApi,
    beginBinaryFileEdit,
    saveBinaryFileEdit,
    saveBinaryFileCopy,
    callOrder,
    setFailSave: (next: boolean) => {
      failSave = next;
    },
    setFailRecordSave: (next: boolean) => {
      failRecordSave = next;
    },
    getDiskBytes: () => diskBytes,
    renderViewer,
  };
}

describe("Unified PDF Editor mounted suite", () => {
  beforeEach(() => {
    mocks.defaultSend.mockReset().mockResolvedValue({ status: "accepted", providerId: "nexus", messageId: "m1" });
    mocks.projectDeliveryFor.mockReset();
    mocks.port.listRecipients.mockReset().mockResolvedValue([]);
    mocks.port.appendComment.mockReset();
    mocks.port.closeThread.mockReset();
    mocks.port.reopenThread.mockReset();
    mocks.port.addRecipient.mockReset();
    mocks.port.admitForDelivery.mockReset();
    mocks.port.prepareDeliveryBatch.mockReset();
    mocks.port.recordBatchReceipt.mockReset();
    mocks.port.subscribe.mockImplementation(() => () => {});
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe("marked PDF snapshot delivery", () => {
    const sha256 = "a".repeat(64);
    const image = `/lens/review-snapshots/${sha256}.png`;
    const target = (label: string): CommentDeliveryTarget => {
      const direct = { providerId: "lens.nexus", gatewayUrl: "http://127.0.0.1:4123", agentId: label.toLowerCase(), node: null };
      return { linkId: label, label, state: "online", recipient: fileOwnerRecipient(direct), direct };
    };
    const original = target("Owner A");
    const replacement = target("Owner B");
    const batchFor = (path: string): CommentDeliveryBatchView => ({
      id: "saved-batch", path, recipient: original.recipient, recipientLabel: original.label,
      messageBody: `Frozen note body\n\nAttachments:\n- Review snapshot: ${image}\n  thumbnail: ${image}`,
      idempotencyKey: "lens-comment-review-batch:original", state: "pending", providerId: null,
      messageId: null, detail: "", members: [{ ordinal: 1, threadId: "th-1", entryId: "ent-th-1-1", entryRecipientId: "snapshot-a" }],
      createdAt: 1, updatedAt: 1,
    });
    const routeFor = (...targets: CommentDeliveryTarget[]): CommentDelivery => ({
      targets, projectManagerLinkId: null, assigneeLinkId: null, unavailableReason: null,
      send: vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "message-a" })),
    });
    const ownerState = (path: string, delivery: CommentDelivery, target: CommentDeliveryTarget | null): StandaloneFileAgent => ({
      path, delivery, target, saving: false, selectOwner: vi.fn(),
    });
    const awaitingCapture = () => {
      let finish!: () => void;
      const promise = new Promise<{ sha256: string }>((resolve) => { finish = () => resolve({ sha256 }); });
      const capture = vi.fn(() => promise);
      vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });
      return { capture, finish };
    };

    beforeEach(() => {
      mocks.port.admitForDelivery.mockReset();
      mocks.port.prepareDeliveryBatch.mockReset();
      mocks.port.recordBatchReceipt.mockReset();
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as CanvasRenderingContext2D);
    });

    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

    async function bindGeometry(container: HTMLElement) {
      const stage = container.querySelector<HTMLElement>(".pdf-stage")!;
      const root = container.querySelector<HTMLElement>(".pdf-editor-root")!;
      await waitFor(() => expect(stage.querySelectorAll("[data-pdf-capture-ready=true]").length).toBeGreaterThan(0));
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(800);
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(700);
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 50, 540, 500));
      stage.querySelectorAll<HTMLElement>("[data-pdf-page-id]").forEach((page, index) => {
        vi.spyOn(page, "getBoundingClientRect").mockImplementation(() => new DOMRect(
          30 - stage.scrollLeft, 60 + index * 510 - stage.scrollTop, Math.min(500, parseFloat(page.style.width)), 460,
        ));
        for (const pin of page.querySelectorAll<HTMLElement>("[data-pdf-mark-pin]")) {
          vi.spyOn(pin, "getBoundingClientRect").mockImplementation(() => {
            const { x, y } = page.getBoundingClientRect();
            return new DOMRect(x + 36, y + 48, 18, 18);
          });
        }
      });
      return { root, stage };
    }

    it("Send marked pages sends the comments without a screenshot unless the camera toggle is on", async () => {
      const h = await createUnifiedHarness({ projectId: null });
      await h.reviewApi.note({ page: 1, rect: [0.2, 0.2, 0.3, 0.08], body: "Mark the text" });
      const delivery = routeFor(original);
      const { container } = h.renderViewer(ownerState(h.path, delivery, original));
      await screen.findByRole("button", { name: "Comment thread 1" });
      await bindGeometry(container);
      const plain = { ...batchFor(h.path), messageBody: "Frozen note body\nHistory (TH-1): lens-thread history TH-1" };
      mocks.port.admitForDelivery.mockResolvedValue({ recipients: [{ snapshotId: "snapshot-a", recipient: original.recipient }] });
      mocks.port.prepareDeliveryBatch.mockResolvedValue({ batch: plain, replayed: false });
      mocks.port.recordBatchReceipt.mockResolvedValue(plain);
      const { capture } = awaitingCapture();
      expect(screen.getByRole("button", { name: "Include screenshot" }).getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(screen.getByRole("button", { name: "Send marked pages" }));
      expect(await screen.findByText("Sent the comments.")).toBeTruthy();
      expect(capture).not.toHaveBeenCalled();
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        recipient: original.recipient, reviewSnapshot: { sha256: null },
      }));
      expect(delivery.send).toHaveBeenCalledExactlyOnceWith(original, { text: plain.messageBody, key: plain.idempotencyKey });
    });

    it.each(["scroll and return", "zoom", "open History"])("discards a native screenshot if the user changes %s while capture is pending", async (change) => {
      const h = await createUnifiedHarness({ projectId: null, initialPages: 2 });
      await h.reviewApi.note({ page: 1, rect: [0.2, 0.2, 0.3, 0.08], body: "First marked page" });
      await h.reviewApi.note({ page: 2, rect: [0.2, 0.2, 0.3, 0.08], body: "Another marked page" });
      const delivery = routeFor(original);
      const { container } = h.renderViewer(ownerState(h.path, delivery, original));
      await screen.findByRole("button", { name: "Comment thread 2" });
      const { root, stage } = await bindGeometry(container);
      const { capture, finish } = awaitingCapture();
      fireEvent.click(screen.getByRole("button", { name: "Include screenshot" }));
      fireEvent.click(screen.getByRole("button", { name: "Send marked pages" }));
      await waitFor(() => expect(capture).toHaveBeenCalledExactlyOnceWith({ x: 30, y: 60, width: 500, height: 460 }));
      expect(root.hasAttribute("data-review-snapshot-capturing")).toBe(true);

      if (change === "scroll and return") {
        stage.scrollTop = 510;
        fireEvent.scroll(stage);
        stage.scrollTop = 0;
        fireEvent.scroll(stage);
      } else if (change === "zoom") {
        fireEvent.click(within(screen.getByRole("group", { name: "PDF zoom" })).getByRole("button", { name: "125%" }));
        await waitFor(() => expect(stage.querySelector<HTMLElement>("[data-pdf-page-id]")?.style.width).toBe("840px"));
      } else {
        fireEvent.click(screen.getByRole("button", { name: /^History/ }));
        expect(screen.getByRole("complementary", { name: "History and unified undo" })).toBeTruthy();
      }
      await act(async () => finish());

      expect(await screen.findByText("The marked PDF viewport changed during capture. Try again.")).toBeTruthy();
      expect(root.hasAttribute("data-review-snapshot-capturing")).toBe(false);
      expect(h.reviewApi.sendEntry).not.toHaveBeenCalled();
      expect(mocks.port.admitForDelivery).not.toHaveBeenCalled();
      expect(mocks.port.prepareDeliveryBatch).not.toHaveBeenCalled();
      expect(delivery.send).not.toHaveBeenCalled();
    });

    it("masks live deletion controls and an open History drawer but preserves actual markup and pins during native capture", async () => {
      const h = await createUnifiedHarness({ projectId: null });
      await h.reviewApi.note({ page: 1, rect: [0.2, 0.2, 0.3, 0.08], body: "Mark the text" });
      const delivery = routeFor(original);
      const { container } = h.renderViewer(ownerState(h.path, delivery, original));
      await screen.findByRole("button", { name: "Comment thread 1" });
      const { root, stage } = await bindGeometry(container);
      const overlay = stage.querySelector<HTMLElement>(".pdf-overlay-layer")!;
      for (const tool of ["Highlight", "Draw"]) {
        fireEvent.click(screen.getByRole("button", { name: tool }));
        fireEvent.pointerDown(overlay, { button: 0, clientX: 90, clientY: 110 });
        fireEvent.pointerMove(overlay, { button: 0, clientX: 300, clientY: 160 });
        fireEvent.pointerUp(overlay, { button: 0, clientX: 300, clientY: 160 });
        await waitFor(() => expect(stage.querySelector(tool === "Highlight" ? ".pdf-atlas-highlight" : ".pdf-draw-path:not(.is-live)")).toBeTruthy());
      }
      fireEvent.click(screen.getByRole("button", { name: /^History/ }));
      const cover = root.querySelector(".pdf-history-backdrop")!;
      const drawer = screen.getByRole("complementary", { name: "History and unified undo" });
      const remove = screen.getByRole("button", { name: "Remove highlight" });
      const content = Array.from(stage.querySelectorAll(".pdf-atlas-highlight,.pdf-draw-path:not(.is-live),.pdf-mark-pin"));
      expect(content).toHaveLength(3);
      // jsdom doesn't lay out container queries. Apply the production capture
      // rule itself to the actual mounted controls while native capture waits.
      const captureRule = pdfStyles.match(/\.pdf-editor-root\[data-review-snapshot-capturing\] :is\([\s\S]*?\)\s*\{[^}]+\}/)?.[0];
      expect(captureRule).toBeTruthy();
      const style = document.createElement("style");
      style.textContent = captureRule!;
      root.append(style);
      const chrome = [cover, drawer, remove];
      expect(chrome.map((element) => getComputedStyle(element).visibility)).toEqual(["visible", "visible", "visible"]);
      const batch = batchFor(h.path);
      mocks.port.admitForDelivery.mockResolvedValue({ recipients: [{ snapshotId: "snapshot-a", recipient: original.recipient }] });
      mocks.port.prepareDeliveryBatch.mockResolvedValue({ batch, replayed: false });
      mocks.port.recordBatchReceipt.mockResolvedValue(batch);
      const { capture, finish } = awaitingCapture();
      fireEvent.click(screen.getByRole("button", { name: "Include screenshot" }));
      fireEvent.click(screen.getByRole("button", { name: "Send marked pages" }));
      await waitFor(() => expect(capture).toHaveBeenCalledOnce());
      expect(chrome.map((element) => getComputedStyle(element).visibility)).toEqual(["hidden", "hidden", "hidden"]);
      expect(content.map((element) => getComputedStyle(element).visibility)).toEqual(["visible", "visible", "visible"]);
      await act(async () => finish());
      expect(await screen.findByText("Sent the marked PDF screenshot.")).toBeTruthy();
      expect(getComputedStyle(drawer).visibility).toBe("visible");
      expect(delivery.send).toHaveBeenCalledExactlyOnceWith(original, { text: batch.messageBody, key: batch.idempotencyKey });
    });

    it("regression the screenshot shows each sent comment's box on its rect and its numbered pin", async () => {
      const h = await createUnifiedHarness({ projectId: null });
      const rects: [number, number, number, number][] = [[0.2, 0.2, 0.3, 0.08], [0.5, 0.6, 0.2, 0.1]];
      for (const [index, rect] of rects.entries()) await h.reviewApi.note({ page: 1, rect, body: `Comment ${index + 1}` });
      const delivery = routeFor(original);
      const { container } = h.renderViewer(ownerState(h.path, delivery, original));
      await screen.findByRole("button", { name: "Comment thread 2" });
      const { root, stage } = await bindGeometry(container);
      const captureRule = pdfStyles.match(/\.pdf-editor-root\[data-review-snapshot-capturing\] :is\([\s\S]*?\)\s*\{[^}]+\}/)?.[0];
      expect(captureRule).toBeTruthy();
      const style = document.createElement("style");
      style.textContent = captureRule!;
      root.append(style);
      const batch = batchFor(h.path);
      mocks.port.admitForDelivery.mockResolvedValue({ recipients: [{ snapshotId: "snapshot-a", recipient: original.recipient }] });
      mocks.port.prepareDeliveryBatch.mockResolvedValue({ batch, replayed: false });
      mocks.port.recordBatchReceipt.mockResolvedValue(batch);
      const { capture, finish } = awaitingCapture();
      fireEvent.click(screen.getByRole("button", { name: "Include screenshot" }));
      fireEvent.click(screen.getByRole("button", { name: "Send marked pages" }));
      await waitFor(() => expect(capture).toHaveBeenCalledOnce());
      const bounds = (capture.mock.calls[0] as unknown as [{ x: number; y: number; width: number; height: number }])[0];
      const seen = Array.from(stage.querySelectorAll<HTMLElement>("[data-pdf-mark-pin]")).map((pin) => {
        const box = pin.parentElement!.querySelector<HTMLElement>(".pdf-mark-rect")!;
        const r = pin.getBoundingClientRect();
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        return {
          number: pin.textContent,
          box: [box.style.left, box.style.top, box.style.width, box.style.height],
          visible: [getComputedStyle(pin).visibility, getComputedStyle(box).visibility],
          inside: cx >= bounds.x && cx < bounds.x + bounds.width && cy >= bounds.y && cy < bounds.y + bounds.height,
        };
      });
      expect(seen).toEqual(rects.map((rect, index) => ({
        number: String(index + 1),
        box: rect.map((n) => `${n * 100}%`),
        visible: ["visible", "visible"],
        inside: true,
      })));
      await act(async () => finish());
      expect(await screen.findByText("Sent the marked PDF screenshot.")).toBeTruthy();
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        reviewSnapshot: { sha256 },
        members: [expect.objectContaining({ threadId: expect.any(String) }), expect.objectContaining({ threadId: expect.any(String) })],
      }));
    });

    it.each([replacement, null])("retries frozen Owner A without recapture after the current owner becomes $label", async (current) => {
      const h = await createUnifiedHarness({ projectId: null });
      const saved = await h.reviewApi.note({ page: 1, rect: [0.2, 0.2, 0.3, 0.08], body: "Frozen note body" });
      const { kind, source, targetId } = original.recipient;
      saved.marks[0].entries[0].recipients = [{
        id: "snapshot-a", link_id: original.linkId, thread_recipient_id: null,
        recipient: { project_id: "", kind, source, target_id: targetId },
        agent_id: null, session_id: null, admitted_at: 1, delivery: null,
      }];
      await h.reviewApi.note({ page: 1, rect: [0.2, 0.6, 0.3, 0.08], body: "Fresh unsent comment" });
      const batch = batchFor(h.path);
      mocks.port.prepareDeliveryBatch.mockResolvedValue({ batch, replayed: true });
      mocks.port.recordBatchReceipt.mockResolvedValue(batch);
      const { capture } = awaitingCapture();
      const resolveFileOwnerRetry = vi.fn(() => original);
      const home = { ...routeFor(original), resolveFileOwnerRetry };
      const reassigned = { ...routeFor(...(current ? [current] : [])), resolveFileOwnerRetry };
      const { rerenderOwner } = h.renderViewer(ownerState(h.path, home, original));
      await screen.findByRole("button", { name: "Retry saved send to Owner A" });
      rerenderOwner(ownerState(h.path, reassigned, current));
      expect(Boolean(screen.queryByRole("button", { name: "Send marked pages" }))).toBe(Boolean(current));
      fireEvent.click(screen.getByRole("button", { name: "Retry saved send to Owner A" }));

      expect(await screen.findByText("Saved marked PDF send confirmed. New comments were not sent.")).toBeTruthy();
      expect(resolveFileOwnerRetry).toHaveBeenCalledWith(original.recipient);
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        recipient: original.recipient, replayOnly: true, reviewSnapshot: { sha256: null },
        members: [{ threadId: "th-1", entryId: "ent-th-1-1", entryRecipientId: "snapshot-a" }],
      }));
      expect(reassigned.send).toHaveBeenCalledExactlyOnceWith(original, { text: batch.messageBody, key: batch.idempotencyKey });
      expect(home.send).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
      expect(h.reviewApi.sendEntry).not.toHaveBeenCalled();
      expect(mocks.port.admitForDelivery).not.toHaveBeenCalled();
    });

    it("TH-394: single @mention comment on standalone PDF (no owner setup) sends without a screenshot; plain note stays local", async () => {
      const h = await createUnifiedHarness({ projectId: null });
      const coordinator = target("triage");
      const coordinatorSend = vi.fn<CommentDelivery["send"]>(async () => ({
        status: "accepted",
        providerId: "lens.nexus",
        messageId: "m-t1035",
      }));
      const delivery: CommentDelivery = { ...routeFor(coordinator), send: coordinatorSend };
      const { capture } = awaitingCapture();

      // Standalone PDF with NO owner assigned (target: null)!
      const { container } = h.renderViewer(ownerState(h.path, delivery, null));
      await bindGeometry(container);

      // Click on page 1 in Comment tool (or create a draft mark by pointer drag on page 1)
      fireEvent.click(screen.getByRole("button", { name: "Comment" }));
      const overlay = container.querySelector<HTMLElement>(".pdf-overlay-layer")!;
      vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue({
        x: 0, y: 0, left: 0, top: 0, width: 680, height: 880, right: 680, bottom: 880, toJSON: () => ({}),
      });
      fireEvent.pointerDown(overlay, { button: 0, clientX: 80, clientY: 120 });
      fireEvent.pointerMove(overlay, { button: 0, clientX: 260, clientY: 200 });
      fireEvent.pointerUp(overlay, { button: 0, clientX: 260, clientY: 200 });

      const draftCard = await screen.findByRole("dialog", { name: "New note 1" });
      expect(within(draftCard).queryByRole("checkbox", { name: /Send to/i })).toBeNull();
      expect(within(draftCard).getByText("To send to an agent, type @")).toBeTruthy();

      const textarea = within(draftCard).getByRole("textbox", { name: "What should change, and how?" });
      expect(textarea.getAttribute("title")).toBe("To send to an agent, type @");

      // 1) Plain note without @mention saves locally without capturing or sending!
      fireEvent.change(textarea, { target: { value: "Just a personal note" } });
      fireEvent.click(within(draftCard).getByRole("button", { name: "Save note" }));
      await screen.findByRole("button", { name: "Comment thread 1" });
      expect(capture).not.toHaveBeenCalled();
      expect(mocks.port.prepareDeliveryBatch).not.toHaveBeenCalled();
      expect(coordinatorSend).not.toHaveBeenCalled();

      // 2) Replying with @triage on Comment thread 1 sends the comment using directRecipient
      //    (no stored file owner needed). T-1128: no screenshot by default.
      const threadCard = await screen.findByRole("dialog", { name: "Comment thread 1" });
      expect(within(threadCard).queryByRole("checkbox", { name: /Send to/i })).toBeNull();
      expect(within(threadCard).getByText("To send to an agent, type @")).toBeTruthy();

      // Give the newly rendered pin a visible bounding rect inside page 1.
      const pinEl = container.querySelector<HTMLElement>('[data-pdf-mark-pin="th-1"]')!;
      vi.spyOn(pinEl, "getBoundingClientRect").mockReturnValue({
        x: 120, y: 180, left: 120, top: 180, width: 24, height: 24, right: 144, bottom: 204, toJSON: () => ({}),
      });

      const replyInput = within(threadCard).getByRole("textbox", { name: "Reply to comment thread" });
      fireEvent.change(replyInput, { target: { value: "@triage make this blue" } });
      expect(within(threadCard).getByText(/Will send to @triage/i).textContent).toBe("Will send to @triage");
      fireEvent.click(within(threadCard).getByRole("button", { name: "Send reply to agent" }));

      expect(await screen.findByText("Sent the comments.")).toBeTruthy();
      expect(capture).not.toHaveBeenCalled();
      expect(mocks.port.admitForDelivery).toHaveBeenCalledWith(
        "ent-th-1-2",
        [],
        { directRecipient: { endpoint: coordinator.direct, label: "triage" }, forBatch: true },
      );
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledWith(expect.objectContaining({
        path: h.path,
        recipient: coordinator.recipient,
        recipientLabel: "triage",
        reviewSnapshot: { sha256: null },
      }));
      expect(coordinatorSend).toHaveBeenCalledTimes(1);
      expect(coordinatorSend.mock.calls[0]![0]).toEqual(coordinator);
      expect(coordinatorSend.mock.calls[0]![1].text).not.toContain("Review snapshot");
    });

    it("regression PDF @mention binds exact appended entry under a concurrent local note and retries after prepare failure without duplicating", async () => {
      const h = await createUnifiedHarness({ projectId: null });
      const coordinator = target("triage");
      const coordinatorSend = vi.fn<CommentDelivery["send"]>(async () => ({
        status: "accepted",
        providerId: "lens.nexus",
        messageId: "m-t1035-r2",
      }));
      const resolveFileOwnerRetry = vi.fn(() => coordinator);
      const delivery: CommentDelivery = { ...routeFor(coordinator), send: coordinatorSend, resolveFileOwnerRetry };

      // Pre-seed thread 1 with a plain initial note.
      const seeded = await h.reviewApi.note({
        page: 1,
        rect: [0.15, 0.2, 0.3, 0.08],
        body: "Initial local PDF note",
      });
      const mark = seeded.marks[0]!;
      const concurrentNote = {
        ...mark.entries[0]!,
        id: "ent-th-1-concurrent",
        number: 3,
        body: "Concurrent private local note",
        recipients: [],
      };
      // When the user submits their @triage reply, simulate a concurrent local note landing on the same thread!
      const origAppend = mocks.port.appendComment.getMockImplementation()!;
      mocks.port.appendComment.mockImplementation(async (threadId: string, body: string) => {
        const created = await origAppend(threadId, body);
        const latest = await h.reviewApi.open();
        const targetMark = latest.marks.find((m) => m.thread.id === threadId);
        targetMark?.entries.push(concurrentNote);
        return created;
      });
      // Freeze the admitted recipient onto the admitted entry so Retry renders after prepareDeliveryBatch fails.
      const origAdmit = mocks.port.admitForDelivery.getMockImplementation()!;
      mocks.port.admitForDelivery.mockImplementation(async (entryId: string, recipients: readonly { threadRecipientId: string; label: string }[], options?: Parameters<typeof origAdmit>[2]) => {
        const res = await origAdmit(entryId, recipients, options);
        const latest = await h.reviewApi.open();
        for (const m of latest.marks) {
          for (const e of m.entries) {
            if (e.id === entryId) {
              e.recipients = [{
                id: res.recipients[0]!.snapshotId,
                thread_recipient_id: null,
                link_id: null,
                recipient: {
                  project_id: coordinator.recipient.projectId,
                  kind: coordinator.recipient.kind,
                  source: coordinator.recipient.source,
                  target_id: coordinator.recipient.targetId,
                },
                agent_id: null,
                session_id: null,
                admitted_at: Date.now(),
                delivery: null,
              }];
            }
          }
        }
        return res;
      });
      // Fail first prepareDeliveryBatch after admission, then allow Retry to probe resumable:true and prepare!
      const origPrepare = mocks.port.prepareDeliveryBatch.getMockImplementation()!;
      mocks.port.prepareDeliveryBatch
        .mockRejectedValueOnce(new Error("Transient PDF batch prepare failure"))
        .mockResolvedValueOnce({ batch: null, replayed: false, resumable: true })
        .mockImplementationOnce(origPrepare);

      const capture = vi.fn(async () => ({ sha256 }));
      vi.stubGlobal("lensElectron", { captureReviewSnapshot: capture });

      const { container } = h.renderViewer(ownerState(h.path, delivery, null));
      await bindGeometry(container);

      const pinBtn = await screen.findByRole("button", { name: "Comment thread 1" });
      const pinEl = container.querySelector<HTMLElement>('[data-pdf-mark-pin="th-1"]')!;
      vi.spyOn(pinEl, "getBoundingClientRect").mockReturnValue({
        x: 120, y: 180, left: 120, top: 180, width: 24, height: 24, right: 144, bottom: 204, toJSON: () => ({}),
      });
      fireEvent.click(pinBtn);
      const threadCard = await screen.findByRole("dialog", { name: "Comment thread 1" });
      const replyInput = within(threadCard).getByRole("textbox", { name: "Reply to comment thread" });
      fireEvent.change(replyInput, { target: { value: "@triage fix this header" } });
      fireEvent.click(within(threadCard).getByRole("button", { name: "Send reply to agent" }));

      // 1) Exact entry ent-th-1-2 was sent to sendEntry & admitForDelivery (NEVER ent-th-1-concurrent)!
      await waitFor(() => expect(within(threadCard).getByText("Transient PDF batch prepare failure")).toBeTruthy());
      expect(h.reviewApi.sendEntry).toHaveBeenCalledWith(h.path, "th-1", 1, "ent-th-1-2");
      expect(mocks.port.admitForDelivery).toHaveBeenCalledWith(
        "ent-th-1-2",
        [],
        { directRecipient: { endpoint: coordinator.direct, label: "triage" }, forBatch: true },
      );
      expect(coordinatorSend).not.toHaveBeenCalled();

      // 2) Retry button resumes exact ent-th-1-2 + triage without duplicating appendComment or re-admitting!
      const retryBtn = await screen.findByRole("button", { name: /Retry saved send to trisha/i });
      fireEvent.click(retryBtn);
      expect(await screen.findByText("Sent the comments.")).toBeTruthy();
      expect(capture).not.toHaveBeenCalled();
      expect(mocks.port.appendComment).toHaveBeenCalledTimes(1);
      expect(mocks.port.admitForDelivery).toHaveBeenCalledTimes(1);
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenLastCalledWith(expect.objectContaining({
        path: h.path,
        recipient: coordinator.recipient,
        reviewSnapshot: { sha256: null },
        members: [{ entryRecipientId: "snap-ent-th-1-2", threadId: "th-1", entryId: "ent-th-1-2" }],
      }));
      expect(coordinatorSend).toHaveBeenCalledTimes(1);
      expect(coordinatorSend.mock.calls[0]![0]).toEqual(coordinator);
    });
  });

  it("1. renders ONE unified surface on open with zero Review file toggle, zero Read/Edit wall, manual tools, History, and ambient AI bar", async () => {
    const h = await createUnifiedHarness();
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("v1")).toBeTruthy();
    });

    // Zero mode switchers or legacy Review file toggle
    expect(screen.queryByRole("button", { name: "Review file" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Read mode" })).toBeNull();
    expect(screen.queryByTestId("legacy-review-host")).toBeNull();

    // Did NOT eagerly lock the file on disk just from opening it
    expect(h.beginBinaryFileEdit).not.toHaveBeenCalled();

    // Direct tools + History + Ambient AI bar all present immediately
    expect(screen.getByRole("button", { name: "Select" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Highlight" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Whiteout" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Text" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Note" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Comment" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Draw" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /History/i })).toBeTruthy();
    expect(screen.getByLabelText("Ask AI about this PDF")).toBeTruthy();
  });

  it("2. Select-to-Ask opens inline popover with quote and enforces Send saves first (fail-closed on save failure)", async () => {
    const h = await createUnifiedHarness({ failNextSave: true });
    const { container } = h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
    });

    // Make a manual edit so the PDF is dirty
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(screen.getByText("Pages · 2")).toBeTruthy();
    });

    // Drag a selection region on page 1 in Select mode
    const overlay = container.querySelector<HTMLElement>(".pdf-overlay-layer")!;
    fireEvent.pointerDown(overlay, { button: 0, clientX: 60, clientY: 100 });
    fireEvent.pointerMove(overlay, { button: 0, clientX: 320, clientY: 220 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 320, clientY: 220 });

    const popover = await screen.findByRole("dialog", { name: "Ask AI about selection" });
    expect(within(popover).getByText("Saves first")).toBeTruthy();
    expect(within(popover).getByText(/2\.4x under burst load/)).toBeTruthy();

    const promptInput = within(popover).getByLabelText(
      "Prompt for selected PDF region",
    ) as HTMLInputElement;
    fireEvent.change(promptInput, { target: { value: "Verify SLA number" } });
    fireEvent.submit(promptInput.closest("form")!);

    // Save fails -> fail closed: agent dispatch NEVER runs, prompt stays intact!
    await waitFor(() => {
      expect(within(popover).getByRole("alert").textContent).toContain("Disk is read-only");
    });
    expect(mocks.port.prepareDeliveryBatch).not.toHaveBeenCalled();
    expect(promptInput.value).toBe("Verify SLA number");

    // Allow save to succeed and retry Send -> saves BEFORE calling sendReviewSnapshot
    h.setFailSave(false);
    fireEvent.submit(promptInput.closest("form")!);

    await waitFor(() => {
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledTimes(1);
    });
    expect(h.callOrder).toEqual([
      "saveBinaryFileEdit", // failed first attempt
      "saveBinaryFileEdit", // succeeded second attempt
      "recordSave:auto_before_send",
      "review.note",
      "review.sendEntry",
      "sendReviewSnapshot",
    ]);
    // Popover closes after successful send
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ask AI about selection" })).toBeNull());
  });

  it("keeps the project PDF's linked recipient picker when the shared Editor has no standalone owner", async () => {
    const h = await createUnifiedHarness();
    h.renderViewer(null);
    await waitFor(() => expect(screen.getByText("Pages · 1")).toBeTruthy());

    const chooser = screen.getByRole<HTMLSelectElement>("combobox", { name: "Choose agent" });
    expect(chooser.value).toBe("link-triage");
    fireEvent.change(chooser, { target: { value: "link-pulse" } });
    const editor = screen.getByRole("textbox", { name: "Ask AI about this PDF" });
    fireEvent.change(editor, { target: { value: "Review the project brief" } });
    fireEvent.submit(editor.closest("form")!);
    await waitFor(() => expect(mocks.defaultSend).toHaveBeenCalledTimes(1));
    expect(mocks.defaultSend.mock.calls[0]![0]).toEqual(mocks.targets[1]);
    expect(h.reviewApi.note).toHaveBeenCalledWith(expect.objectContaining({ project_id: "proj-1" }));
  });

  it("sends a standalone PDF edit to its shared exact owner without adopting the active project", async () => {
    const h = await createUnifiedHarness({ projectId: null });
    const target: CommentDeliveryTarget = {
      linkId: "standalone-agent",
      label: "box@agent-box",
      recipient: { projectId: "", kind: "fixture-direct", source: "nexus", targetId: "fixture-peer" },
      state: "online",
    };
    const standaloneSend = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "nexus", messageId: "m-stand" }));
    h.renderViewer({
      path: h.path,
      delivery: {
        targets: [mocks.targets[0], target],
        projectManagerLinkId: null,
        assigneeLinkId: null,
        unavailableReason: null,
        send: standaloneSend,
      },
      target,
      saving: false,
      selectOwner: vi.fn(),
    });
    await waitFor(() => expect(screen.getByText("Pages · 1")).toBeTruthy());

    const chooser = screen.getByRole<HTMLSelectElement>("combobox", { name: "Choose agent" });
    expect(chooser.value).toBe(target.linkId);
    const editor = screen.getByRole("textbox", { name: "Ask AI about this PDF" });
    fireEvent.change(editor, { target: { value: "Move the first paragraph" } });
    fireEvent.submit(editor.closest("form")!);
    await waitFor(() => expect(standaloneSend).toHaveBeenCalledTimes(1));
    expect(standaloneSend.mock.calls[0]![0]).toEqual(target);
    expect(h.reviewApi.note.mock.calls[0][0]).not.toHaveProperty("project_id");
  });

  it("keeps a historical project pin's exact audience while new standalone notes use the file owner", async () => {
    const h = await createUnifiedHarness({ projectId: null, activeProjectId: "different-project" });
    const ownerDirect = { providerId: "lens.nexus", gatewayUrl: "https://nexus.test", agentId: "peer-owner", node: "peer" };
    const owner: CommentDeliveryTarget = {
      linkId: "standalone-owner",
      label: "Box@peer",
      recipient: fileOwnerRecipient(ownerDirect),
      direct: ownerDirect,
      state: "online",
    };
    const legacy: CommentDeliveryTarget = {
      linkId: "exact-legacy-link",
      label: "Original agent",
      recipient: { projectId: "old-project", kind: "nexus_agent", source: "https://nexus.test", targetId: "original" },
      state: "online",
    };
    const projectManager: CommentDeliveryTarget = {
      ...legacy, linkId: "legacy-pm", label: "Unrelated manager",
      recipient: { ...legacy.recipient, targetId: "different-agent" },
    };
    const archived = await h.reviewApi.note({
      page: 1, rect: [0.2, 0.2, 0.3, 0.08], body: "Original project note", project_id: "old-project",
    });
    const history = archived.marks[0].entries[0];
    history.recipients = [{
      id: "historical-snapshot",
      thread_recipient_id: "exact-membership",
      link_id: legacy.linkId,
      recipient: { project_id: "old-project", kind: legacy.recipient.kind,
        source: legacy.recipient.source, target_id: legacy.recipient.targetId },
      agent_id: null, session_id: null, admitted_at: 1, delivery: null,
    }];
    const row: CommentRecipientView = { ...legacy.recipient, id: "exact-membership", label: legacy.label, removed: false };
    mocks.port.listRecipients.mockResolvedValue([row]);
    const legacySend = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m-leg" }));
    const legacyDelivery: CommentDelivery = {
      targets: [projectManager, legacy],
      projectManagerLinkId: projectManager.linkId,
      assigneeLinkId: null,
      unavailableReason: null,
      send: legacySend,
    };
    mocks.projectDeliveryFor.mockImplementation((projectId) => projectId === "old-project" ? legacyDelivery : undefined);
    const ownerSend = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m-own" }));
    const ownerDelivery: CommentDelivery = {
      targets: [owner], projectManagerLinkId: null, assigneeLinkId: null,
      unavailableReason: null, send: ownerSend,
    };
    const selectOwner = vi.fn();
    h.renderViewer({ path: h.path, delivery: ownerDelivery, target: owner, saving: false, selectOwner });
    fireEvent.click(await screen.findByRole("button", { name: "Comment thread 1" }));
    const pin = await screen.findByRole("dialog", { name: "Comment thread 1" });
    // Historical project mark scopes @mentions to its stored project target (never unrelated managers or standalone owner).
    expect(within(pin).queryByRole("checkbox", { name: /Send to/i })).toBeNull();
    fireEvent.change(within(pin).getByLabelText("Reply to comment thread"), { target: { value: "@Original agent reply to the original agent" } });
    fireEvent.click(within(pin).getByRole("button", { name: "Send reply to agent" }));
    await waitFor(() => expect(legacySend).toHaveBeenCalledTimes(1));
    expect(mocks.port.appendComment).toHaveBeenCalledWith("th-1", "@Original agent reply to the original agent");
    expect(legacySend.mock.calls[0]![0]).toEqual(legacy);
    expect(mocks.projectDeliveryFor).not.toHaveBeenCalledWith("different-project");

    const editor = screen.getByRole("textbox", { name: "Ask AI about this PDF" });
    fireEvent.change(editor, { target: { value: "New document edit" } });
    fireEvent.submit(editor.closest("form")!);
    await waitFor(() => expect(ownerSend).toHaveBeenCalledTimes(1));
    expect(ownerSend.mock.calls[0]![0]).toEqual(owner);
    expect(h.reviewApi.note.mock.calls.at(-1)?.[0]).not.toHaveProperty("project_id");
    expect(await screen.findByRole("button", { name: "Comment thread 2" })).toBeTruthy();
    expect(selectOwner).not.toHaveBeenCalled();

    // Simulate membership removal since the pane's last read. The stale
    // @mention must not save a dirty file or append a new reply.
    mocks.port.listRecipients.mockResolvedValue([{ ...row, removed: true }]);
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => expect(screen.getByText("Pages · 2")).toBeTruthy());
    const oldPin = screen.getByRole("dialog", { name: "Comment thread 1" });
    fireEvent.change(within(oldPin).getByLabelText("Reply to comment thread"), { target: { value: "@Original agent Do not save this reply" } });
    fireEvent.click(within(oldPin).getByRole("button", { name: "Send reply to agent" }));
    await waitFor(() => expect(within(oldPin).getByText("This note’s linked recipient is unavailable.")).toBeTruthy());
    expect(mocks.port.appendComment).toHaveBeenCalledTimes(1);
    expect(h.saveBinaryFileEdit).not.toHaveBeenCalled();
    expect(legacySend).toHaveBeenCalledTimes(1);
    expect(ownerSend).toHaveBeenCalledTimes(1);
  });

  it("3. renders tracked suggestions, interleaves Accept/Reject with manual edits in the SAME Undo/Redo stack (Cmd+Z / Shift+Cmd+Z), and syncs SQLite", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({ id: "SUG-A", summary: "Tighten SLA" }),
        makeSuggestion({
          id: "SUG-B",
          author: "pulse",
          kind: "note",
          summary: "Clarify failover window",
          after_text: "Clarify 15s failover",
          rect: { x: 0.1, y: 0.4, width: 0.35, height: 0.05 },
        }),
      ],
    });
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("2 AI pending")).toBeTruthy();
      expect(screen.getByText("2.4x under burst load")).toBeTruthy();
      expect(screen.getByText("3.1x under peak load")).toBeTruthy();
    });

    // 1. Accept SUG-A -> adds overlay text + whiteout locally, hides pending card, does NOT touch SQLite before Save
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => {
      expect(screen.getByText("1 AI pending")).toBeTruthy();
      expect(screen.getByDisplayValue("3.1x under peak load")).toBeTruthy();
    });
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    // 2. Make a manual edit (insert blank page)
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(screen.getByText("Pages · 2")).toBeTruthy();
    });

    // 3. Reject SUG-B -> syncs rejection to SQLite
    fireEvent.click(screen.getByRole("button", { name: "Reject @pulse suggestion" }));
    await waitFor(() => {
      expect(h.reviewApi.suggestionSetStatus).toHaveBeenCalledWith({
        path: h.path,
        suggestionId: "SUG-B",
        status: "rejected",
      });
      expect(screen.queryByText(/AI pending/)).toBeNull();
    });

    const viewer = screen.getByRole("region", { name: "brief.pdf PDF viewer" });
    viewer.focus();

    // Undo #1 (Cmd+Z) -> reverts Reject SUG-B back to pending!
    fireEvent.keyDown(viewer, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(h.reviewApi.suggestionSetStatus).toHaveBeenLastCalledWith({
        path: h.path,
        suggestionId: "SUG-B",
        status: "pending",
      });
      expect(screen.getByText("1 AI pending")).toBeTruthy();
    });

    // Undo #2 (Cmd+Z) -> reverts manual blank page (2 -> 1)!
    fireEvent.keyDown(viewer, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
    });

    // Undo #3 (Cmd+Z) -> reverts Accept SUG-A locally back to pending!
    fireEvent.keyDown(viewer, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(screen.getByText("2 AI pending")).toBeTruthy();
      expect(screen.queryByDisplayValue("3.1x under peak load")).toBeNull();
    });

    // Redo #1 (Shift+Cmd+Z) -> re-applies Accept SUG-A locally!
    fireEvent.keyDown(viewer, { key: "z", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByText("1 AI pending")).toBeTruthy();
      expect(screen.getByDisplayValue("3.1x under peak load")).toBeTruthy();
    });
  });

  it("4. keeps pending AI suggestions pending and OUT of saved PDF bytes across manual saves", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-KEEP-PENDING",
          after_text: "T652-SHOULD-NOT-BAKE",
        }),
      ],
    });
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("1 AI pending")).toBeTruthy();
    });

    // Make a manual edit and save
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(screen.getByText("Pages · 2")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({ path: h.path, kind: "manual" }),
      );
    });

    // Saved bytes contain 2 pages (the manual edit) and DO NOT contain the unaccepted AI text
    const savedDoc = await PDFDocument.load(h.getDiskBytes());
    expect(savedDoc.getPageCount()).toBe(2);
    expect(new TextDecoder("latin1").decode(h.getDiskBytes())).not.toContain(
      "T652-SHOULD-NOT-BAKE",
    );

    // Pending suggestion stays pending on screen!
    expect(screen.getByText("1 AI pending")).toBeTruthy();
    expect(screen.getByText("T652-SHOULD-NOT-BAKE")).toBeTruthy();
  });

  it("5. merges quick manual saves, differentiates AI-accepted versions in Unified History Drawer, and restores earlier versions", async () => {
    const h = await createUnifiedHarness({
      suggestions: [makeSuggestion({ id: "SUG-HIST" })],
    });
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("1 AI pending")).toBeTruthy();
    });

    // Accept AI suggestion on v1 and save -> creates v2 with kind: "ai_accepted"
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => expect(screen.queryByText(/AI pending/)).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledTimes(1);
      expect(screen.getByText("v2")).toBeTruthy();
    });

    // Two quick manual saves -> merge into v3 with merged_count = 2
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => expect(screen.getByText("Pages · 2")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(2);
      expect(h.reviewApi.recordSave).toHaveBeenCalledTimes(2);
      expect(screen.getByText("v3")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => expect(screen.getByText("Pages · 3")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(3);
      expect(h.reviewApi.recordSave).toHaveBeenCalledTimes(3);
    });

    // Open History drawer -> verifies merged count + AI accepted badge + v1 Restore
    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    const drawer = screen.getByRole("complementary", { name: "History and unified undo" });
    expect(within(drawer).getByText("2 quick saves merged")).toBeTruthy();
    expect(within(drawer).getByText("AI accepted")).toBeTruthy();

    // Restore v1 (1 page) -> loads v1 bytes back into viewer and pushes onto unified undo stack
    fireEvent.click(within(drawer).getByRole("button", { name: "Restore v1" }));
    await waitFor(() => {
      expect(h.reviewApi.restoreVersion).toHaveBeenCalledWith(h.path, 1);
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(within(drawer).getByText("Restored v1")).toBeTruthy();
    });
  });

  it("6. supports beside-mark comment cards on the same PDF surface (Comment from popover, minimize/restore, @agent reply saving first)", async () => {
    const h = await createUnifiedHarness();
    const { container } = h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
    });

    // Select region -> click Comment -> opens draft PdfMarkFloatingCard
    const overlay = container.querySelector<HTMLElement>(".pdf-overlay-layer")!;
    fireEvent.pointerDown(overlay, { button: 0, clientX: 60, clientY: 100 });
    fireEvent.pointerUp(overlay, { button: 0, clientX: 200, clientY: 150 });

    const popover = await screen.findByRole("dialog", { name: "Ask AI about selection" });
    fireEvent.click(within(popover).getByRole("button", { name: "Comment" }));

    const draftCard = await screen.findByRole("dialog", { name: "New note 1" });
    const draftInput = within(draftCard).getByLabelText("What should change, and how?");
    fireEvent.change(draftInput, { target: { value: "Check indemnity cap" } });
    fireEvent.click(within(draftCard).getByRole("button", { name: "Save note" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Comment thread 1" })).toBeTruthy();
      expect(screen.getByRole("dialog", { name: "Comment thread 1" })).toBeTruthy();
    });

    // Minimize to pin badge -> restore
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    const restoreBtn = screen.getByRole("button", { name: "Restore Note 1" });
    fireEvent.click(restoreBtn);
    const threadCard = screen.getByRole("dialog", { name: "Comment thread 1" });

    // Make a manual edit so PDF is dirty, then reply with @triage -> saves first before sending!
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => expect(screen.getByText("Pages · 2")).toBeTruthy());

    const replyInput = within(threadCard).getByLabelText("Reply to comment thread");
    fireEvent.change(replyInput, { target: { value: "@triage please double check" } });
    expect(within(threadCard).getByText("Saves first")).toBeTruthy();
    fireEvent.submit(replyInput.closest("form")!);

    await waitFor(() => {
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledTimes(1);
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
    });
    expect(h.callOrder.indexOf("saveBinaryFileEdit")).toBeLessThan(
      h.callOrder.indexOf("sendReviewSnapshot"),
    );
  });

  it("7. focuses docked ambient AI bar on Cmd+K and sends document-level asks", async () => {
    const h = await createUnifiedHarness();
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
    });

    const viewer = screen.getByRole("region", { name: "brief.pdf PDF viewer" });
    viewer.focus();
    fireEvent.keyDown(viewer, { key: "k", metaKey: true });

    const ambientInput = screen.getByLabelText("Ask AI about this PDF") as HTMLInputElement;
    expect(document.activeElement).toBe(ambientInput);

    fireEvent.change(ambientInput, { target: { value: "Summarize executive risk" } });
    fireEvent.submit(ambientInput.closest("form")!);

    await waitFor(() => {
      expect(h.reviewApi.note).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          body: "Summarize executive risk",
        }),
      );
      expect(mocks.port.prepareDeliveryBatch).toHaveBeenCalledTimes(1);
    });
  });

  it("8. handles pdf_patch suggestion Accept -> Undo -> Redo with byte replacement and SQLite sync", async () => {
    const patchBytes = await makePdfBytes(2, "Patched v2");
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-PATCH",
          kind: "pdf_patch",
          rect: null,
          summary: "Replace table layout",
          payload: {
            returnedVersion: 99,
            data_url: bytesToDataUrl(patchBytes),
          },
        }),
      ],
    });
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("Replace table layout")).toBeTruthy();
    });

    // Accept pdf_patch -> loads replacement 2-page PDF bytes as dirty WITHOUT calling suggestionSetStatus yet
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => {
      expect(screen.getByText("Pages · 2")).toBeTruthy();
    });
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    const viewer = screen.getByRole("region", { name: "brief.pdf PDF viewer" });
    viewer.focus();

    // Undo restores original 1-page PDF bytes AND keeps suggestion pending!
    fireEvent.keyDown(viewer, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("1 AI pending")).toBeTruthy();
    });

    // Redo re-applies patched 2-page bytes, then Save commits SUG-PATCH atomically via recordSave!
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.keyDown(viewer, { key: "z", metaKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByText("Pages · 2")).toBeTruthy();
      expect(screen.queryByText("1 AI pending")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          kind: "ai_accepted",
          expectedSha256: expect.any(String),
          acceptedSuggestionIds: ["SUG-PATCH"],
        }),
      );
    });
  });

  it("9. preserves unsaved-changes leave confirmation (pendingLeave) after lazy PDF mutation", async () => {
    const h = await createUnifiedHarness();
    const onCloseFile = vi.fn();
    render(
      <LensRuntimeProvider runtime={h.runtime}>
        <FileViewer
          file={{
            path: h.path,
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: h.getDiskBytes().byteLength,
            truncated: false,
            binary: true,
          }}
          projectRoot="/repo"
          projectId="proj-1"
          openPaths={[h.path]}
          activePath={h.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={onCloseFile}
          canEditFile={true}
          fileVisit={1}
          fileEditOwner="pane-leave-1"
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(screen.getByText("Pages · 1")).toBeTruthy());

    // Mutate PDF lazily -> acquires grant and becomes dirty
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => expect(screen.getByText("Pages · 2")).toBeTruthy());

    // Try closing tab -> unsaved-changes guard blocks close and shows FileEditBar
    fireEvent.click(screen.getByRole("button", { name: "Close brief.pdf" }));
    expect(onCloseFile).not.toHaveBeenCalled();
    expect(screen.getByText("Unsaved changes in brief.pdf")).toBeTruthy();

    // Save & close writes to disk, records version via FileEditBar save path, and closes
    fireEvent.click(screen.getByRole("button", { name: "Save & close" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          author: "You",
          summary: "Manual edit",
          kind: "manual",
          expectedSha256: expect.any(String),
        }),
      );
      expect(onCloseFile).toHaveBeenCalledWith(h.path);
    });
  });

  it("10. lazily acquires grant on Accept & Accept all without dropping suggestion annotations", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-L1",
          after_text: "First accepted update",
          summary: "Update figure 1",
        }),
        makeSuggestion({
          id: "SUG-L2",
          after_text: "Second accepted update",
          summary: "Update figure 2",
          rect: { x: 0.1, y: 0.4, width: 0.4, height: 0.05 },
        }),
      ],
    });
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("2 AI pending")).toBeTruthy();
    });

    // Grant has NOT been acquired on initial read
    expect(h.beginBinaryFileEdit).not.toHaveBeenCalled();

    // Accept all on a freshly opened PDF lazily acquires grant AND applies both annotations
    fireEvent.click(screen.getByRole("button", { name: "Accept all" }));

    await waitFor(() => {
      expect(h.beginBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(screen.getByDisplayValue("First accepted update")).toBeTruthy();
      expect(screen.getByDisplayValue("Second accepted update")).toBeTruthy();
    });
    expect(screen.queryByText("2 AI pending")).toBeNull();
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          kind: "ai_accepted",
          expectedSha256: expect.any(String),
          acceptedSuggestionIds: ["SUG-L1", "SUG-L2"],
        }),
      );
    });
  });

  it("11. saves restored version and pdf_patch against disk baseline SHA-256 without stale-baseline failure", async () => {
    const v2DiskBytes = await makePdfBytes(2, "Disk v2");
    const h = await createUnifiedHarness({
      extraVersions: [
        { version: 2, bytes: v2DiskBytes, kind: "manual", summary: "Disk v2", isCurrentDisk: true },
      ],
      suggestions: [
        makeSuggestion({
          id: "SUG-PATCH-SAVE",
          kind: "pdf_patch",
          rect: null,
          summary: "Patch to 3 pages",
          payload: {
            returnedVersion: 99,
            data_url: bytesToDataUrl(await makePdfBytes(3, "Patched v3")),
          },
        }),
      ],
    });
    h.renderViewer();

    await waitFor(() => {
      expect(screen.getByText("Pages · 2")).toBeTruthy();
      expect(screen.getByText("Patch to 3 pages")).toBeTruthy();
    });

    // Accept pdf_patch (3-page PDF differing from current 2-page disk baseline) and Save cleanly
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => {
      expect(screen.getByText("Pages · 3")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          kind: "ai_accepted",
          acceptedSuggestionIds: ["SUG-PATCH-SAVE"],
        }),
      );
    });
    expect(screen.queryByText(/Preview is out of date with the file on disk/i)).toBeNull();

    // Now restore v1 (1-page PDF differing from current 3-page disk baseline) and Save cleanly
    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(2);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({ path: h.path, kind: "restore" }),
      );
    });
    expect(screen.queryByText(/Preview is out of date with the file on disk/i)).toBeNull();
  });

  it("keeps the signed disk baseline gated after restoring unsigned bytes", async () => {
    const pdf = await makePdfBytes(2, "Signed original");
    const sigMarker = new TextEncoder().encode("\n% /Type /Sig /ByteRange [0 8 16 32]\n");
    const signedDisk = new Uint8Array(pdf.length + sigMarker.length);
    signedDisk.set(pdf);
    signedDisk.set(sigMarker, pdf.length);
    const h = await createUnifiedHarness({
      extraVersions: [{ version: 2, bytes: signedDisk, isCurrentDisk: true }],
    });
    h.renderViewer();
    await screen.findByText(/X\.509 signed/);
    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));
    await screen.findByText("Pages · 1");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(
      h.saveBinaryFileEdit.mock.calls.length > 0 ||
        !!screen.queryByText(/Choose Save a copy or Edit original anyway/),
    ).toBe(true));
    expect(h.saveBinaryFileEdit).not.toHaveBeenCalled();
  });

  it("does not silently erase existing unsaved page edits when accepting a replacement", async () => {
    const h = await createUnifiedHarness({
      suggestions: [makeSuggestion({
        id: "SUG-PATCH-WITH-DRAFT",
        kind: "pdf_patch",
        rect: null,
        summary: "Replacement with three pages",
        payload: { data_url: bytesToDataUrl(await makePdfBytes(3, "Proposed replacement")) },
      })],
    });
    h.renderViewer();
    await screen.findByText("Replacement with three pages");
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await screen.findByText("Pages · 2");
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => expect(
      h.reviewApi.suggestionSetStatus.mock.calls.length > 0 ||
        !!screen.queryByText(/save or discard/i),
    ).toBe(true));
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();
    expect(screen.queryByText("Pages · 2")).not.toBeNull();
  });

  it("does not apply a stale missing-page suggestion to page one via Accept all", async () => {
    const h = await createUnifiedHarness({
      suggestions: [makeSuggestion({
        id: "SUG-STALE-PAGE",
        page: 3,
        base_hash: "unrelated-old-version",
        summary: "Replace text on a removed page",
      })],
    });
    h.renderViewer();
    await screen.findByText("Pages · 1");
    fireEvent.click(await screen.findByRole("button", { name: "Accept all" }));
    await waitFor(() => expect(
      h.reviewApi.suggestionSetStatus.mock.calls.length > 0 ||
        !!screen.queryByText(/stale|no longer exists|out of date/i),
    ).toBe(true));
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();
  });

  it("12. Discard reverts un-saved accepted/rejected suggestion statuses without ever polluting SQLite with un-saved accepted", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-DISC",
          after_text: "Temporary accepted edit",
          summary: "Temp suggestion",
        }),
      ],
    });
    const onCloseFile = vi.fn();
    render(
      <LensRuntimeProvider runtime={h.runtime}>
        <FileViewer
          file={{
            path: h.path,
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: h.getDiskBytes().byteLength,
            truncated: false,
            binary: true,
          }}
          projectRoot="/repo"
          projectId="proj-1"
          openPaths={[h.path]}
          activePath={h.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={onCloseFile}
          canEditFile={true}
          fileVisit={1}
          fileEditOwner="pane-disc-1"
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
      expect(screen.getByText("1 AI pending")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => {
      expect(screen.getByDisplayValue("Temporary accepted edit")).toBeTruthy();
    });
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    // Attempt close without saving -> Discard & close -> SQLite remained pending and UI reverts cleanly
    fireEvent.click(screen.getByRole("button", { name: "Close brief.pdf" }));
    expect(screen.getByText("Unsaved changes in brief.pdf")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard & close" }));

    await waitFor(() => {
      expect(screen.queryByDisplayValue("Temporary accepted edit")).toBeNull();
      expect(screen.getByText("1 AI pending")).toBeTruthy();
    });
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();
  });

  it("13. refuses unencrypted Restore and pdf_patch replacement on an encrypted disk baseline while keeping Save a copy available", async () => {
    const encDisk = await makeEncryptedPdfBytes(2, "secret");
    const plainPatch = await makePdfBytes(3, "Unencrypted patch");
    const h = await createUnifiedHarness({
      extraVersions: [{ version: 2, bytes: encDisk, isCurrentDisk: true }],
      suggestions: [
        makeSuggestion({
          id: "SUG-PLAIN-PATCH",
          kind: "pdf_patch",
          rect: null,
          base_hash: await sha256Hex(encDisk),
          summary: "Plaintext replacement",
          payload: { data_url: bytesToDataUrl(plainPatch) },
        }),
      ],
    });
    h.renderViewer();

    const pwInput = await screen.findByLabelText("PDF password");
    fireEvent.change(pwInput, { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    await screen.findByText("Pages · 2");

    // Restoring unencrypted v1 is refused
    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));
    await screen.findByText(/Cannot replace a password-protected PDF with an unencrypted revision/i);
    expect(screen.getByText("Pages · 2")).toBeTruthy();

    // Accepting unencrypted pdf_patch is also refused
    fireEvent.click(screen.getByRole("button", { name: "Close history drawer" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await screen.findByText(/Cannot replace a password-protected PDF with an unencrypted revision/i);
    expect(h.saveBinaryFileEdit).not.toHaveBeenCalled();
  });

  it("14. preserves live PDF preview and snapshot when Restore or pdf_patch candidate bytes are corrupt", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-CORRUPT-PATCH",
          kind: "pdf_patch",
          rect: null,
          summary: "Corrupt patch",
          payload: {
            data_url: bytesToDataUrl(new TextEncoder().encode("not a valid pdf at all")),
          },
        }),
      ],
    });
    h.renderViewer();
    await screen.findByText("Pages · 1");

    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    // Live viewer remains ready and on 1 page with pending suggestion intact
    expect(screen.getByText("Pages · 1")).toBeTruthy();
    expect(screen.getByText("1 AI pending")).toBeTruthy();
    expect(screen.getByText("Corrupt patch")).toBeTruthy();
  });

  it("15. decouples post-save History failure from committed C30 save without reporting save failure", async () => {
    const h = await createUnifiedHarness({ failNextRecordSave: true });
    h.renderViewer();
    await screen.findByText("Pages · 1");

    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await screen.findByText("Pages · 2");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledTimes(1);
      expect(
        screen.getByText(/Saved PDF to disk, but version history could not be updated/i),
      ).toBeTruthy();
    });
    // Post-save viewer state is clean ("Saved"), not falsely blocked/dirty
    expect(screen.getByRole("button", { name: "Saved" })).toBeTruthy();
  });

  it("does not dispatch an ask against the old revision when the just-saved revision is unavailable", async () => {
    const h = await createUnifiedHarness({ failNextRecordSave: true });
    h.renderViewer();
    await screen.findByText("Pages · 1");
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await screen.findByText("Pages · 2");
    const input = screen.getByLabelText("Ask AI about this PDF") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Review the newly inserted page" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() =>
      expect(
        h.reviewApi.note.mock.calls.length > 0 ||
          !!screen.queryByText(/Saved PDF to disk, but version history could not be updated/i),
      ).toBe(true),
    );
    expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
    expect(h.reviewApi.note).not.toHaveBeenCalledWith(expect.objectContaining({ version: 1 }));
    expect(mocks.port.prepareDeliveryBatch).not.toHaveBeenCalled();
    expect(input.value).toBe("Review the newly inserted page");

    // C30 already saved, so the second click is a clean-state retry. History
    // still cannot prove the new rendition; the old version must not be used.
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.submit(input.closest("form")!);
    await waitFor(() =>
      expect(
        h.reviewApi.note.mock.calls.length > 0 ||
          !!input.closest(".pdf-ambient-wrap")?.querySelector('[role="alert"]'),
      ).toBe(true),
    );
    expect(h.reviewApi.note).not.toHaveBeenCalled();
    expect(mocks.port.prepareDeliveryBatch).not.toHaveBeenCalled();
    expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
  });

  it("16. follows stable original page identity after reordering/inserting pages and flags out-of-date suggestions", async () => {
    const h = await createUnifiedHarness({
      initialPages: 2,
      suggestions: [
        makeSuggestion({
          id: "SUG-PAGE2-VALID",
          page: 2,
          summary: "Page 2 edit",
          after_text: "Updated page 2 clause",
        }),
        makeSuggestion({
          id: "SUG-OLD-BASE",
          page: 1,
          base_hash: "stale-hash-v0",
          after_text: "Old base edit",
          summary: "Old base edit",
        }),
      ],
    });
    h.renderViewer();
    await screen.findByText("Pages · 2");

    // Stale base_hash suggestion shows Out of date badge and disabled Accept
    expect(screen.getByText("Out of date")).toBeTruthy();
    const staleCard = screen.getByText("Old base edit").closest("[data-suggestion-id='SUG-OLD-BASE']")!;
    const staleAccept = within(staleCard as HTMLElement).getByRole("button", {
      name: "Accept @triage suggestion",
    }) as HTMLButtonElement;
    expect(staleAccept.disabled).toBe(true);

    // Insert a blank page after page 1 -> original page 2 shifts to display page 3,
    // and SUG-PAGE2-VALID must NOT appear on the blank page, only on original page 2!
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await screen.findByText("Pages · 3");

    const validCard = screen.getByText("Updated page 2 clause").closest("[data-pdf-page-number]")!;
    expect(validCard.getAttribute("data-pdf-page-number")).toBe("3");

    // Accept the page-2 suggestion -> places annotation on original page 2 (display page 3)
    const validAcceptWrap = screen.getByText("Updated page 2 clause").closest("[data-suggestion-id='SUG-PAGE2-VALID']")!;
    fireEvent.click(
      within(validAcceptWrap as HTMLElement).getByRole("button", {
        name: "Accept @triage suggestion",
      }),
    );
    await waitFor(() => {
      expect(screen.getByDisplayValue("Updated page 2 clause")).toBeTruthy();
    });
  });

  it("17. blocks pdf_patch inside Accept all after a preceding non-patch suggestion and refuses dirty Restore", async () => {
    const h = await createUnifiedHarness({
      extraVersions: [
        { version: 2, bytes: await makePdfBytes(2, "Current v2"), isCurrentDisk: true },
      ],
      suggestions: [
        makeSuggestion({
          id: "SUG-FIRST-TEXT",
          kind: "text_replace",
          after_text: "Kept non-patch draft",
          summary: "First text edit",
        }),
        makeSuggestion({
          id: "SUG-SECOND-PATCH",
          kind: "pdf_patch",
          rect: null,
          summary: "Full replacement patch",
          payload: { data_url: bytesToDataUrl(await makePdfBytes(3, "Three page patch")) },
        }),
      ],
    });
    h.renderViewer();
    await screen.findByText("Pages · 2");

    // Accept all applies SUG-FIRST-TEXT, then refuses SUG-SECOND-PATCH because the draft is now dirty
    fireEvent.click(screen.getByRole("button", { name: "Accept all" }));
    await waitFor(() => {
      expect(screen.getByDisplayValue("Kept non-patch draft")).toBeTruthy();
      expect(screen.getByText(/Save or discard your unsaved edits/i)).toBeTruthy();
    });
    expect(screen.getByText("Pages · 2")).toBeTruthy();
    expect(screen.getByText("1 AI pending")).toBeTruthy();
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    // Dirty Restore is also refused cleanly without discarding edits
    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));
    await waitFor(() => {
      expect(screen.getAllByText(/Save or discard your unsaved edits/i).length).toBeGreaterThan(0);
    });
    expect(screen.getByDisplayValue("Kept non-patch draft")).toBeTruthy();
  });

  it("18. commits acceptedSuggestionIds atomically via FileEditBar Save & close", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-LEAVE-SAVE",
          after_text: "Accepted before Save & close",
          summary: "Save & close suggestion",
        }),
      ],
    });
    const onCloseFile = vi.fn();
    render(
      <LensRuntimeProvider runtime={h.runtime}>
        <FileViewer
          file={{
            path: h.path,
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: h.getDiskBytes().byteLength,
            truncated: false,
            binary: true,
          }}
          projectRoot="/repo"
          projectId="proj-1"
          openPaths={[h.path]}
          activePath={h.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={onCloseFile}
          canEditFile={true}
          fileVisit={1}
          fileEditOwner="pane-save-leave-accept"
        />
      </LensRuntimeProvider>,
    );

    await screen.findByText("Pages · 1");
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await screen.findByDisplayValue("Accepted before Save & close");
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close brief.pdf" }));
    fireEvent.click(screen.getByRole("button", { name: "Save & close" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          kind: "ai_accepted",
          expectedSha256: expect.any(String),
          acceptedSuggestionIds: ["SUG-LEAVE-SAVE"],
        }),
      );
      expect(onCloseFile).toHaveBeenCalledWith(h.path);
    });
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();
  });

  it("19. leaves un-saved accepted suggestions pending on Discard and still commits on Save even after >50 undo steps", { timeout: 20000 }, async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-50-PLUS",
          after_text: "Accepted beyond undo cap",
          summary: "Beyond cap",
        }),
      ],
    });
    const onCloseFile = vi.fn();
    render(
      <LensRuntimeProvider runtime={h.runtime}>
        <FileViewer
          file={{
            path: h.path,
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: h.getDiskBytes().byteLength,
            truncated: false,
            binary: true,
          }}
          projectRoot="/repo"
          projectId="proj-1"
          openPaths={[h.path]}
          activePath={h.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={onCloseFile}
          canEditFile={true}
          fileVisit={1}
          fileEditOwner="pane-50-plus-discard"
        />
      </LensRuntimeProvider>,
    );

    await screen.findByText("Pages · 1");
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await screen.findByDisplayValue("Accepted beyond undo cap");

    // Push >50 additional manual edits so SUG-50-PLUS falls off the bounded 50-entry undo stack
    for (let i = 0; i < 52; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    }
    await screen.findByText("Pages · 53");
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    // Discard & close leaves SQLite completely untouched (suggestion stays pending)
    fireEvent.click(screen.getByRole("button", { name: "Close brief.pdf" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard & close" }));
    await waitFor(() => {
      expect(onCloseFile).toHaveBeenCalledWith(h.path);
    });
    expect(h.reviewApi.suggestionSetStatus).not.toHaveBeenCalled();

    // Re-open, accept, push >50 edits, and Save -> still commits SUG-50-PLUS with kind: "ai_accepted"!
    cleanup();
    h.renderViewer();
    await screen.findByText("Pages · 1");
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await screen.findByDisplayValue("Accepted beyond undo cap");
    for (let i = 0; i < 52; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    }
    await screen.findByText("Pages · 53");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(h.saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(h.reviewApi.recordSave).toHaveBeenCalledWith(
        expect.objectContaining({
          path: h.path,
          kind: "ai_accepted",
          expectedSha256: expect.any(String),
          acceptedSuggestionIds: ["SUG-50-PLUS"],
        }),
      );
    });
  });

  it("20. fences out-of-order suggestionSetStatus completions on Reject and Undo-of-Reject", async () => {
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "SUG-RACE",
          after_text: "Race condition reject",
          summary: "Race condition reject",
        }),
      ],
    });
    let resolveReject!: (val: ReviewFile) => void;
    let resolveUndo!: (val: ReviewFile) => void;
    const baseReview = await h.reviewApi.open();
    h.reviewApi.suggestionSetStatus
      .mockImplementationOnce(
        () =>
          new Promise<ReviewFile>((r) => {
            resolveReject = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ReviewFile>((r) => {
            resolveUndo = r;
          }),
      );

    h.renderViewer();
    await screen.findByText("Race condition reject");

    // 1. Reject (req 1 stays in flight; req 2 waits behind per-suggestion write queue)
    fireEvent.click(screen.getByRole("button", { name: "Reject @triage suggestion" }));
    await waitFor(() => expect(h.reviewApi.suggestionSetStatus).toHaveBeenCalledTimes(1));

    // 2. Immediately Undo -> bumps suggestionSyncSeqRef, queues behind Req 1, and keeps UI pending
    const viewer = screen.getByRole("region", { name: "brief.pdf PDF viewer" });
    viewer.focus();
    fireEvent.keyDown(viewer, { key: "z", metaKey: true });
    expect(h.reviewApi.suggestionSetStatus).toHaveBeenCalledTimes(1);

    // 3. Req 1 resolves with stale "rejected" -> ignored by suggestionSyncSeqRef fence; then Req 2 dispatches & resolves "pending"
    resolveReject({
      ...baseReview,
      suggestions: baseReview.suggestions.map((s) => ({ ...s, status: "rejected" })),
    });
    await waitFor(() => expect(h.reviewApi.suggestionSetStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByText("1 AI pending")).toBeTruthy();
    expect(screen.getByText("Race condition reject")).toBeTruthy();

    resolveUndo({
      ...baseReview,
      suggestions: baseReview.suggestions.map((s) => ({ ...s, status: "pending" })),
    });
    await waitFor(() => {
      expect(screen.getByText("1 AI pending")).toBeTruthy();
      expect(screen.getByText("Race condition reject")).toBeTruthy();
    });
  });

  it("loads an agent returned PDF through the verified chunk fallback when Electron clips inline bytes", async () => {
    const patchBytes = await makePdfBytes(3, "Agent's replacement");
    const h = await createUnifiedHarness({
      suggestions: [
        makeSuggestion({
          id: "RETURN-CLIPPED",
          kind: "pdf_patch",
          summary: "Agent returned a PDF",
          rect: null,
          payload: { returnedVersion: 2 },
        }),
      ],
    });
    const disk = h.getDiskBytes();
    const blobPath = "/cache/returned.pdf";
    const read = vi.mocked(h.runtime.workspace!.readBinaryFile!);
    read.mockImplementation(async (path) => (path === blobPath ? patchBytes.slice() : disk.slice()));
    h.reviewApi.restoreVersion.mockResolvedValueOnce({
      path: h.path,
      version: 2,
      hash: await sha256Hex(patchBytes),
      data_url:
        "data:application/pdf;base64,JVBERi\n...[truncated 999,999 chars for Electron UI transport; backend data unchanged]",
      blob_path: blobPath,
      size_bytes: patchBytes.length,
    });
    h.renderViewer();
    await screen.findByText("Pages · 1");
    await screen.findByText("Agent returned a PDF");
    fireEvent.click(screen.getByRole("button", { name: "Accept @triage suggestion" }));
    await waitFor(() =>
      expect(
        !!screen.queryByText("Pages · 3") ||
          !!screen.queryByText(/Could not load replacement PDF bytes/),
      ).toBe(true),
    );
    expect(screen.getByText("Pages · 3")).toBeTruthy();
    expect(read).toHaveBeenCalledWith(blobPath);
  });

  it("21. restores >16 MiB PDF renditions via chunked workspace readBinaryFile(blob_path) when data_url is omitted", async () => {
    const v1LargeSimulated = await makePdfBytes(3, "Restored via blob_path");
    const v1Hash = await sha256Hex(v1LargeSimulated);
    const v2Disk = await makePdfBytes(1, "Current disk");
    const h = await createUnifiedHarness({
      extraVersions: [{ version: 2, bytes: v2Disk, isCurrentDisk: true }],
    });
    h.reviewApi.restoreVersion.mockResolvedValueOnce({
      path: h.path,
      version: 1,
      hash: v1Hash,
      data_url: "",
      blob_path: "/cache/blob.pdf",
      size_bytes: 17 * 1024 * 1024,
    });
    const readSpy = vi.mocked(h.runtime.workspace!.readBinaryFile!);
    readSpy.mockImplementation(async (targetPath: string) =>
      targetPath === "/cache/blob.pdf" ? v1LargeSimulated.slice() : v2Disk.slice(),
    );

    h.renderViewer();
    await screen.findByText("Pages · 1");

    fireEvent.click(screen.getByRole("button", { name: /History/i }));
    fireEvent.click(screen.getByRole("button", { name: "Restore v1" }));

    await waitFor(() => {
      expect(readSpy).toHaveBeenCalledWith("/cache/blob.pdf");
      expect(screen.getByText("Pages · 3")).toBeTruthy();
    });
  });

  it("clicking Open <pdf> in mounted LaneInbox opens launch-deck.pdf on the exact PDF mark/thread (TH-403 on page 3), and switches marks when already open without advancing fileVisit", async () => {
    const pdfPath = "/repo/launch-deck.pdf";
    const makeMark = (
      id: string,
      ref: string,
      number: number,
      page: number,
      body: string,
    ): ReviewMark => ({
      number,
      version: 1,
      page,
      rect: [0.12, 0.2, 0.4, 0.08],
      key: null,
      quote: null,
      kept_version: null,
      addressed_version: null,
      sent: true,
      working: false,
      agent: null,
      thread: {
        id,
        ref,
        subject_kind: "file_mark",
        subject_key: pdfPath,
        subject: { kind: "file_mark" } as unknown as ReviewMark["thread"]["subject"],
        subject_ref: null,
        project_id: "proj-1",
        title: null,
        state: "open",
        entry_count: 1,
        created_at: 1000,
        closed_at: null,
      },
      entries: [
        {
          id: `ent-${id}-1`,
          ref: `entry:ent-${id}-1`,
          thread_id: id,
          number: 1,
          kind: "note",
          author: { type: "user", id: "owner", label: "Owner" },
          source: "local_user",
          relay: null,
          body,
          created_at: 1000,
          recipients: [],
        },
      ],
    });

    const h = await createUnifiedHarness({
      path: pdfPath,
      initialPages: 3,
      initialMarks: [
        makeMark("th-401", "TH-401", 1, 1, "Tighten page-1 hero copy."),
        makeMark("th-403", "TH-403", 2, 3, "Clarify the page-3 rollout milestone."),
      ],
    });

    const makeInboxRow = (key: string, ref: string, page: number, markNum: number, body: string, when: number) =>
      rowInboxItems({
        key,
        body: `<nexus from="Owner" kind="human" scope="dm" id="m_${key}">${JSON.stringify({
          type: "message-thread",
          source: "file-reader",
          payload: {
            id: ref,
            type: "file_mark",
            seq: 0,
            at: `${pdfPath} · v1 · p${page} · mark ${markNum}`,
            content: body,
          },
        })}</nexus>`,
        mine: true,
        sessionId: "s_triage",
        author: "Owner",
        authorKind: "human",
        when,
      })[0]!;

    const inboxItems: InboxItem[] = [
      makeInboxRow("r1", "TH-401", 1, 1, "Tighten page-1 hero copy.", 1000),
      makeInboxRow("r2", "TH-403", 3, 2, "Clarify the page-3 rollout milestone.", 2000),
    ];

    const scrolledPages: string[] = [];
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      const pageNum = this.getAttribute?.("data-pdf-page-number");
      if (pageNum) scrolledPages.push(pageNum);
    };

    const visits: number[] = [];
    function MountedInboxAndFiles() {
      const { state, setState } = useLaneInboxState();
      const [activePath, setActivePath] = useState<string | null>(null);
      const [fileVisit, setFileVisit] = useState(0);
      const [requestedThreadFocus, setRequestedThreadFocus] =
        useState<RequestedFileThreadFocus | null>(null);
      const openRequest = useExplorerFileOpenRequest();

      useEffect(() => {
        if (!openRequest || openRequest.targetSurfaceId !== "right-files-pdf-t1090") return;
        if (!consumeExplorerFileOpenRequest(openRequest.nonce)) return;
        setActivePath((current) => {
          if (current !== openRequest.path) {
            setFileVisit((v) => {
              const next = v + 1;
              visits.push(next);
              return next;
            });
          }
          return openRequest.path;
        });
        if (openRequest.commentThreadRef) {
          setRequestedThreadFocus({
            path: openRequest.path,
            threadAlias: openRequest.commentThreadRef,
            nonce: openRequest.nonce,
          });
        }
      }, [openRequest]);

      const reads: InboxReads = {
        since: 0,
        anchor: null,
        read: new Set<string>(),
        dismissed: new Set<string>(),
      };

      return (
        <LensRuntimeProvider runtime={h.runtime}>
          <div style={{ position: "relative", width: 720, height: 600 }}>
            <LaneInbox
              owner="triage"
              items={inboxItems}
              reads={reads}
              state={state}
              setState={setState}
              onRead={() => {}}
              onDismiss={() => {}}
              onReply={() => {}}
              onOpen={(item) => {
                if (item.discussion && isFileDiscussion(item.discussion) && item.discussion.filePath) {
                  setState((prev) => ({ ...prev, open: false }));
                  requestExplorerFileOpen(item.discussion.filePath, {
                    targetSurfaceId: "right-files-pdf-t1090",
                    commentThreadRef: item.discussion.threadRef,
                  });
                }
              }}
              onOpenLane={() => {}}
            />
          </div>
          {activePath ? (
            <div data-testid="mounted-pdf-host" data-file-visit={String(fileVisit)}>
              <FileViewer
                file={{
                  path: activePath,
                  contents: "",
                  truncated: false,
                  binary: true,
                  lines: 0,
                  tokens: 0,
                  size_bytes: h.getDiskBytes().length,
                }}
                projectRoot="/repo"
                projectId="proj-1"
                openPaths={[activePath]}
                activePath={activePath}
                loading={false}
                error={null}
                treeOpen={false}
                onToggleTree={vi.fn()}
                onSelectFile={vi.fn()}
                onCloseFile={vi.fn()}
                canEditFile={true}
                fileVisit={fileVisit}
                fileEditOwner="pane-unified-t1090"
                requestedThreadFocus={requestedThreadFocus}
                renderReview={() => <div data-testid="legacy-review-host" />}
              />
            </div>
          ) : null}
        </LensRuntimeProvider>
      );
    }

    try {
      render(<MountedInboxAndFiles />);

      // 1. Fresh open: click Inbox, select TH-403 (page 3 mark 2), click "Open launch-deck.pdf".
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
      const panel1 = await screen.findByTestId("nexus-inbox-panel");
      expect(panel1.textContent).toContain("launch-deck.pdf · p3 · mark 2");
      fireEvent.click(within(panel1).getByRole("button", { name: "Open launch-deck.pdf" }));

      const pdfHost = await screen.findByTestId("mounted-pdf-host");
      await waitFor(() => expect(screen.getByText("Pages · 3")).toBeTruthy());
      await waitFor(() =>
        expect(within(pdfHost).getByText("Clarify the page-3 rollout milestone.")).toBeTruthy(),
      );
      expect(within(pdfHost).queryByText("Tighten page-1 hero copy.")).toBeNull();
      expect(visits).toEqual([1]);
      await waitFor(() => expect(scrolledPages).toContain("3"));

      // 2. Already open: click Inbox, select TH-401 (page 1 mark 1), click "Open launch-deck.pdf".
      //    Must switch the active PDF mark card to TH-401 WITHOUT advancing fileVisit.
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
      const panel2 = await screen.findByTestId("nexus-inbox-panel");
      fireEvent.click(within(panel2).getByText("launch-deck.pdf · p1 · mark 1"));
      fireEvent.click(within(panel2).getByRole("button", { name: "Open launch-deck.pdf" }));

      await waitFor(() =>
        expect(within(pdfHost).getByText("Tighten page-1 hero copy.")).toBeTruthy(),
      );
      expect(within(pdfHost).queryByText("Clarify the page-3 rollout milestone.")).toBeNull();
      expect(pdfHost.getAttribute("data-file-visit")).toBe("1");
      expect(visits).toEqual([1]);

      // 3. Re-focus TH-403 while launch-deck.pdf is still open -> back to page-3 mark 2, still fileVisit 1.
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
      const panel3 = await screen.findByTestId("nexus-inbox-panel");
      fireEvent.click(within(panel3).getByText("launch-deck.pdf · p3 · mark 2"));
      fireEvent.click(within(panel3).getByRole("button", { name: "Open launch-deck.pdf" }));

      await waitFor(() =>
        expect(within(pdfHost).getByText("Clarify the page-3 rollout milestone.")).toBeTruthy(),
      );
      expect(pdfHost.getAttribute("data-file-visit")).toBe("1");
      expect(visits).toEqual([1]);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("cached A->B PDF switch holds pending mark jump until B's pages mount (never consumes against A's pages or leaks across visits)", async () => {
    const pdfA = "/repo/deck-a.pdf";
    const pdfB = "/repo/launch-deck.pdf";
    const pdfC = "/repo/budget-c.pdf";
    const bytesA = await makePdfBytes(2, "Deck A");
    const bytesB = await makePdfBytes(3, "Launch Deck B");
    const bytesC = await makePdfBytes(4, "Budget C");

    const makeMark = (
      filePath: string,
      id: string,
      ref: string,
      number: number,
      page: number,
      body: string,
    ): ReviewMark => ({
      number,
      version: 1,
      page,
      rect: [0.12, 0.2, 0.4, 0.08],
      key: null,
      quote: null,
      kept_version: null,
      addressed_version: null,
      sent: true,
      working: false,
      agent: null,
      thread: {
        id,
        ref,
        subject_kind: "file_mark",
        subject_key: filePath,
        subject: { kind: "file_mark" } as unknown as ReviewMark["thread"]["subject"],
        subject_ref: null,
        project_id: "proj-1",
        title: null,
        state: "open",
        entry_count: 1,
        created_at: 1000,
        closed_at: null,
      },
      entries: [
        {
          id: `ent-${id}-1`,
          ref: `entry:ent-${id}-1`,
          thread_id: id,
          number: 1,
          kind: "note",
          author: { type: "user", id: "owner", label: "Owner" },
          source: "local_user",
          relay: null,
          body,
          created_at: 1000,
          recipients: [],
        },
      ],
    });

    const makeInitialVersion = (hash: string): ReviewVersion => ({
      number: 1,
      kind: "initial",
      hash,
      source_hash: hash,
      author: "File",
      created_at: 1000,
      edits: [],
      texts: {},
      summary: "v1",
      merged_count: 1,
    });

    const reviewsByPath = new Map<string, ReviewFile>([
      [
        pdfA,
        {
          path: pdfA,
          project_id: "proj-1",
          versions: [makeInitialVersion("ha")],
          marks: [makeMark(pdfA, "th-410", "TH-410", 1, 1, "Review Deck A intro.")],
          suggestions: [],
          sidecar_error: null,
          created_thread_id: null,
        },
      ],
      [
        pdfB,
        {
          path: pdfB,
          project_id: "proj-1",
          versions: [makeInitialVersion("hb")],
          marks: [makeMark(pdfB, "th-403", "TH-403", 2, 3, "Clarify the page-3 rollout milestone.")],
          suggestions: [],
          sidecar_error: null,
          created_thread_id: null,
        },
      ],
      [
        pdfC,
        {
          path: pdfC,
          project_id: "proj-1",
          versions: [makeInitialVersion("hc")],
          marks: [makeMark(pdfC, "th-420", "TH-420", 1, 4, "Audit page-4 budget assumptions.")],
          suggestions: [],
          sidecar_error: null,
          created_thread_id: null,
        },
      ],
    ]);

    const h = await createUnifiedHarness({ path: pdfA, initialPages: 2 });
    const reviewOpenCalls: string[] = [];
    let releaseBytesB!: (b: Uint8Array) => void;
    const heldBytesB = new Promise<Uint8Array>((resolve) => {
      releaseBytesB = resolve;
    });
    let releaseBytesC!: (b: Uint8Array) => void;
    const heldBytesC = new Promise<Uint8Array>((resolve) => {
      releaseBytesC = resolve;
    });

    h.runtime.comments.review.open = vi.fn(async (targetPath: string) => {
      reviewOpenCalls.push(targetPath);
      const rev = reviewsByPath.get(targetPath);
      if (!rev) throw new Error(`unexpected review.open path: ${targetPath}`);
      return rev;
    });
    h.runtime.workspace.readBinaryFile = vi.fn(async (targetPath: string) => {
      if (targetPath === pdfA) return bytesA.slice();
      if (targetPath === pdfB) return (await heldBytesB).slice();
      if (targetPath === pdfC) return (await heldBytesC).slice();
      throw new Error(`unexpected readBinaryFile path: ${targetPath}`);
    });

    const makeInboxRow = (
      key: string,
      filePath: string,
      ref: string,
      page: number,
      markNum: number,
      body: string,
      when: number,
    ) =>
      rowInboxItems({
        key,
        body: `<nexus from="Owner" kind="human" scope="dm" id="m_${key}">${JSON.stringify({
          type: "message-thread",
          source: "file-reader",
          payload: {
            id: ref,
            type: "file_mark",
            seq: 0,
            at: `${filePath} · v1 · p${page} · mark ${markNum}`,
            content: body,
          },
        })}</nexus>`,
        mine: true,
        sessionId: "s_triage",
        author: "Owner",
        authorKind: "human",
        when,
      })[0]!;

    const inboxItems: InboxItem[] = [
      makeInboxRow("rb", pdfB, "TH-403", 3, 2, "Clarify the page-3 rollout milestone.", 2000),
      makeInboxRow("rc", pdfC, "TH-420", 4, 1, "Audit page-4 budget assumptions.", 3000),
    ];

    const scrolledEvents: Array<{ page: string; connected: boolean }> = [];
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      const pageNum = this.getAttribute?.("data-pdf-page-number");
      if (pageNum) {
        scrolledEvents.push({ page: pageNum, connected: this.isConnected });
      }
    };

    function CachedSwitchHost() {
      const { state, setState } = useLaneInboxState();
      // Start with cached PDF A already loaded (skip loading remount on cached A -> B -> C -> A).
      const [activePath, setActivePath] = useState<string>(pdfA);
      const [fileVisit, setFileVisit] = useState(1);
      const [requestedThreadFocus, setRequestedThreadFocus] =
        useState<RequestedFileThreadFocus | null>(null);
      const openRequest = useExplorerFileOpenRequest();

      useEffect(() => {
        if (!openRequest || openRequest.targetSurfaceId !== "right-files-pdf-t1090-r3") return;
        if (!consumeExplorerFileOpenRequest(openRequest.nonce)) return;
        setActivePath((current) => {
          if (current !== openRequest.path) {
            setFileVisit((v) => v + 1);
          }
          return openRequest.path;
        });
        if (openRequest.commentThreadRef) {
          setRequestedThreadFocus({
            path: openRequest.path,
            threadAlias: openRequest.commentThreadRef,
            nonce: openRequest.nonce,
          });
        } else {
          setRequestedThreadFocus(null);
        }
      }, [openRequest]);

      const reads: InboxReads = {
        since: 0,
        anchor: null,
        read: new Set<string>(),
        dismissed: new Set<string>(),
      };

      const activeSize =
        activePath === pdfA ? bytesA.length : activePath === pdfB ? bytesB.length : bytesC.length;

      return (
        <LensRuntimeProvider runtime={h.runtime}>
          <div style={{ position: "relative", width: 720, height: 600 }}>
            <LaneInbox
              owner="triage"
              items={inboxItems}
              reads={reads}
              state={state}
              setState={setState}
              onRead={() => {}}
              onDismiss={() => {}}
              onReply={() => {}}
              onOpen={(item) => {
                if (item.discussion && isFileDiscussion(item.discussion) && item.discussion.filePath) {
                  setState((prev) => ({ ...prev, open: false }));
                  requestExplorerFileOpen(item.discussion.filePath, {
                    targetSurfaceId: "right-files-pdf-t1090-r3",
                    commentThreadRef: item.discussion.threadRef,
                  });
                }
              }}
              onOpenLane={() => {}}
            />
            <button
              type="button"
              onClick={() => {
                setActivePath(pdfA);
                setFileVisit((v) => v + 1);
                setRequestedThreadFocus(null);
              }}
            >
              Switch back to Deck A
            </button>
          </div>
          <div data-testid="mounted-pdf-host" data-active-path={activePath} data-file-visit={String(fileVisit)}>
            <FileViewer
              file={{
                path: activePath,
                contents: "",
                truncated: false,
                binary: true,
                lines: 0,
                tokens: 0,
                size_bytes: activeSize,
              }}
              projectRoot="/repo"
              projectId="proj-1"
              openPaths={[pdfA, pdfB, pdfC]}
              activePath={activePath}
              loading={false}
              error={null}
              treeOpen={false}
              onToggleTree={vi.fn()}
              onSelectFile={vi.fn()}
              onCloseFile={vi.fn()}
              canEditFile={true}
              fileVisit={fileVisit}
              fileEditOwner="pane-unified-t1090-r3"
              requestedThreadFocus={requestedThreadFocus}
              renderReview={() => <div data-testid="legacy-review-host" />}
            />
          </div>
        </LensRuntimeProvider>
      );
    }

    try {
      render(<CachedSwitchHost />);
      const pdfHost = screen.getByTestId("mounted-pdf-host");

      // Wait for cached PDF A (2 pages) to mount first.
      await waitFor(() => expect(screen.getByText("Pages · 2")).toBeTruthy());
      expect(scrolledEvents).toEqual([]);

      // 1. Cached A -> cached B (TH-403 on page 3) while B's bytes are HELD and B's review.open resolves FIRST.
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
      const panel1 = await screen.findByTestId("nexus-inbox-panel");
      fireEvent.click(within(panel1).getByText("launch-deck.pdf · p3 · mark 2"));
      fireEvent.click(within(panel1).getByRole("button", { name: "Open launch-deck.pdf" }));

      expect(pdfHost.getAttribute("data-active-path")).toBe(pdfB);
      expect(pdfHost.getAttribute("data-file-visit")).toBe("2");
      // B's review.open resolves while B's bytes are still held -> MUST NOT scroll against A's pages!
      await waitFor(() => expect(reviewOpenCalls).toContain(pdfB));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(scrolledEvents).toEqual([]);

      // Now release B's bytes -> B's 3 pages mount, TH-403 card opens, and page 3 scrolls into view!
      await act(async () => {
        releaseBytesB(bytesB);
      });
      await waitFor(() => expect(screen.getByText("Pages · 3")).toBeTruthy());
      await waitFor(() =>
        expect(within(pdfHost).getByText("Clarify the page-3 rollout milestone.")).toBeTruthy(),
      );
      await waitFor(() =>
        expect(scrolledEvents).toEqual([{ page: "3", connected: true }]),
      );

      // 2. Aborted cached switch B -> C (held bytes, pending jump to page 4) -> back to cached A:
      //    C's pending jump MUST be discarded on visit change and NEVER fire on A.
      scrolledEvents.length = 0;
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
      const panel2 = await screen.findByTestId("nexus-inbox-panel");
      fireEvent.click(within(panel2).getByText("budget-c.pdf · p4 · mark 1"));
      fireEvent.click(within(panel2).getByRole("button", { name: "Open budget-c.pdf" }));
      await waitFor(() => expect(reviewOpenCalls).toContain(pdfC));
      expect(scrolledEvents).toEqual([]);

      // Switch back to Deck A before C's bytes finish, then release C's stale bytes.
      fireEvent.click(screen.getByRole("button", { name: "Switch back to Deck A" }));
      await act(async () => {
        releaseBytesC(bytesC);
      });
      await waitFor(() => expect(screen.getByText("Pages · 2")).toBeTruthy());
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(scrolledEvents).toEqual([]);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });
});

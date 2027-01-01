// Guard (C40): the core comments code depends on no host, and only the one
// adapter names wire fields, so a change to the C39 wire shape is a fix in
// src/ports/comments/runtimeCommentsPort.ts alone.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const CORE_ROOTS = ["src/ui/features/comments", "src/ports/comments"];
const ADAPTER = "src/ports/comments/runtimeCommentsPort.ts";
/** What a stored comment is for the views: a part of the adapter. */
const ENTRIES = "src/ports/comments/commentEntries.ts";

function* walk(path: string, tests: boolean): Generator<string> {
  for (const entry of readdirSync(path)) {
    const full = join(path, entry);
    if (statSync(full).isDirectory()) yield* walk(full, tests);
    else if (/\.(ts|tsx)$/.test(entry) && (tests || !/\.test\.tsx?$/.test(entry))) yield full;
  }
}

function coreFiles({ tests = false }: { tests?: boolean } = {}): string[] {
  return CORE_ROOTS.flatMap((root) =>
    [...walk(join(ROOT, root), tests)].map((file) => relative(ROOT, file).split("\\").join("/")),
  );
}

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

const HOST_IMPORT =
  /from\s+["'][^"']*(?:action-board|nexus|projects-dashboard|project-wiki|@\/plugin|plugins\/|@\/ui\/extensions)[^"']*["']/;
const WIRE_FIELD =
  /\b(?:thread_id|subject_ref|subject_kind|subject_key|entry_count|entries_before|threads_before|created_at|closed_at|removed_at|added_at|target_id|project_id|thread_recipient_id|entry_recipient_id|entry_limit|thread_limit|include_removed|recipient_id|reply_to_entry_id|reply_capability_id|local_reply_door|mention_ordinal|link_id|snapshot_id|reply_ready|entry_ref|delivery_state|capability_state|request_id|provider_id|message_id|expires_at_ms)\b/;
/** Provenance wire names the adapter must read itself, so no component has to. */
const ADAPTER_PROVENANCE_FIELDS = ["reply_to_entry_id", "reply_capability_id", "local_reply_door"];

describe("core comments boundary", () => {
  it("imports no Action Board, Nexus, plugin or extension code, tests included", () => {
    const offenders = coreFiles({ tests: true }).filter((file) => HOST_IMPORT.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it("is reached by extensions only through one named host door export", () => {
    const host = read("src/ui/extensions/host.ts");
    const fromComments = [...host.matchAll(/export\s*(\*|\{[^}]*\})\s*from\s*["']([^"']*comments[^"']*)["']/g)];
    expect(fromComments.map((match) => match[2])).toEqual(["@/ui/features/comments"]);
    const names = fromComments[0][1]
      .replace(/[{}]/g, "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    expect(names).toEqual([
      "CommentThreads",
      "ReadOnlyCommentThreads",
      "DecisionDiscussion",
      "TaskDiscussionMark",
      "TaskDiscussionSummaries",
      "useDecisionNoteSender",
      // The card for what needs you: own words go to who asked, about a decision or a ticket.
      "useSubjectNoteSender",
      // The Decisions panel's outcome notice (C35), through the same door as its note sender.
      "useDecisionOutcomeSender",
      // The Action Board list's talk column and Needs you: read-only summaries and seen state.
      "useTaskDiscussionSummaryMap",
      "useTaskDiscussionUnread",
      // Nerve Center page comments (iteration 6, A4) and voice/mention controls through the same door.
      "canSend",
      "sendComment",
      "resolveCommentRecipients",
      "allTargetsOf",
      "CommentRecipientPicker",
      "DiscussionBox",
      "DiscussionEntries",
      "saveComment",
      "useDiscussionDraft",
      "useCommentMentions",
      "mentionTargetsOf",
      "FileChangeLog",
      "FileCommentPanel",
      "FileOwnerChip",
      "FileOwnershipBar",
      "formatOwnerDisplay",
      "HUMAN_OWNER_DEFAULT",
      "resolveOwnerTarget",
      "useFileComments",
      "useFileOwnership",
      "blockForLine",
      "blockPlacement",
      "selectionPlacement",
      "sourceLines",
      "threadInBlock",
      // What is spoken into an empty box shows there while it is heard.
      "captureIntoEmpty",
      "useCommentVoice",
      "CommentMic",
      "useRuntimeCommentsPort",
      // A ticket keeps a comment being written when its last view closes.
      "CommentPanelStateProvider",
      // A ticket's or decision's thread, with its button and last comment, wherever it is named.
      "SubjectThread",
      "type CommentMentionControl",
      "type CommentRange",
      "type CommentSubjectInput",
      "type CommentThreadsProps",
      "type FileCommentFocus",
      "type FileCommentMark",
      "type FileCommentsState",
      "type FileOwnershipController",
      "type SourceBlock",
    ]);
    expect(host).not.toMatch(/export\s*\*\s*from\s*["'][^"']*comments/);
    const actionBoard = readdirSync(join(ROOT, "src/ui/extensions/action-board"))
      .filter((entry) => /\.(ts|tsx)$/.test(entry))
      .filter((entry) => /@\/ui\/features|@\/ports\/comments|features\/comments/.test(read(`src/ui/extensions/action-board/${entry}`)));
    expect(actionBoard).toEqual([]);
  });

  it("gets delivery from the extension host as one named hook, and imports no host itself", () => {
    const host = read("src/ui/extensions/host.ts");
    const fromDelivery = [
      ...host.matchAll(/export\s*(\*|\{[^}]*\})\s*from\s*["']@\/stores\/extensions\/commentDelivery["']/g),
    ];
    expect(fromDelivery.map((match) => match[1].replace(/[{}\s]/g, ""))).toEqual(["useProjectCommentDelivery"]);
    // Core comments code reads a CommentDelivery; it never builds one.
    const offenders = coreFiles({ tests: true })
      .filter((file) => file !== "src/ui/features/comments/commentsBoundary.test.ts")
      .filter((file) =>
        /from\s+["']@\/stores\/extensions|registerManifestPlugins|ProjectIntegrationPort/.test(read(file)),
      );
    expect(offenders).toEqual([]);
  });

  it("draws author avatars only through the design-layer identicon primitive, never a plugin door", () => {
    const drawing = coreFiles()
      .filter((file) => file.startsWith("src/ui/features/comments/"))
      .filter((file) => /\bIdenticon\b/.test(read(file)));
    expect(drawing.length).toBeGreaterThan(0);
    for (const file of drawing) {
      expect(read(file)).toMatch(
        /import\s*\{[^}]*\bIdenticon\b[^}]*\}\s*from\s*["']@\/ui\/design\/primitives["']/,
      );
    }
  });

  it("names wire fields only in the runtime adapter", () => {
    const offenders = coreFiles()
      .filter((file) => file !== ADAPTER && file !== ENTRIES)
      .filter((file) => WIRE_FIELD.test(read(file)));
    expect(offenders).toEqual([]);
    expect(WIRE_FIELD.test(read(ADAPTER))).toBe(true);
    const adapter = read(ADAPTER) + read(ENTRIES);
    expect(ADAPTER_PROVENANCE_FIELDS.filter((name) => !new RegExp(`\\b${name}\\b`).test(adapter))).toEqual(
      [],
    );
  });

  // Discussion.tsx and the parts below it draw what was said and the box to write in, for every surface.
  // A surface that draws its own looks different, and lacks names, files or voice sooner or later.
  it("is the only place that draws a comment or a box for one", () => {
    const surfaces = ["src/ui", "src/plugin", "plugins"].flatMap((root) =>
      [...walk(join(ROOT, root), false)].map((file) => relative(ROOT, file).split("\\").join("/")))
      .filter((file) => !file.startsWith("src/ui/features/comments/"));
    const found = (pattern: RegExp) => surfaces.filter((file) => pattern.test(read(file))).sort();
    // These keep their comments in a store of their own, not with the discussions. They go when that moves.
    const ownStore = [
      "plugins/lens.video/ui/RightRail.tsx",
      "src/ui/extensions/project-wiki/ProjectDocumentView.tsx",
      "src/ui/extensions/projects-dashboard/ProjectCodingPanelsSurface.tsx",
    ];
    expect(found(/<(?:p|div|span|strong)>\s*\{(?:entry|comment|reply|note)\.body\}|^\s*\{note\.body\}$/m)).toEqual(ownStore);
    // Saving goes through `saveComment`. These two write a line of their own accord, without a box.
    expect(found(/\.appendComment\(/)).toEqual([
      "src/ui/features/explorer/PdfFileViewer.tsx",
      "src/ui/features/mockups/designRun/DesignRunView.tsx",
    ]);
    expect(found(/\b(?:CommentComposer|CommentReplyLine|CommentCardEntry|CommentEntryRow)\b/)).toEqual([]);
  });
});

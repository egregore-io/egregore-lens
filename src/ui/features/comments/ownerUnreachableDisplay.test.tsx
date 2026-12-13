// @vitest-environment jsdom
// Coordinator 12-10 (T-981 display): the "owner isn't reachable" line never shows a raw id. The
// owner resolver names it, else "Unknown agent" with the id only on hover.
import { render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { CommentDeliveryNote } from "./CommentThreadParts";
import { ownerUnreachable, resolveCommentRecipients, sendComment } from "./sendComment";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";

afterEach(cleanup);

const entry = { id: "e1", alias: "TH-1#1", delivery: [] } as unknown as CommentEntryView;

it("an unknown owner reads 'Unknown agent' inline, its id only on hover", async () => {
  const delivery = {
    targets: [], ownerLinkId: null, ownerId: "a_s_gone123", projectManagerLinkId: null, unavailableReason: null,
    send: async () => ({ status: "accepted", providerId: "p", messageId: "m" }),
  } as unknown as CommentDelivery;
  const addressing = resolveCommentRecipients(delivery, "please look");
  const outcomes = await sendComment({ port: {} as never, delivery, entryId: "e1", addressing });
  render(<CommentDeliveryNote entry={entry} controls={{ outcomes } as never} />);
  const line = screen.getByText(`Not sent to Unknown agent: ${ownerUnreachable("Unknown agent")}`);
  expect(line.closest("[title]")?.getAttribute("title")).toBe("a_s_gone123");
  expect(document.body.textContent).not.toContain("a_s_gone123");
});

it("a known owner that is not live is named by its label, with no id anywhere", () => {
  const delivery = {
    targets: [{ linkId: "l1", label: "triage", state: "unavailable",
      recipient: { projectId: "p", kind: "nexus-agent", source: "gw", targetId: "a_s_triage" } }],
    ownerLinkId: "l1", ownerId: "a_s_triage", projectManagerLinkId: null, unavailableReason: null,
    send: async () => ({ status: "accepted", providerId: "p", messageId: "m" }),
  } as unknown as CommentDelivery;
  const { unreachable } = resolveCommentRecipients(delivery, "hi");
  expect(unreachable).toEqual([{ role: "owner", name: "triage", reason: ownerUnreachable("triage") }]);
});

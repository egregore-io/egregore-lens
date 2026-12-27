// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient, type CommentsPort } from "@/ports/comments/CommentsPort";
import { PageCommentBlockFrame, PageCommentsLayer, PageCommentsProvider } from "./PageComments";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";

function projectTarget(label: string): CommentDeliveryTarget {
  return {
    linkId: `link-${label.toLowerCase()}`,
    label,
    recipient: { projectId: "proj-lens", kind: "nexus-agent", source: GATEWAY, targetId: `a_${label.toLowerCase()}` },
    state: "online",
  };
}

function nexusTarget(label: string, memberKind: "agent" | "human"): CommentDeliveryTarget {
  const direct = {
    providerId: "lens.nexus",
    gatewayUrl: GATEWAY,
    agentId: `a_${label.toLowerCase()}`,
    node: null,
  };
  const recipient = directAgentRecipient(direct);
  return {
    linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]),
    label,
    recipient,
    direct,
    unlinked: true,
    memberKind,
    state: "online",
  };
}

describe("PageNoteReview two-section recipient & @-mention pickers", () => {
  it("keeps unassigned note at Choose recipient..., lists PM coordinator first under In this project, and enables 2-section @-mentions", async () => {
    const analyst = projectTarget("keeper");
    const coordinator = projectTarget("triage");
    const reviewer = nexusTarget("scout", "agent");
    const operator = nexusTarget("Host", "human");
    const path = "/tmp/proj-lens/reports/bus.md";
    const source = "# Report\n\nSummary body line.";
    const port = {
      listThreads: vi.fn().mockResolvedValue({ threads: [], olderThreads: null }),
      observeFile: vi.fn().mockResolvedValue({ projectId: "proj-lens", changed: false }),
      getFileOwner: vi.fn().mockResolvedValue({ path, storageKind: "record", source: "none", owner: null, projectId: "proj-lens" }),
      listFileUnsent: vi.fn().mockResolvedValue([]),
      subscribe: vi.fn(() => () => undefined),
    } as unknown as CommentsPort;
    const delivery: CommentDelivery = {
      targets: [analyst, coordinator],
      rosterTargets: [reviewer, operator],
      projectManagerLinkId: coordinator.linkId,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(),
    };

    render(
      <PageCommentsProvider
        pagePath={path}
        projectId="proj-lens"
        source={source}
        blocks={[{ id: "b1", kind: "markdown", range: { startLine: 3, endLine: 3 } }]}
        readRevision={async () => source}
        port={port}
        delivery={delivery}
      >
        <PageCommentsLayer>
          <PageCommentBlockFrame blockId="b1">
            <p>Summary body line.</p>
          </PageCommentBlockFrame>
        </PageCommentsLayer>
      </PageCommentsProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Comment here" }));
    const recipientBtn = await screen.findByRole("button", { name: "Recipient" });
    // No implicit PM auto-owner: starts at placeholder.
    expect(recipientBtn.textContent).toContain("Choose recipient…");

    fireEvent.click(recipientBtn);
    const projectGroup = await screen.findByRole("group", { name: "In this project" });
    const nexusGroup = screen.getByRole("group", { name: "Everyone on Nexus" });
    expect(
      within(projectGroup).getAllByRole("option").map((el) => el.querySelector(".lens-comments-mention-name")?.textContent),
    ).toEqual(["@triage", "@keeper"]);
    expect(
      within(nexusGroup).getAllByRole("option").map((el) => el.querySelector(".lens-comments-mention-name")?.textContent),
    ).toEqual(["@Host", "@scout"]);
    fireEvent.click(within(projectGroup).getAllByRole("option")[0]!);
    expect(recipientBtn.textContent).toContain("@triage");

    // Typing @ in the review note textarea opens the same 2-section @-mention popover.
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("Review note");
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "Check with @" } });
    const mentionList = await screen.findByRole("listbox", { name: "Mention an agent" });
    expect(within(mentionList).getByRole("group", { name: "In this project" })).toBeTruthy();
    expect(within(mentionList).getByRole("group", { name: "Everyone on Nexus" })).toBeTruthy();
    fireEvent.change(textarea, { target: { value: "@keeper check this" } });
    expect(recipientBtn.textContent).toContain("@triage");
    expect(await screen.findByText("Also @keeper")).toBeTruthy();
  });
});

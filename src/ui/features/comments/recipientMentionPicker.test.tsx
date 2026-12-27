// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient, fileOwnerRecipient, type CommentFileOwnershipView, type CommentsPort } from "@/ports/comments/CommentsPort";
import { CommentRecipientPicker } from "./CommentRecipientPicker";
import { useCommentMentions } from "./CommentMentions";
import { mentionTargetsOf } from "./recipientDecision";
import { useFileOwnership } from "./useFileOwnership";
import { reviewMentionCandidates } from "@/ui/features/explorer/review/reviewMentions";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";

function projectTarget(label: string, state: CommentDeliveryTarget["state"] = "online"): CommentDeliveryTarget {
  return {
    linkId: `link-${label.toLowerCase()}`,
    label,
    recipient: { projectId: "proj-lens", kind: "nexus-agent", source: GATEWAY, targetId: `a_${label.toLowerCase()}` },
    state,
  };
}

function nexusTarget(
  label: string,
  options: { node?: string | null; state?: CommentDeliveryTarget["state"]; memberKind?: "agent" | "human" } = {},
): CommentDeliveryTarget {
  const direct = {
    providerId: "lens.nexus",
    gatewayUrl: GATEWAY,
    agentId: `a_${label.toLowerCase().replace(/[^a-z0-9]/g, "_")}`,
    node: options.node ?? null,
  };
  const recipient = directAgentRecipient(direct);
  return {
    linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]),
    label,
    recipient,
    direct,
    unlinked: true,
    ...(options.memberKind ? { memberKind: options.memberKind } : {}),
    state: options.state ?? "online",
  };
}

describe("two-section searchable recipient picker", () => {
  it("groups In this project (PM first, then A-Z) before Everyone on Nexus (agents and humans A-Z) and searches across both", async () => {
    const analyst = projectTarget("keeper");
    const verifier = projectTarget("verifier");
    const coordinator = projectTarget("triage");
    const worker = projectTarget("Bot", "offline");
    const reviewer = nexusTarget("scout", { memberKind: "agent" });
    const operator = nexusTarget("Host", { memberKind: "human" });
    const reporter = nexusTarget("Voice@other-computer", { node: "other-computer", memberKind: "agent" });
    const onChange = vi.fn();

    render(
      <CommentRecipientPicker
        ariaLabel="Recipient"
        value=""
        localValue="local"
        targets={[analyst, verifier, coordinator, worker, reporter, reviewer, operator]}
        keyOf={(t) => t.linkId}
        pmLinkId={coordinator.linkId}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Recipient" });
    expect(trigger.textContent).toContain("Choose recipient…");
    fireEvent.click(trigger);

    const projectGroup = await screen.findByRole("group", { name: "In this project" });
    const nexusGroup = screen.getByRole("group", { name: "Everyone on Nexus" });

    const projectNames = within(projectGroup)
      .getAllByRole("option")
      .map((el) => el.querySelector(".lens-comments-mention-name")?.textContent);
    expect(projectNames).toEqual(["@triage", "@Bot", "@keeper", "@verifier"]);

    const nexusNames = within(nexusGroup)
      .getAllByRole("option")
      .map((el) => el.querySelector(".lens-comments-mention-name")?.textContent);
    expect(nexusNames).toEqual(["@Host", "@scout", "@Voice@other-computer"]);
    expect(within(nexusGroup).getByText("Human")).toBeTruthy();

    // Search finds a human or remote peer in Everyone on Nexus without limiting to the project.
    const search = screen.getByLabelText("Search recipients");
    fireEvent.change(search, { target: { value: "other-computer" } });
    expect(screen.queryByRole("group", { name: "In this project" })).toBeNull();
    const filtered = within(screen.getByRole("group", { name: "Everyone on Nexus" })).getAllByRole("option");
    expect(filtered.map((el) => el.querySelector(".lens-comments-mention-name")?.textContent)).toEqual(["@Voice@other-computer"]);

    fireEvent.change(search, { target: { value: "host" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Everyone on Nexus" })).getByRole("option"));
    expect(onChange).toHaveBeenCalledWith(operator.linkId);
  });
});

describe("two-section searchable @-mentions", () => {
  function MentionHarness({ delivery }: { delivery: CommentDelivery }) {
    const [value, setValue] = useState("");
    const ref = useRef<HTMLTextAreaElement>(null);
    const control = {
      candidates: mentionTargetsOf(delivery).map((row) => row.candidate),
      reachOf: () => ({ notified: true, reason: null }),
    };
    const mentions = useCommentMentions({ control, value, onChange: setValue, fieldRef: ref });
    return (
      <div>
        {mentions.list(
          <textarea
            ref={ref}
            aria-label="Note"
            value={value}
            {...mentions.fieldProps}
            onKeyDown={(e) => {
              mentions.handleKeyDown(e);
            }}
            onChange={(e) => {
              setValue(e.target.value);
              mentions.handleChange(e);
            }}
          />,
        )}
      </div>
    );
  }

  it("renders In this project (PM first via displayProjectManagerLinkId) and Everyone on Nexus (including humans) and supports substring search", async () => {
    const analyst = projectTarget("keeper");
    const coordinator = projectTarget("triage");
    const operator = nexusTarget("Host", { memberKind: "human" });
    const reporter = nexusTarget("Voice@other-computer", { node: "other-computer", memberKind: "agent" });
    const delivery: CommentDelivery = {
      targets: [analyst, coordinator],
      rosterTargets: [reporter, operator],
      projectManagerLinkId: null,
      displayProjectManagerLinkId: coordinator.linkId,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(),
    };

    render(<MentionHarness delivery={delivery} />);
    const field = screen.getByLabelText<HTMLTextAreaElement>("Note");
    fireEvent.change(field, { target: { value: "@" } });
    field.setSelectionRange(1, 1);
    fireEvent.change(field, { target: { value: "@" } });

    const projectGroup = await screen.findByRole("group", { name: "In this project" });
    const nexusGroup = screen.getByRole("group", { name: "Everyone on Nexus" });
    expect(
      within(projectGroup).getAllByRole("option").map((el) => el.querySelector(".lens-comments-mention-name")?.textContent),
    ).toEqual(["triage", "keeper"]);
    expect(
      within(nexusGroup).getAllByRole("option").map((el) => el.querySelector(".lens-comments-mention-name")?.textContent),
    ).toEqual(["Host", "Voice@other-computer"]);

    // Substring search finds remote peer in Everyone on Nexus and inserts @mention.
    fireEvent.change(field, { target: { value: "@other-computer" } });
    field.setSelectionRange(15, 15);
    fireEvent.change(field, { target: { value: "@other-computer" } });
    const hit = within(screen.getByRole("group", { name: "Everyone on Nexus" })).getByRole("option");
    fireEvent.click(hit);
    expect(field.value).toBe("@Voice@other-computer ");

    // Empty state never claims only linked agents exist.
    fireEvent.change(field, { target: { value: "@zzzzz" } });
    field.setSelectionRange(6, 6);
    fireEvent.change(field, { target: { value: "@zzzzz" } });
    expect(await screen.findByText("No matching people or agents on Nexus")).toBeTruthy();
  });

  it("reviewMentionCandidates groups project targets (PM first) before Everyone on Nexus", () => {
    const analyst = projectTarget("keeper");
    const coordinator = projectTarget("triage");
    const operator = nexusTarget("Host", { memberKind: "human" });
    const reviewer = nexusTarget("scout", { memberKind: "agent" });
    const out = reviewMentionCandidates([analyst, reviewer, coordinator, operator], coordinator.linkId);
    expect(out.map((c) => [c.label, c.section, c.pm])).toEqual([
      ["triage", "project", true],
      ["keeper", "project", false],
      ["Host", "nexus", false],
      ["scout", "nexus", false],
    ]);
  });
});

const EMPTY_MARKS: never[] = [];

describe("Bug 2 regression: direct file owner never wipes out project-linked agents", () => {
  it("keeps project-linked agents (including coordinator) in ownerDelivery.targets alongside an unlinked direct owner", async () => {
    const coordinator = projectTarget("triage");
    const analyst = projectTarget("keeper");
    const reviewerDirect = { providerId: "lens.nexus", gatewayUrl: GATEWAY, agentId: "a_scout", node: null };
    const reviewer: CommentDeliveryTarget = {
      linkId: "direct-scout",
      label: "scout",
      state: "online",
      direct: reviewerDirect,
      unlinked: true,
      recipient: fileOwnerRecipient(reviewerDirect),
    };
    const operator = nexusTarget("Host", { memberKind: "human" });
    const ownership: CommentFileOwnershipView = {
      path: "/tmp/proj-lens/reports/r.md",
      storageKind: "record",
      source: "record",
      projectId: "proj-lens",
      owner: { kind: "agent", id: "scout", label: "scout", direct: reviewerDirect, recipient: null },
    };
    const port = {
      getFileOwner: vi.fn().mockResolvedValue(ownership),
      listFileUnsent: vi.fn().mockResolvedValue([]),
    } as unknown as CommentsPort;
    const delivery: CommentDelivery = {
      targets: [analyst, coordinator],
      rosterTargets: [reviewer, operator],
      projectManagerLinkId: coordinator.linkId,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(),
    };
    const captured: { current: CommentDelivery | null } = { current: null };

    function Probe() {
      const ctrl = useFileOwnership({ port, path: ownership.path, marks: EMPTY_MARKS, delivery });
      captured.current = ctrl.ownerDelivery;
      return null;
    }

    render(<Probe />);
    await waitFor(() => expect(captured.current?.ownerLinkId).toBe(reviewer.linkId));
    expect(captured.current?.projectManagerLinkId).toBeNull();
    expect(captured.current?.displayProjectManagerLinkId).toBe(coordinator.linkId);
    expect(captured.current?.targets.map((t) => t.label)).toEqual(["keeper", "triage"]);
    expect(captured.current?.rosterTargets?.map((t) => t.label)).toEqual(["scout", "Host"]);
  });

  it("never matches a handle-only agent owner against a human Nexus roster member", async () => {
    const coordinator = projectTarget("triage");
    const operator = nexusTarget("Host", { memberKind: "human" });
    const ownership: CommentFileOwnershipView = {
      path: "/tmp/proj-lens/reports/host-author.md",
      storageKind: "record",
      source: "page_author",
      projectId: "proj-lens",
      owner: { kind: "agent", id: "Host", label: "Host", recipient: null },
    };
    const port = {
      getFileOwner: vi.fn().mockResolvedValue(ownership),
      listFileUnsent: vi.fn().mockResolvedValue([]),
    } as unknown as CommentsPort;
    const delivery: CommentDelivery = {
      targets: [coordinator],
      rosterTargets: [operator],
      projectManagerLinkId: coordinator.linkId,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(),
    };
    const captured: { ownerLinkId: string | null | undefined; ownerTargetLabel: string | null } = {
      ownerLinkId: undefined,
      ownerTargetLabel: null,
    };

    function Probe() {
      const ctrl = useFileOwnership({ port, path: ownership.path, marks: EMPTY_MARKS, delivery });
      captured.ownerLinkId = ctrl.ownerDelivery?.ownerLinkId;
      captured.ownerTargetLabel = ctrl.ownerTarget?.label ?? null;
      return null;
    }

    render(<Probe />);
    await waitFor(() => expect(port.getFileOwner).toHaveBeenCalledTimes(1));
    expect(captured.ownerTargetLabel).toBeNull();
    expect(captured.ownerLinkId).toBeNull();
  });
});

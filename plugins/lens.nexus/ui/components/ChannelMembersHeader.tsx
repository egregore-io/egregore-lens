import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Hash, UserPlus, Users } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/design/primitives/overlays";
import { useSurfaceHeader, type SurfaceHeaderDeclaration, type SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";
import { useNexusSnapshot } from "../hooks";
import { Identicon } from "../identicon";
import { isHumanKind, visibleMembers, type NexusMember, type NexusThread } from "../model";
import type { SurfaceHeaderControls, SurfaceRenderProps } from "../plugin-api";
import { classifySideChatBinding, exactThreadParamsAgree, NEXUS_CONVERSATION_RESOLVER_ID } from "../exactAgentSideChat";
import { membershipThread, type ChannelMembershipSource } from "../store";
import type { NexusUi } from "../runtime";
import { NewChannelModal } from "./NewChannelModal";

type MemberAction = { mode: "add-members" } | { mode: "remove-members"; name: string };
type MemberDialog = MemberAction & { returnFocusTo: HTMLElement | null };

function membersItem(thread: NexusThread, openDialog: (dialog: MemberDialog) => void): SurfaceHeaderItem {
  const { members, lastAt } = thread;
  const count = members.length;
  const shown = members.slice(0, 3);
  const more = count - shown.length;
  const recentlyActive = lastAt !== null && Date.now() - lastAt < 86_400_000;
  const select = (action: MemberAction) => (event: Event) => {
    // Each portaled submenu names its trigger. Follow that chain to the
    // persistent Members or More button before selection unmounts the menus.
    let opener = event.target instanceof HTMLElement ? event.target : null;
    let menu = opener?.closest('[role="menu"]');
    while (menu) {
      opener = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
      menu = opener?.closest('[role="menu"]');
    }
    openDialog({ ...action, returnFocusTo: opener });
  };
  const menuContent = (
    <>
      <DropdownMenuLabel>{count === 1 ? "1 member" : `${count} members`}</DropdownMenuLabel>
      {members.map((name) => (
        <DropdownMenuItem key={name} className="nxw-hdr-member" aria-label={`Remove ${name}`}
          onSelect={select({ mode: "remove-members", name })}>
          <Identicon name={name} className="nxw-hdr-avatar" />
          <span className="nxw-hdr-member-name">{name}</span>
          <span className="nxw-hdr-member-remove" aria-hidden="true">Remove</span>
        </DropdownMenuItem>
      ))}
      {count > 0 ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem onSelect={select({ mode: "add-members" })}>
        <UserPlus aria-hidden="true" className="nxw-hdr-members-glyph" />
        Add member
      </DropdownMenuItem>
    </>
  );
  const content = (
    <div className="nxw-hdr-extras" data-nxw-extras>
      <span
        className={recentlyActive ? "nxw-hdr-status" : "nxw-hdr-status nxw-hdr-status-quiet"}
        role="img"
        aria-label={recentlyActive ? "Active in the last day" : "Quiet for a day or more"}
        title={recentlyActive ? "active" : "quiet"}
        data-nxw-active={recentlyActive ? "true" : "false"}
      />
      <span className="nxw-hdr-gap" aria-hidden="true" />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button className="nxw-hdr-members" type="button" aria-label={`Members (${count})`}
            title={members.join(", ") || "No members"} data-nxw-members>
            <span className="nxw-hdr-avatars" aria-hidden="true" data-nxw-avatars>
              {shown.map((name) => <Identicon key={name} name={name} className="nxw-hdr-avatar" />)}
              {more > 0 ? <span className="nxw-hdr-more">{`+${more}`}</span> : null}
            </span>
            <span className="nxw-hdr-count" aria-hidden="true" data-nxw-count>{count}</span>
            <Users aria-hidden="true" className="nxw-hdr-members-glyph" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="nxw-hdr-menu">{menuContent}</DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
  // B-130 / A-170: keep channel header quiet at rest (#channel only);
  // full member list and add/remove controls stay one step away in ⋯ and Brief.
  return { id: "members", label: "Members", fold: "always", content, menuContent };
}

/** The channel owns its membership dialog across row/menu transitions. */
type HeaderProps = Pick<SurfaceRenderProps, "params" | "chatBinding"> & {
  ui: NexusUi; target: string; framed: boolean;
  /** an item the enclosing frame adds (the silenced-banner dot). */
  extraItem?: SurfaceHeaderItem | null;
};

const noDeletedSubscription = () => () => undefined;
const noDeletedVersion = () => 0;

export function ChannelMembersHeader({ ui, target, params, chatBinding, framed, extraItem = null }: HeaderProps) {
  const snapshot = useNexusSnapshot(ui.store);
  useSyncExternalStore(
    ui.onDeletedThreadChange ?? noDeletedSubscription,
    ui.deletedThreadVersionSnapshot ?? noDeletedVersion,
    ui.deletedThreadVersionSnapshot ?? noDeletedVersion,
  );
  const binding = classifySideChatBinding(chatBinding);
  const agrees = binding.kind === "exact-thread" ? exactThreadParamsAgree(binding.identity, params)
    : binding.kind === "other" && (chatBinding?.resolverId !== NEXUS_CONVERSATION_RESOLVER_ID ||
        (chatBinding.target.mode === "thread" && chatBinding.target.target === target));
  const gatewayUrl = params.gatewayUrl === undefined ? snapshot.status?.gatewayUrl : params.gatewayUrl;
  const sourceEpoch = snapshot.sourceEpoch ?? 0;
  const explicitThreadId =
    typeof params.threadId === "string" && params.threadId.trim()
      ? params.threadId.trim()
      : binding.kind === "exact-thread" && binding.identity.threadId
        ? binding.identity.threadId
        : null;
  const baseSource = useMemo(
    () =>
      agrees && typeof gatewayUrl === "string" && gatewayUrl.trim()
        ? { gatewayUrl, sourceEpoch }
        : undefined,
    [agrees, gatewayUrl, sourceEpoch],
  );
  const currentThread = baseSource ? membershipThread(snapshot, target, baseSource) : undefined;
  const mountKey = `${baseSource?.gatewayUrl ?? ""}\0${target}\0${sourceEpoch}\0${explicitThreadId ?? ""}`;
  const capturedIncarnationRef = useRef<{ key: string; threadId: string | null } | null>(null);
  const observedThreadId = currentThread?.threadId?.trim() || null;
  if (!capturedIncarnationRef.current || capturedIncarnationRef.current.key !== mountKey) {
    capturedIncarnationRef.current = {
      key: mountKey,
      threadId: explicitThreadId ?? observedThreadId,
    };
  } else if (!capturedIncarnationRef.current.threadId && observedThreadId) {
    capturedIncarnationRef.current.threadId = observedThreadId;
  }
  const capturedThreadId = capturedIncarnationRef.current.threadId;
  const source = useMemo<ChannelMembershipSource | undefined>(
    () =>
      baseSource
        ? {
            ...baseSource,
            ...(capturedThreadId ? { threadId: capturedThreadId } : {}),
          }
        : undefined,
    [baseSource, capturedThreadId],
  );
  const incarnationDeleted = Boolean(
    source &&
      capturedThreadId &&
      ui.isThreadIncarnationDeleted?.(source.gatewayUrl, capturedThreadId),
  );
  const thread = !incarnationDeleted && source ? membershipThread(snapshot, target, source) : undefined;
  useEffect(() => {
    if (!snapshot.status) void ui.store.refresh();
  }, [snapshot.status, ui.store]);
  return (
    <ChannelHeaderContents
      key={JSON.stringify([
        target,
        source?.gatewayUrl,
        sourceEpoch,
        capturedThreadId ?? null,
        thread?.threadId ?? null,
        Boolean(thread),
      ])}
      ui={ui}
      target={target}
      framed={framed}
      extraItem={extraItem}
      thread={thread}
      source={source}
    />
  );
}

function ChannelHeaderContents({ ui, target, framed, extraItem, thread, source }: {
  ui: NexusUi; target: string; framed: boolean; extraItem: SurfaceHeaderItem | null;
  thread?: NexusThread; source?: ChannelMembershipSource;
}) {
  const [dialog, setDialog] = useState<MemberDialog | null>(null);
  const [roster, setRoster] = useState<{ dialog: MemberDialog; members: NexusMember[] } | null>(null);
  // A new opening needs its own read even when the Gateway and channel match.
  const registered = roster?.dialog === dialog ? roster.members : undefined;
  useEffect(() => {
    if (!dialog || !source) return;
    let active = true;
    void ui.channelRoster(source.gatewayUrl).then(rows => {
      if (!active) return;
      const members = visibleMembers(rows.map(member => ({
        ...member, agent: member.agent ?? (isHumanKind(member.kind) ? "human" : "other"),
      })));
      setRoster({ dialog, members });
    }, error => {
      if (active) {
        ui.ctx.fail("nexus.channel_roster", error);
        setDialog(null);
      }
    });
    return () => { active = false; };
  }, [dialog, source, ui]);
  const item = useMemo(() => thread ? membersItem(thread, setDialog) : null, [thread]);
  const decl = useMemo<SurfaceHeaderDeclaration>(() => ({
    identity: { mark: <Hash aria-hidden="true" />, title: target },
    items: [...(item ? [item] : []), ...(extraItem ? [extraItem] : [])],
    link: `#${target}`,
    phoneEdge: true,
  }), [extraItem, item, target]);
  useSurfaceHeader(framed ? decl : null);

  const removing = dialog?.mode === "remove-members";
  const members = removing && thread ? thread.members.map<NexusMember>((name) =>
    registered?.find((candidate) => candidate.name === name) ?? {
      agentId: `thread-member:${name}`, name, sessionId: "", agent: "human",
      role: null, presence: "offline", currentWork: null,
    },
  ) : registered ?? [];
  return (
    <>
      {framed ? null : item?.content}
      {thread && dialog ? (
        <NewChannelModal ui={ui} open onClose={() => setDialog(null)}
          members={members} rosterPending={!removing && !registered} mode={dialog.mode}
          threadName={target} membershipSource={source} existingMembers={thread.members}
          returnFocusTo={dialog.returnFocusTo} initialSelected={removing ? dialog.name : null} />
      ) : null}
    </>
  );
}

export function makeConversationHeaderRightControls(ui: NexusUi): SurfaceHeaderControls {
  return function ChannelRightControls({ active, pane }) {
    const { mode, target } = pane.params ?? {};
    return active && mode === "thread" && typeof target === "string" && target
      ? <ChannelMembersHeader key={target} ui={ui} target={target} params={pane.params!} chatBinding={pane.chatBinding} framed={false} />
      : null;
  };
}

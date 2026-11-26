import { useEffect, useMemo, useState } from "react";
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
import { visibleMembers, type NexusMember, type NexusThread } from "../model";
import type { SurfaceHeaderControls } from "../plugin-api";
import type { NexusUi } from "../runtime";
import { NewChannelModal } from "./NewChannelModal";

type MemberDialog = { mode: "add-members" } | { mode: "remove-members"; name: string };

function membersItem(thread: NexusThread, openDialog: (dialog: MemberDialog) => void): SurfaceHeaderItem {
  const { members, lastAt } = thread;
  const count = members.length;
  const shown = members.slice(0, 3);
  const more = count - shown.length;
  const recentlyActive = lastAt !== null && Date.now() - lastAt < 86_400_000;
  const menuContent = (
    <>
      <DropdownMenuLabel>{count === 1 ? "1 member" : `${count} members`}</DropdownMenuLabel>
      {members.map((name) => (
        <DropdownMenuItem key={name} className="nxw-hdr-member" aria-label={`Remove ${name}`}
          onSelect={() => openDialog({ mode: "remove-members", name })}>
          <Identicon name={name} className="nxw-hdr-avatar" />
          <span className="nxw-hdr-member-name">{name}</span>
          <span className="nxw-hdr-member-remove" aria-hidden="true">Remove</span>
        </DropdownMenuItem>
      ))}
      {count > 0 ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem onSelect={() => openDialog({ mode: "add-members" })}>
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
  return { id: "members", label: "Members", fold: 3, content, menuContent };
}

/** The channel owns its membership dialog across row/menu transitions. */
export function ChannelMembersHeader({ ui, target, framed }: { ui: NexusUi; target: string; framed: boolean }) {
  const snapshot = useNexusSnapshot(ui.store);
  const thread = snapshot.threads.find((candidate) => candidate.name === target);
  const [dialog, setDialog] = useState<MemberDialog | null>(null);
  useEffect(() => {
    if (!snapshot.status) void ui.store.refresh();
  }, [snapshot.status, ui.store]);
  useEffect(() => {
    if (!thread) setDialog(null);
  }, [thread]);
  const item = useMemo(() => thread ? membersItem(thread, setDialog) : null, [thread]);
  const decl = useMemo<SurfaceHeaderDeclaration>(() => ({
    identity: { mark: <Hash aria-hidden="true" />, title: target },
    items: item ? [item] : [],
    link: `#${target}`,
  }), [item, target]);
  useSurfaceHeader(framed ? decl : null);

  const registered = visibleMembers(snapshot.members);
  const removing = dialog?.mode === "remove-members";
  const members = removing && thread ? thread.members.map<NexusMember>((name) =>
    registered.find((candidate) => candidate.name === name) ?? {
      agentId: `thread-member:${name}`, name, sessionId: "", agent: "human",
      role: null, presence: "offline", currentWork: null,
    },
  ) : registered;
  return (
    <>
      {framed ? null : item?.content}
      {thread && dialog ? (
        <NewChannelModal ui={ui} open onClose={() => setDialog(null)}
          members={members} mode={dialog.mode} threadName={target} existingMembers={thread.members}
          initialSelected={removing ? dialog.name : null} />
      ) : null}
    </>
  );
}

export function makeConversationHeaderRightControls(ui: NexusUi): SurfaceHeaderControls {
  return function ChannelRightControls({ active, pane }) {
    const { mode, target } = pane.params ?? {};
    return active && mode === "thread" && typeof target === "string" && target
      ? <ChannelMembersHeader key={target} ui={ui} target={target} framed={false} />
      : null;
  };
}

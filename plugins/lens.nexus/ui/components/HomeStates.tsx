// Nexus home states: offline, signed out (read-only) and first
// conversation. Each is a solo page: title, one line, then Options.
import { useState, type ReactNode } from "react";
import {
  Activity,
  Inbox,
  KeyRound,
  Mail,
  MessagesSquare,
  Network,
  Plus,
  RefreshCw,
} from "lucide-react";
import type { NexusUi } from "../runtime";
import { NewAgentModal } from "./NewAgentModal";
import { DetailPage, ListRow, PageHeader, Panel } from "./kit";

export type HomeState = "offline" | "read-only" | "empty";

type Option = {
  icon: ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
};

function HomeStatePage({
  state,
  title,
  subtitle,
  options,
  children,
}: {
  state: HomeState;
  title: string;
  subtitle: string;
  options: readonly Option[];
  children?: ReactNode;
}) {
  return (
    <DetailPage width="solo" data-testid={`nexus-home-${state}`} data-state={state}>
      <PageHeader title={title} subtitle={subtitle} />
      <Panel title="Options">
        {options.map((option) => (
          <ListRow
            key={option.title}
            chevron
            leading={option.icon}
            title={option.title}
            disabled={option.disabled}
            onClick={option.onClick}
          />
        ))}
      </Panel>
      {children}
    </DetailPage>
  );
}

const icon = (Icon: typeof Plus) => <Icon size={17} aria-hidden="true" />;

/** Row 10: the Gateway cannot be reached. Saved conversations stay readable. */
export function OfflineHome({
  onCheckConnection,
  onSavedMessages,
  onTryAgain,
}: {
  onCheckConnection: () => void;
  onSavedMessages: () => void;
  onTryAgain: () => Promise<void>;
}) {
  const [trying, setTrying] = useState(false);
  return (
    <HomeStatePage
      state="offline"
      title="Nexus is offline"
      subtitle="Your previous conversations are available. New messages will wait for a connection."
      options={[
        { icon: icon(Activity), title: "Check connection", onClick: onCheckConnection },
        { icon: icon(Inbox), title: "Open saved messages", onClick: onSavedMessages },
        {
          icon: icon(RefreshCw),
          title: trying ? "Trying again…" : "Try again",
          disabled: trying,
          onClick: () => {
            setTrying(true);
            void onTryAgain().finally(() => setTrying(false));
          },
        },
      ]}
    />
  );
}

/** Row 11: connected, but this Lens has no Nexus sign-in to send with. */
export function ReadOnlyHome({
  onSignIn,
  onKeepReading,
}: {
  onSignIn: () => void;
  onKeepReading: () => void;
}) {
  return (
    <HomeStatePage
      state="read-only"
      title="Sign in to send messages"
      subtitle="You can read this workspace. Sign in to post replies and manage agents."
      options={[
        { icon: icon(KeyRound), title: "Sign in", onClick: onSignIn },
        { icon: icon(MessagesSquare), title: "Keep reading", onClick: onKeepReading },
      ]}
    />
  );
}

/** Row 12: connected to an empty Gateway (no agents, no channels). */
export function FirstConversationHome({
  ui,
  onNewChat,
  onConnectGateway,
  onAcceptInvite,
}: {
  ui: NexusUi;
  /** Opens the new-chat page. Left out, today's window opens here. */
  onNewChat?: () => void;
  onConnectGateway: () => void;
  onAcceptInvite: () => void;
}) {
  const [launch, setLaunch] = useState(false);
  return (
    <HomeStatePage
      state="empty"
      title="Your first conversation"
      subtitle="Start an agent or connect to a workspace you already use."
      options={[
        { icon: icon(Plus), title: "Launch an agent", onClick: onNewChat ?? (() => setLaunch(true)) },
        { icon: icon(Network), title: "Connect to a gateway", onClick: onConnectGateway },
        { icon: icon(Mail), title: "Accept an invite", onClick: onAcceptInvite },
      ]}
    >
      {launch ? (
        <NewAgentModal
          ui={ui}
          onClose={() => setLaunch(false)}
          onLaunched={(name, authority) => {
            setLaunch(false);
            if (authority) ui.openAgentSession(name, authority);
            else ui.openAgentSession(name);
          }}
        />
      ) : null}
    </HomeStatePage>
  );
}

/** Which home state applies, in priority order; null shows the dashboard. */
export function homeState({
  offline,
  connected,
  writeAuthenticated,
  keepReading,
  agents,
  channels,
  loading,
}: {
  offline: boolean;
  connected: boolean;
  writeAuthenticated: boolean;
  keepReading: boolean;
  agents: number;
  channels: number;
  loading: boolean;
}): HomeState | null {
  if (offline) return "offline";
  if (!connected) return null;
  if (!writeAuthenticated && !keepReading) return "read-only";
  if (!loading && agents === 0 && channels === 0) return "empty";
  return null;
}

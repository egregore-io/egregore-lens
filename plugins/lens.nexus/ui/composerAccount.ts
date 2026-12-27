import type { ChatUsageAccount, ChatTelemetryAddOnCapability } from "@/ui/workbench/contracts";
import { accountMeterLabel } from "./accountMeterLabel";
import { sameHarness } from "./accountSignIn";
import { isLivePresence, remoteNodeOf, type NexusRuntime } from "./model";
import { ACCOUNTS_CHANGED, createNexusManagerClient, type AccountView, type PluginBackend } from "./nexusManagerApi";

type LoginRow = Pick<NexusRuntime, "agentId" | "runtimeId" | "active" | "presence" | "stoppedAt" | "remote" | "node" | "accountLoginHandle">;

/** The login reported for exactly this session. A runtime watch names its session
 *  by Gateway, agent and runtime only, so a session here with the same ids can
 *  answer for one on another machine. There, only a row from that machine counts. */
export function reportedLogin(
  session: Readonly<{ remote: boolean; node?: string | null }>,
  watched: LoginRow | null | undefined,
  fleet: LoginRow | null | undefined,
): string | null {
  if (!session.remote) return watched?.accountLoginHandle ?? null;
  const node = remoteNodeOf({ node: session.node });
  const live = fleet?.active === true && fleet.stoppedAt == null && isLivePresence(fleet.presence);
  return node && live && remoteNodeOf(fleet) === node ? fleet.accountLoginHandle ?? null : null;
}

/** Which account a session runs on, for its usage popover. Only the login the
 *  runtime reports says that. The account it is set to use is a separate fact,
 *  never offered in its place. */
export function composerAccountSource(
  backend: PluginBackend,
  session: Readonly<{
    agentId: string;
    harness: string;
    accountLoginHandle?: string | null;
    /** On another machine: its accounts are not the ones listed here. */
    remote?: boolean;
  }>,
): NonNullable<ChatTelemetryAddOnCapability["subscribeAccountLabel"]> {
  const observed = session.accountLoginHandle?.trim() ?? "";
  const known: ChatUsageAccount = observed
    ? { label: `Running as ${observed}` }
    : { label: "Running account not reported", unreported: true };
  const client = createNexusManagerClient(backend);
  return (publish) => {
    let revision = 0;
    const reload = async () => {
      const request = ++revision;
      publish(known);
      if (session.remote) return;
      try {
        const { accounts, providerAvailable } = await client.listAccounts();
        if (request !== revision || !providerAvailable) return;
        publish(describe(accounts, session, observed, known));
      } catch {
        // The account list can be unavailable while the session's own report is fine.
      }
    };
    window.addEventListener(ACCOUNTS_CHANGED, reload);
    void reload();
    return () => {
      ++revision;
      window.removeEventListener(ACCOUNTS_CHANGED, reload);
    };
  };
}

function describe(
  accounts: readonly AccountView[],
  { agentId, harness }: { agentId: string; harness: string },
  observed: string,
  known: ChatUsageAccount,
): ChatUsageAccount {
  const roster = accounts.filter((a) => a.status !== "archived" && sameHarness(a.harness, harness));
  const bound = unique(roster.filter((a) => a.attachedIdentities.some((identity) => identity.agentId === agentId)));
  if (!observed) return bound ? { ...known, note: `Set to ${displayName(bound)}` } : known;
  const live = unique(roster.filter((a) => a.expectedHandle?.trim().toLowerCase() === observed.toLowerCase()));
  const running: ChatUsageAccount = { label: `Running as ${live ? displayName(live) : observed}` };
  if (!bound) return running;
  const expected = bound.expectedHandle?.trim();
  // Without the configured account's own login, the two cannot be compared.
  if (!expected) return { ...running, note: `Set to ${displayName(bound)}` };
  return expected.toLowerCase() === observed.toLowerCase()
    ? running
    : { ...running, warning: `Set to ${bound.label.trim() || expected}, running as ${live?.label.trim() || observed}` };
}

function unique(rows: AccountView[]): AccountView | undefined {
  return rows.length === 1 ? rows[0] : undefined;
}

function displayName(account: AccountView): string {
  const meter = accountMeterLabel(account, true);
  const raw = account.label.trim();
  return raw.endsWith(`(${meter})`) ? raw : meter;
}

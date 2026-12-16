import type { NexusConversationRow } from "./chatContract";

type Status = "sent" | "delivered" | "unconfirmed" | "failed";
type Receipt = { status?: string; messageId?: string | null; reason?: string };
type DisplayRow = NexusConversationRow & {
  outgoingStatus?: Status;
  outgoingReason?: string;
  outgoingRetryable?: boolean;
};
type Dispatch = (nonce: string, settle: (receipt: Receipt) => void) => Promise<void>;

type Post = {
  scope: string;
  nonce: string;
  after: string | null;
  row: DisplayRow;
  inFlight: boolean;
  observed: boolean;
  attempt: number;
  messageId: string | null;
  dispatch: Dispatch;
  isCurrent: () => boolean;
};

const stores = new WeakMap<object, ChannelOutgoingRows>();
export function channelOutgoingRows(owner: object): ChannelOutgoingRows {
  let store = stores.get(owner);
  if (!store) {
    store = new ChannelOutgoingRows();
    stores.set(owner, store);
  }
  return store;
}

// Renderer-only positions. They cannot become a history anchor, cache row, or
// delivery proof. The Gateway's own sender-correlated echo settles delivery.
class ChannelOutgoingRows {
  private readonly posts = new Map<string, Post>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  snapshot = () => this.version;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  start(scope: string, after: string | null, author: string, body: string, isCurrent: () => boolean, dispatch: Dispatch): Promise<void> {
    if (!isCurrent()) throw new Error("This channel's source changed; nothing was sent");
    // Set a hard bound without removing a pending row to make room in its own lane.
    if (this.posts.size >= 256) {
      const retire = [...this.posts.values()].find((post) => post.observed || !post.isCurrent());
      if (retire) this.posts.delete(retire.row.key);
      else throw new Error("Too many outgoing channel messages are still open");
    }
    const nonce = crypto.randomUUID();
    const row: DisplayRow = {
      key: `outgoing:${nonce}`, clientMessageId: nonce, author, authorKind: "human",
      sessionId: null, mine: true, when: Date.now(), body, outgoingStatus: "sent",
    };
    const post: Post = { scope, nonce, after, row, inFlight: false, observed: false, attempt: 0, messageId: null, isCurrent, dispatch };
    this.posts.set(row.key, post);
    return this.submit(post);
  }

  retry(scope: string, rowId: string, currentRows: readonly NexusConversationRow[]): void {
    const post = this.posts.get(rowId);
    if (post?.scope !== scope || !post.isCurrent() || post.inFlight ||
        post.row.outgoingStatus !== "failed" || this.echoOf(post, currentRows)) return;
    void this.submit(post).catch(() => {}); // The original lane no longer owns inline feedback.
  }

  dismiss(scope: string, rowId: string): boolean {
    const post = this.posts.get(rowId);
    if (
      post?.scope !== scope ||
      post.inFlight ||
      (post.row.outgoingStatus !== "failed" && post.row.outgoingStatus !== "unconfirmed")
    ) {
      return false;
    }
    this.posts.delete(rowId);
    this.publish();
    return true;
  }

  observe(scope: string, canonical: readonly NexusConversationRow[]): void {
    for (const post of this.posts.values()) {
      if (post.scope === scope && this.echoOf(post, canonical)) post.observed = true;
    }
  }

  rows(scope: string | null, canonical: readonly NexusConversationRow[]): readonly NexusConversationRow[] {
    if (!scope) return canonical;
    const posts = [...this.posts.values()].filter((post) => post.scope === scope);
    if (!posts.length) return canonical;
    const echoes = new Map(posts.map((post) => [post, this.echoOf(post, canonical)]));
    const consumed = new Set([...echoes.values()].filter(Boolean));
    const rows = canonical.filter((row) => !consumed.has(row));
    for (const post of posts) {
      const echo = echoes.get(post);
      // The overlay cannot resurrect a row an authoritative window removed.
      if (post.observed && !echo) continue;
      const row: DisplayRow = echo ? {
        ...post.row,
        messageId: echo.messageId,
        body: echo.body,
        replies: echo.replies,
        outgoingStatus: "delivered", outgoingReason: undefined, outgoingRetryable: false,
      } : post.row;
      const after = post.after === null ? -1 : rows.findIndex((candidate) => candidate.key === post.after);
      // Preserve the predecessor while it exists, including if it is another
      // local send. Only fall back to time if history no longer holds it.
      const next = after === -1 && post.after !== null ? rows.findIndex((candidate) => candidate.when > row.when) : after + 1;
      rows.splice(next < 0 ? rows.length : next, 0, row);
    }
    return rows;
  }

  private echoOf(post: Post, canonical: readonly NexusConversationRow[]) {
    return canonical.find((row) => row.mine && Boolean(row.messageId) && (
      row.clientMessageId === post.nonce || (post.messageId && row.messageId === post.messageId)
    ));
  }

  private async submit(post: Post): Promise<void> {
    const attempt = ++post.attempt;
    post.inFlight = true;
    post.row = { ...post.row, outgoingStatus: "sent", outgoingReason: undefined, outgoingRetryable: false };
    this.publish();
    let lostSource: Error | undefined;
    const settle = (receipt: Receipt) => {
      if (!post.inFlight || post.attempt !== attempt) return;
      post.inFlight = false;
      if (!post.isCurrent()) {
        // The original overlay is no longer on screen. Preserve the draft
        // through the composer's exact-viewer, revision-aware recovery path.
        if (!receipt.messageId) lostSource = new Error(receipt.status === "refused"
          ? receipt.reason || "Nexus refused the post"
          : "Couldn't confirm the post on the previous connection; check before resending");
        return;
      }
      if (typeof receipt.messageId === "string" && receipt.messageId) post.messageId = receipt.messageId;
      else {
        const refused = receipt.status === "refused";
        post.row = {
          ...post.row, outgoingStatus: refused ? "failed" : "unconfirmed",
          outgoingReason: receipt.reason || (refused ? "Nexus refused the post" : "Nexus has not confirmed the post"),
          outgoingRetryable: refused,
        };
      }
      this.publish();
    };
    try {
      await post.dispatch(post.nonce, settle);
    } catch {
      // A rejected renderer invocation cannot prove that the Gateway never sent it.
    }
    settle({});
    if (lostSource) throw lostSource;
  }

  private publish(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

---
date: 2026-05-31
status: draft
topic: Chat, sessions, streaming rows, and pact validation
---

# 03 - Chat And Session Migration

## Goal

Move chat from workspace-owned component behavior into a feature backed
by per-session stores and a stable `ChatPort`.

## Current Problem

Chat behavior is still concentrated around:

- `stores/session/sessions/runtime/SessionRuntimeProvider`,
- `CodexChatHistory`,
- rendering registries,
- session runner bridge events,
- pact hydration,
- sqlite event/cache code,
- tool/thought rendering helpers.

This makes streaming, hydration, and tool rows fight each other.

## Target Shape

```text
src/ports/ChatPort.ts

src/stores/session/sessions/
  sessionRegistry.ts
  sessionStore.ts
  SessionStoreProvider.tsx
  rowProjection.ts
  streamBuffer.ts
  toolProjection.ts
  thoughtProjection.ts
  pactValidation.ts

src/ui/features/chat/
  ChatSurface.tsx
  ChatTimeline.tsx
  ChatComposer.tsx
  ChatToolbar.tsx
  rows/
  controls/
```

## ChatPort

```ts
export type ChatPort = {
  readonly sessionId: string;
  readonly rows: ChatDisplayRow[];
  readonly status: ChatSessionStatus;
  readonly activeModel: ModelSelection | null;
  readonly activeProfileId: string | null;

  sendMessage(input: ChatInput): Promise<void>;
  cancelTurn(): Promise<void>;
  retryMessage(rowId: string): Promise<void>;
  editMessage(rowId: string, text: string): Promise<void>;
  setModel(model: ModelSelection): Promise<void>;
};
```

## Display Rows

Rows are UI projection records, not raw PACT nodes.

```ts
type ChatDisplayRow =
  | UserMessageRow
  | AssistantTextRow
  | AssistantThoughtRow
  | ToolGroupRow
  | ErrorRow;
```

Identity fields:

```ts
type RowIdentity = {
  displayId: string;
  streamId?: string;
  pactNodeId?: string;
  createdAt: number;
  committedAt?: number;
};
```

## Live Row Rule

While a turn is active, the UI row is the immediate display truth.
PACT validates it later.

That means:

- stream chunks update live display rows,
- pact ids attach after commit,
- historical hydration must not delete visible live rows,
- sqlite can cache shape/indexes but should not become content truth,
- cancelled uncommitted streams can be discarded cleanly.

## Stream Buffer

The stream buffer owns live chunk merging.

Rules:

- text chunks merge by `streamId`,
- merge only when the chunk belongs to the current contiguous assistant
  text row,
- tool chunks are display-only until complete enough to show,
- tool execution uses complete arguments, not partial chunks,
- thought chunks become thought rows, not normal assistant text.

## Tool Rows

Tool calls render as grouped rows.

Rules:

- collapsed by default,
- not expandable until useful content exists,
- stable display id from first tool event,
- pact id attaches later,
- result updates the same group,
- completed groups remain in history,
- hidden tool content should not stay in the DOM when collapsed.

## Thought Rows

Thought rows are separate display rows.

Rules:

- never merge thought text into normal assistant text,
- can collapse/open,
- opening/closing should be smooth but not bouncy,
- historical thought rows hydrate from committed runtime state when
  available.

## Migration Steps

1. Define `ChatPort` and row types.
2. Add a compatibility adapter over current workspace state.
3. Make `CodexChatHistory` render from port-shaped props.
4. Extract stream buffer from the session runtime provider.
5. Extract tool/thought projection.
6. Create one `SessionStore` per session.
7. Move chat components into `features/chat`.

Already done on the migration branch:

- the default chat surface mounts only `CodexChatHistory`,
- the old DOM `ChatHistory` path was deleted,
- the canvas chat experiment was deleted,
- the chat renderer setting was removed.
- the retained chat implementation moved under `src/ui/features/chat`.
- chat feature files are split into composer, rows, dock, and rendering
  shards instead of a flat surface directory.

## Validation Prompt

Use this prompt for every chat migration PR:

```text
can you go to egregore v2 and let me know what you think
```

Expected:

- model sees scaffolds,
- shell/file tools work,
- streamed text is incremental,
- tool rows stay visible,
- thought rows stay visible,
- no duplicate user messages,
- no duplicate assistant text,
- reload preserves order,
- pact ids attach after commit.

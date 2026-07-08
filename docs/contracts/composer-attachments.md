# Composer Attachments Contract - standard-contract spec

Status: RATIFIED (liv, 2026-07-04) - authored ellie - countersigned cara
Tracker row: C11 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Reference implementation of the pattern: /home/developer/Projects/egregore-lens/internal/design/header-contract.md

> **Tracker** · row C11 · stage: **🟦 QUEUED** · spec: ellie · build: ⏸ paused (percy overflow)
> 🟦 gate queued
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision - what owns this seam

Composer attachments are core chat-plane state. The attachment lifecycle is
owned by /home/developer/Projects/egregore-lens/src/ui/features/chat/attachments/useImageAttachment.ts;
the submit payload is owned by
/home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx;
the transport record is owned by
/home/developer/Projects/egregore-lens/src/ports/chat/ChatPort.ts.

Any UI that behaves as a chat/agent composer must either render the shared
`ComposerInput`/`Composer` path or consume the same attachment hook and submit
the same payload. A text-only `onSubmit(text)` path is not a chat attachment
composer unless it declares attachments unavailable and proves that no selected
attachment can be dropped.

This contract covers image attachments only, matching the current core hook.
It leaves future file/audio attachment kinds for later extension of the same
record.

## 0.a Addendum - surface/provider attachment capability

The shared composer chrome does not imply that the active conversation can
submit every attachment kind. Attachment availability is the intersection of:

1. model capability,
2. Lens runtime attachment storage capability, and
3. conversation surface/provider submit capability.

Core owns composer rendering and the draft attachment lifecycle. The active
`ChatContract` owns whether the current conversation may submit image
attachments through `addOns.attachments`.

Plugin conversations must declare attachment transport support generically
through the same `ChatContract` add-on. Core must not branch on plugin ids,
plugin resolver ids, or Nexus target shapes. A plugin that cannot submit
attachments must declare `addOns.attachments.available === false` with a
user-facing reason and must defensively reject attachment payloads in
`core.composer.submit`.

Nexus is the current text-only transport exception that still supports the
shared attachment core: it declares image support, receives
`ChatMediaAttachment` through the shared composer, and converts each attachment
into a note-and-link reference appended to the outgoing text body. This is a
`shared-hook-custom-submit` shape, not a daemon media schema. The shared
attachment resolver must keep full files in place when a durable readable path
exists, copy the full image only when needed, and always store a Lens-controlled
thumbnail path for message-tile rendering.

## 1. The derived record

```ts
type ComposerAttachmentKind = "image";

type ComposerAttachmentCapability = {
  kinds: readonly ComposerAttachmentKind[];
  accept: typeof SUPPORTED_IMAGE_ACCEPT;
  modelCanAttachImages: boolean | null;
  runtimeAvailable: boolean;
  surfaceAvailable: boolean;
  unavailableReason: string | null;
};

type ComposerAttachmentDraft = {
  attachments: readonly ComposerImageAttachment[];
  outgoingAttachments: readonly ChatMediaAttachment[];
  error: string | null;
  controls: {
    attachImageFile(file: File | null): Promise<void>;
    removeAttachment(id: string): void;
    clearAttachments(): void;
    handlePaste(event: ClipboardEvent<HTMLElement>): void;
    handleDrop(event: DragEvent<HTMLElement>): void;
    handleDragOver(event: DragEvent<HTMLElement>): void;
  };
};

type ComposerSubmitPayload = {
  text: string;
  attachments: readonly ChatMediaAttachment[];
  mode?: SendMode;
};

type ChatMediaAttachment = {
  path: string;
  media_kind: "image";
  mime_type?: string | null;
  label?: string | null;
  original_path?: string | null;
  copied_path?: string | null;
  thumb_path?: string | null;
};

type ComposerSurfaceAttachmentRecord = {
  surface: string;
  component: string;
  usesSharedAttachmentCore: boolean;
  submitShape:
    | "ComposerInput"
    | "Composer"
    | "shared-hook-custom-submit"
    | "declared-unavailable";
  clearsDraft: "after-success-only";
  preservesOnFailure: true;
};
```

Current record producers:

- /home/developer/Projects/egregore-lens/src/ui/features/chat/attachments/useImageAttachment.ts:34
  derives attachment capability, selected attachments, preview cleanup, and
  outgoing `ChatMediaAttachment` payloads.
- /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx:62
  owns the shared composer submit UI.
- /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx:164
  sends attachments on both custom and contract submit paths.
- /home/developer/Projects/egregore-lens/src/ports/chat/ChatPort.ts:73
  defines `ChatInput.attachments`.
- /home/developer/Projects/egregore-lens/src/stores/session/sessions/runtime/useSessionTurnActions.ts:424
  accepts attachments on send and
  /home/developer/Projects/egregore-lens/src/stores/session/sessions/runtime/useSessionTurnActions.ts:673
  drains queued attachments to the backend.

## 2. Derivation rules

Inputs:

1. Runtime model capability from
   /home/developer/Projects/egregore-lens/src/ui/features/chat/attachments/useImageAttachment.ts:174.
2. Runtime attachment storage from
   /home/developer/Projects/egregore-lens/src/ui/features/chat/attachments/useImageAttachment.ts:77.
3. Selected local draft attachments and preview URLs.
4. `ComposerInput` submit path and any custom `onSubmit` prop.
5. The chat port payload and pending-message queue.

Rules:

1. `useImageAttachment` is the only owner of image file accept rules,
   unsupported-format checks, compression, runtime write, preview URL creation,
   preview URL revocation, and outgoing attachment normalization.
2. `useImageAttachment` stores attachment paths using copy-on-need policy: a
   durable original file path remains the outgoing `path` and `original_path`;
   pasted, temporary, or pathless files are written into the Lens attachment
   store as `path` and `copied_path`. Every successful attachment records a
   Lens-controlled `thumb_path`.
3. `ComposerInput` must combine model/runtime capability with
   `ChatContract.addOns.attachments`. A supported model may still render an
   unavailable image attachment affordance when the active conversation
   transport cannot submit attachments.
4. `ComposerInput` must pass `outgoingAttachments` through every successful
   submit path. Current evidence: custom submit at
   /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx:182
   and contract submit at
   /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx:201.
5. `ComposerInput` clears draft text and attachments only after submit
   resolves. A rejected send keeps both the draft text and the selected
   attachments. Current evidence:
   /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.attachments.test.tsx:257.
6. Attachment-only messages are legal when the model/runtime can attach
   images. Current evidence:
   /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx:229.
7. Mid-turn queueing preserves attachments. The queue records attachment count
   at /home/developer/Projects/egregore-lens/src/stores/session/sessions/runtime/useSessionTurnActions.ts:440,
   stores attachments at
   /home/developer/Projects/egregore-lens/src/stores/session/sessions/runtime/useSessionTurnActions.ts:450,
   and drains them at
   /home/developer/Projects/egregore-lens/src/stores/session/sessions/runtime/useSessionTurnActions.ts:673.
8. A custom `onSubmit` supplied to `ComposerInput` must accept the second
   `attachments?: ChatMediaAttachment[]` argument. Current evidence:
   /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.tsx:76
   and the fixture at
   /home/developer/Projects/egregore-lens/src/ui/features/chat/composer/ComposerInput.attachments.test.tsx:361.
9. A composer-like surface that does not use `ComposerInput`, `Composer`, or
   `useImageAttachment` must be enumerated as `declared-unavailable` and must
   not render image attachment affordances. Current text-only evidence to audit:
   /home/developer/Projects/egregore-lens/src/ui/extensions/chat.tsx:21.
10. Dropping a selected attachment during submit, queueing, handoff, failure,
   or reload is illegal unless the user sees an explicit unsupported-attachment
   error from the same composer.
11. Nexus custom submitters keep daemon payloads text-only by appending
   attachment reference lines to the submitted body. The full-file path is the
   clickable/readable reference; `thumb_path` is display metadata for Lens
   message tiles.

## 3. Invariants (testable statements - each becomes a conformance test)

I1. Every chat/agent composer surface is enumerated into a
`ComposerSurfaceAttachmentRecord`.

I2. Every enumerated surface is either `ComposerInput`, `Composer`,
`shared-hook-custom-submit`, or `declared-unavailable`.

I3. Every `ComposerInput` custom `onSubmit` test proves the second
`attachments` argument is passed through.

I4. The default chat submit path sends `ChatInput.attachments` whenever
`outgoingAttachments.length > 0`.

I5. Attachment-only submit remains enabled for supported models and disabled
only when both text and attachments are empty or the capability is unavailable.

I6. Submit failure preserves draft text, attachment previews, and outgoing
attachment records.

I7. Successful submit clears draft text, revokes previews, and clears selected
attachments exactly once.

I8. Pending-message queue and drain preserve attachment arrays without
flattening them to text.

I9. Unsupported image format, unsupported model, or missing runtime surfaces a
visible composer error or user-action error before discarding any attachment.

I10. `ComposerInput` disables image attachment acceptance when
`contract.addOns.attachments.available === false`, even if the selected model
supports image attachments.

I11. A plugin chat surface that renders the shared composer but cannot submit
attachments declares `addOns.attachments.available === false` and rejects
attachment payloads defensively in `core.composer.submit`.

I12. Core composer code never branches on plugin id, resolver id, or provider
target shape to decide attachment support.

I13. Gate location: the surface-enumeration test lives beside the chat composer
tests and rejects new composer-like call sites that are not in the record.

I14. Shared image attachments default to referencing the original durable file
path, copy the full image only when no durable path exists, and always produce
a Lens-controlled thumbnail path.

I15. Nexus conversation submit is a shared-hook custom submitter: it declares
image support, accepts the shared attachment payload, and appends deterministic
attachment reference lines to the outgoing text.

I16. Nexus message rows that contain attachment reference metadata render the
stored thumbnail via the Lens thumbnail bridge while preserving the text body.

## 4. Silent-violation mode this kills

The known footgun is a new composer surface that looks like chat but implements
`onSubmit(text)` by hand. It can accept or appear to accept image content in
the surrounding UI and then silently send only text. The current
`ExtensionAssistantComposer` shape in
/home/developer/Projects/egregore-lens/src/ui/extensions/chat.tsx:21 is the
class to audit: it is text-only, while `ComposerInput` has already grown the
core attachment payload.

The killed bug class is "attachment selected, user presses send, image
vanishes." The contract requires either the shared attachment path, an
explicit unavailable declaration with no affordance, or a red conformance test.

The newer Nexus-specific bug class is "attachment selected, user presses send,
daemon receives text but no usable reference." The contract requires Nexus to
turn shared attachment payloads into durable body references and to render the
stored thumbnail back in the thread row.

## 5. Out of scope

- This contract does not add new attachment media kinds beyond image.
- This contract does not define the backend storage implementation for
  attachment files.
- This contract does not define multimodal model catalog semantics beyond the
  boolean image capability consumed by
  /home/developer/Projects/egregore-lens/src/ui/features/chat/attachments/useImageAttachment.ts:174.
- This contract does not require non-chat form inputs to support attachments.

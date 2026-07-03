import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AtSign,
  ArrowUp,
  Brain,
  ChevronDown,
  Glasses,
  Hash,
  Image as ImageIcon,
  Mic,
  Paperclip,
  Plus,
  Search,
  Slash,
  Square,
  Wrench,
  X,
} from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Input,
} from "@/ui/design/primitives";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  Textarea,
} from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type { ProviderUsageResult } from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { buildModelSearchIndex, selectModels } from "./modelPickerFilter";
import { useProviderPort } from "@/stores/ai/providers";
import { useChatPort } from "@/stores/session/sessions";
import { fireUserAction, surfaceUserActionError } from "@/stores/userActions";
import { useLensRuntime } from "@/runtime";
import type { ChatPort, ReasoningEffort } from "@/ports";
import type { ChatMediaAttachment } from "@/runtime/types/chat";

// Shared composer body. Two presentations:
//   - default: stacked — multi-line textarea + chrome row underneath. Used
//     by the docked Composer surface.
  //   - slim:    single-row pill — + | input | model · mic · send. Used by
  //     the floating chat overlay where vertical space is precious.

type ComposerAttachment = ChatMediaAttachment & {
  id: string;
  previewUrl?: string | null;
};

const SUPPORTED_IMAGE_ACCEPT =
  "image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif";
const SUPPORTED_IMAGE_TOOLTIP =
  "Attach an image (PNG, JPEG, WebP, or GIF)";
const MODEL_CANNOT_READ_IMAGES = "This model can't read images";
const SVG_UNSUPPORTED_MESSAGE =
  "SVG images can't be read by AI models. Attach a PNG or JPEG screenshot instead.";
const UNSUPPORTED_IMAGE_FORMAT_MESSAGE =
  "This image format can't be read by AI models. Attach a PNG or JPEG screenshot instead.";
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

// §8 (catalog plan): resolve the active model's attachment capability from the
// catalog so the composer can react to it. null = unknown (no model / not loaded).
function useActiveModelAttachment(): boolean | null {
  const chat = useChatPort();
  const providerPort = useProviderPort();
  const ref = activeProviderFromChat(chat);
  const [accepts, setAccepts] = useState<boolean | null>(null);
  useEffect(() => {
    if (!ref) {
      setAccepts(null);
      return;
    }
    let cancelled = false;
    providerPort
      .listProviders()
      .then((catalog) => {
        if (cancelled) return;
        const model = catalog.groups
          .flatMap((group) => group.models)
          .find((m) => m.id === ref);
        setAccepts(model ? Boolean(model.attachment) : null);
      })
      .catch(() => {
        if (!cancelled) setAccepts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [ref, providerPort]);
  return accepts;
}

export function ComposerInput({
  autoFocus = false,
  disabled = false,
  value,
  onChange,
  onSubmit,
  placeholder,
  slim = false,
  submitLabel = "Send",
}: {
  autoFocus?: boolean;
  disabled?: boolean;
  value?: string;
  onChange?: (value: string) => void;
  onSubmit?: (text: string) => void | Promise<void>;
  placeholder?: string;
  slim?: boolean;
  submitLabel?: string;
}) {
  const chat = useChatPort();
  const runtime = useLensRuntime();
  const { inFlight, ready } = chat;
  const modelAcceptsAttachments = useActiveModelAttachment();
  const canAttachImages = modelAcceptsAttachments === true;
  const attachTitle = "Add content";
  const controlled = value !== undefined;
  const [internalDraft, setInternalDraft] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const attachmentsRef = useRef<ComposerAttachment[]>([]);
  const draft = controlled ? value : internalDraft;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const setDraft = useCallback(
    (next: string) => {
      if (!controlled) setInternalDraft(next);
      onChange?.(next);
    },
    [controlled, onChange],
  );

  useEffect(() => {
    if (!autoFocus) return;
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }, [autoFocus]);

  useEffect(() => {
    const focusComposer = () => {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    };
    const setComposerDraft = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const text = event.detail?.text;
      if (typeof text !== "string") return;
      setDraft(text);
      window.requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;
        textarea.focus();
        textarea.setSelectionRange(text.length, text.length);
      });
    };
    window.addEventListener("lens:composer-focus", focusComposer);
    window.addEventListener("lens:composer-set-draft", setComposerDraft);
    return () => {
      window.removeEventListener("lens:composer-focus", focusComposer);
      window.removeEventListener("lens:composer-set-draft", setComposerDraft);
    };
  }, []);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach(revokeAttachmentPreview);
      attachmentsRef.current = [];
    };
  }, []);

  const handlePickImage = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleImageFileSelected = useCallback(
    (file: File | null) => {
      if (!file) return;
      if (!canAttachImages) {
        setAttachmentError(MODEL_CANNOT_READ_IMAGES);
        surfaceUnsupportedImageAttachment();
        return;
      }
      const formatError = unsupportedImageFormatMessage(file);
      if (formatError) {
        setAttachmentError(formatError);
        surfaceUnsupportedImageFormat(formatError);
        return;
      }
      const path = runtime.windows.getPathForFile(file);
      if (!path) {
        surfaceUserActionError(new Error("Could not resolve local file path."), {
          action: "attachment.pick",
          area: "composer",
          message: "Could not attach image.",
        });
        return;
      }
      const attachment = composerAttachmentFromPath(path, file);
      setAttachmentError(null);
      setAttachments((current) => [...current, attachment]);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [canAttachImages, runtime.windows],
  );

  const removeAttachment = useCallback((id: string) => {
    setAttachments((current) => {
      const removed = current.find((item) => item.id === id);
      if (removed) revokeAttachmentPreview(removed);
      return current.filter((item) => item.id !== id);
    });
  }, []);

  const submit = async () => {
    const text = draft.trim();
    const outgoingAttachments = attachments.map(stripComposerAttachment);
    traceComposer("submit", {
      hasText: Boolean(text),
      attachmentCount: outgoingAttachments.length,
      inFlight,
      ready,
      customSubmit: Boolean(onSubmit),
    });
    if (disabled) return;
    if (outgoingAttachments.length > 0 && !canAttachImages) {
      setAttachments([]);
      attachments.forEach(revokeAttachmentPreview);
      setAttachmentError(MODEL_CANNOT_READ_IMAGES);
      surfaceUnsupportedImageAttachment();
      return;
    }
    if (onSubmit) {
      if (!text) return;
      setDraft("");
      await onSubmit(text);
      return;
    }
    if (!text && outgoingAttachments.length === 0) {
      await chat.sendQueuedMessages();
      return;
    }
    setDraft("");
    setAttachments([]);
    setAttachmentError(null);
    attachments.forEach(revokeAttachmentPreview);
    await chat.sendMessage({
      text,
      ...(outgoingAttachments.length > 0
        ? { attachments: outgoingAttachments }
        : {}),
    });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const ph =
    placeholder ??
    (inFlight ? "Type to queue for after current turn…" : "Message Lens…");
  const hasAttachments = attachments.length > 0;
  const submitDisabled =
    disabled ||
    (onSubmit
      ? !draft.trim()
      : !ready || (!draft.trim() && !hasAttachments));

  const attachMenu = (
    <AttachmentMenu
      modelAcceptsAttachments={modelAcceptsAttachments}
      onPickImage={handlePickImage}
      title={attachTitle}
    />
  );

  const imageFileInput = (
    <input
      ref={fileInputRef}
      aria-label="Choose image attachment"
      accept={SUPPORTED_IMAGE_ACCEPT}
      className="lens-composer-file-input"
      onChange={(event) => {
        const file = event.currentTarget.files?.[0] ?? null;
        event.currentTarget.value = "";
        handleImageFileSelected(file);
      }}
      type="file"
    />
  );

  const attachmentPreview =
    attachments.length > 0 ? (
      <AttachmentPreview attachments={attachments} onRemove={removeAttachment} />
    ) : null;
  const attachmentErrorRow = attachmentError ? (
    <div className="lens-composer-attachment-error" role="alert">
      {attachmentError}
    </div>
  ) : null;

  const sendButton = !onSubmit && inFlight ? (
    <IconButton
      type="button"
      title="Stop the running turn"
      aria-label="Stop"
      variant="secondary"
      size="icon-sm"
      onClick={() => chat.stop()}
      className="lens-composer-action lens-composer-send"
    >
      <Square className="lens-composer-icon-sm" />
    </IconButton>
  ) : (
    <IconButton
      type="button"
      title={submitLabel}
      aria-label={submitLabel}
      variant="primary"
      size="icon-sm"
      onClick={submit}
      disabled={submitDisabled}
      className="lens-composer-action lens-composer-send"
    >
      <ArrowUp className="lens-composer-icon" />
    </IconButton>
  );

  if (slim) {
    return (
      <>
        {imageFileInput}
        {attachmentPreview}
        {attachmentErrorRow}
        <div className="lens-composer-slim-row u-row">
          {attachMenu}
          <Textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            placeholder={ph}
            disabled={disabled}
            className="lens-composer-slim-input"
          />
          <ModelChip />
          <ReasoningEffortSelect />
          <ChromeChip title="Visualize (coming soon)" disabled iconOnly>
            <Glasses className="lens-composer-icon" />
          </ChromeChip>
          <ChromeChip title="Voice (coming soon)" disabled iconOnly>
            <Mic className="lens-composer-icon" />
          </ChromeChip>
          {sendButton}
        </div>
      </>
    );
  }

  return (
    <>
      {imageFileInput}
      <Textarea
        ref={textareaRef}
        rows={2}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        placeholder={ph}
        disabled={disabled}
        className="lens-composer-input"
      />
      {attachmentPreview}
      {attachmentErrorRow}
      <div className="lens-composer-chrome u-row">
        {attachMenu}
        <ModelChip />
        <div className="u-flex-1" />
        <UsageRing />
        <ReasoningEffortSelect />
        <span className="lens-composer-send-slot">{sendButton}</span>
      </div>
    </>
  );
}

function traceComposer(message: string, details?: Record<string, unknown>) {
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("composer", message, details);
}

function ChromeChip({
  children,
  title,
  disabled,
  iconOnly,
  onClick,
}: {
  children: React.ReactNode;
  title: string;
  disabled?: boolean;
  iconOnly?: boolean;
  onClick?: () => void;
}) {
  return (
    <Button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      variant="ghost"
      size={iconOnly ? "icon-sm" : "sm"}
      className="lens-composer-control lens-composer-chip"
      data-icon-only={iconOnly ? "true" : "false"}
    >
      {children}
    </Button>
  );
}

function AttachmentMenu({
  modelAcceptsAttachments,
  onPickImage,
  title,
}: {
  modelAcceptsAttachments: boolean | null;
  onPickImage: () => void | Promise<void>;
  title: string;
}) {
  const attachmentNote =
    modelAcceptsAttachments === false
      ? MODEL_CANNOT_READ_IMAGES
      : modelAcceptsAttachments === null
        ? "Attachment support unknown"
        : "PNG, JPEG, WebP, or GIF";
  const attachmentTitle =
    modelAcceptsAttachments === false
      ? MODEL_CANNOT_READ_IMAGES
      : modelAcceptsAttachments === null
        ? "Attachment support unknown"
        : SUPPORTED_IMAGE_TOOLTIP;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title={attachmentTitle || title}
          aria-label="Add content"
          variant="ghost"
          size="icon-sm"
          className="lens-composer-control lens-composer-chip"
          data-icon-only="true"
        >
          <Plus className="lens-composer-icon" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="lens-composer-attach-menu">
        <DropdownMenuLabel>Insert into message</DropdownMenuLabel>
        <DropdownMenuItem
          aria-label="Add attachment"
          onSelect={() => {
            void onPickImage();
          }}
        >
          <ImageIcon className="lens-composer-menu-icon" />
          <span className="lens-composer-menu-copy">
            <span>Add attachment</span>
            <span>{attachmentNote}</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>
          <AtSign className="lens-composer-menu-icon" />
          <span className="lens-composer-menu-copy">
            <span>Insert @ mention</span>
            <span>Coming soon</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled>
          <Hash className="lens-composer-menu-icon" />
          <span className="lens-composer-menu-copy">
            <span>Insert # session</span>
            <span>Coming soon</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled>
          <Slash className="lens-composer-menu-icon" />
          <span className="lens-composer-menu-copy">
            <span>Insert / command</span>
            <span>Coming soon</span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AttachmentPreview({
  attachments,
  onRemove,
}: {
  attachments: ComposerAttachment[];
  onRemove: (id: string) => void;
}) {
  return (
    <div className="lens-composer-attachments" aria-label="Attached images">
      {attachments.map((attachment) => (
        <span className="lens-composer-attachment-chip" key={attachment.id}>
          {attachment.previewUrl ? (
            <img
              alt=""
              className="lens-composer-attachment-thumb"
              src={attachment.previewUrl}
            />
          ) : (
            <ImageIcon className="lens-composer-icon-sm" />
          )}
          <span className="lens-composer-attachment-label">
            {attachment.label ?? attachment.path}
          </span>
          <button
            aria-label={`Remove ${attachment.label ?? attachment.path}`}
            className="lens-composer-attachment-remove"
            onClick={() => onRemove(attachment.id)}
            title="Remove attachment"
            type="button"
          >
            <X className="lens-composer-icon-sm" />
          </button>
        </span>
      ))}
    </div>
  );
}

function composerAttachmentFromPath(path: string, file?: File): ComposerAttachment {
  const label = fileNameFromPath(path);
  return {
    id: `attachment-${crypto.randomUUID()}`,
    label,
    media_kind: "image",
    mime_type: file?.type || imageMimeTypeFromPath(path),
    path,
    previewUrl: previewUrlFromFile(file),
  };
}

function stripComposerAttachment(
  attachment: ComposerAttachment,
): ChatMediaAttachment {
  return {
    label: attachment.label,
    media_kind: "image",
    mime_type: attachment.mime_type,
    path: attachment.path,
  };
}

function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).pop() ?? path;
}

function imageMimeTypeFromPath(path: string): string | null {
  const ext = fileNameFromPath(path).split(".").pop()?.toLowerCase();
  if (!ext) return null;
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  return null;
}

function unsupportedImageFormatMessage(file: File): string | null {
  const name = file.name || "";
  const mimeType = file.type?.toLowerCase() ?? "";
  const ext = fileNameFromPath(name).split(".").pop()?.toLowerCase() ?? "";
  if (mimeType === "image/svg+xml" || ext === "svg") {
    return SVG_UNSUPPORTED_MESSAGE;
  }
  if (mimeType && !SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    return UNSUPPORTED_IMAGE_FORMAT_MESSAGE;
  }
  if (!mimeType && ext && imageMimeTypeFromPath(name) === null) {
    return UNSUPPORTED_IMAGE_FORMAT_MESSAGE;
  }
  return null;
}

function previewUrlFromFile(file?: File): string | null {
  if (!file || typeof URL === "undefined" || !URL.createObjectURL) return null;
  try {
    return URL.createObjectURL(file);
  } catch {
    return null;
  }
}

function revokeAttachmentPreview(attachment: ComposerAttachment): void {
  const url = attachment.previewUrl;
  if (!url?.startsWith("blob:")) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Preview cleanup should never block send/remove.
  }
}

function surfaceUnsupportedImageAttachment(): void {
  surfaceUserActionError(new Error(""), {
    action: "attachment.unsupported",
    area: "composer",
    message: "This model doesn't support images",
  });
}

function surfaceUnsupportedImageFormat(message: string): void {
  surfaceUserActionError(new Error(message), {
    action: "attachment.unsupported-format",
    area: "composer",
    message,
  });
}

function activeProviderFromChat(
  chat: Pick<ChatPort, "activeModel" | "activeProfile">,
): string | null {
  return chat.activeModel?.provider ?? chat.activeProfile?.bundle.provider ?? null;
}

// At most this many model rows render at once. The models.dev catalog is ~5k
// offerings across ~150 providers; mounting them all in a Radix menu (no
// virtualization) is what made picker search janky. Users narrow by typing.
const MODEL_RESULT_CAP = 50;

// Composer model pill. Profiles stay in the header/settings; this only
// swaps the provider/model used by the current chat profile.
function ModelChip() {
  const chat = useChatPort();
  const providerPort = useProviderPort();
  const { activeModel, activeProfile, inFlight } = chat;
  // Session-local model (Zustand cache) wins; falls back to the profile's model.
  const provider = activeProviderFromChat({ activeModel, activeProfile });
  const reasoningEffort = activeModel?.reasoningEffort ?? "auto";
  const label = provider ? formatModelLabel(provider) : "—";
  const [groups, setGroups] = useState<ProviderGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");

  const refreshModels = async () => {
    setLoading(true);
    try {
      const result = await providerPort.listProviders();
      setGroups(result.groups);
    } catch (error) {
      console.warn("[models] failed to load provider catalog", error);
      setGroups([]);
    } finally {
      setLoading(false);
    }
  };

  // Filter against the DEFERRED query so the text input stays responsive while
  // React re-renders the result list off the typing path.
  const deferredQuery = useDeferredValue(query);
  const normalizedQuery = deferredQuery.trim().toLowerCase();

  // Precompute search keys once per catalog load; filter + cap on each keystroke.
  // See modelPickerFilter — the cap is what keeps the picker fast (the full
  // ~5k-offering catalog never mounts at once).
  const searchIndex = useMemo(() => buildModelSearchIndex(groups), [groups]);
  const { filteredGroups, totalMatches, shownMatches } = useMemo(
    () => selectModels(searchIndex, normalizedQuery, MODEL_RESULT_CAP),
    [searchIndex, normalizedQuery],
  );

  const hasModels = groups.some((group) => group.models.length > 0);
  const hasMatchingModels = totalMatches > 0;

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void refreshModels();
        else setQuery("");
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title={
            provider
              ? `Running ${provider}. Click to switch model.`
              : "No model selected. Click to pick one."
          }
          variant="ghost"
          size="sm"
          className="lens-composer-control lens-composer-chip"
        >
          {provider ? (
            <ProviderLogo providerKey={provider} size={14} />
          ) : (
            <span aria-hidden>◆</span>
          )}
          <span>{label}</span>
          <ChevronDown className="lens-composer-icon-sm u-shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="lens-composer-model-menu"
      >
        <div
          className="lens-composer-model-search u-relative"
          onKeyDown={(event) => {
            if (event.key !== "Escape") event.stopPropagation();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <Search className="lens-composer-icon lens-composer-model-search-icon" />
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models"
            className="lens-composer-model-search-input"
          />
          {query && (
            <IconButton
              type="button"
              aria-label="Clear model search"
              title="Clear"
              variant="ghost"
              size="icon-xs"
              onClick={() => setQuery("")}
              className="lens-composer-model-search-clear"
            >
              ×
            </IconButton>
          )}
        </div>
        {loading && <DropdownMenuItem disabled>Loading models...</DropdownMenuItem>}
        {!loading && !hasModels && (
          <DropdownMenuItem disabled>No models available</DropdownMenuItem>
        )}
        {!loading && hasModels && !hasMatchingModels && (
          <DropdownMenuItem disabled>No matching models</DropdownMenuItem>
        )}
        {!loading && hasMatchingModels && (
          <>
          <div className="lens-composer-model-list u-scroll-y">
            {filteredGroups.map((group, groupIndex) => {
              if (group.models.length === 0) return null;
              return (
                <div key={group.provider}>
                  {groupIndex > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuLabel className="lens-composer-model-group-label">
                    <ProviderLogo providerKey={group.provider} size={13} />
                    <span>{group.provider}</span>
                    {!group.available && (
                      <span className="lens-composer-model-group-note">(no key)</span>
                    )}
                  </DropdownMenuLabel>
                  {group.models.map((model) => (
                    <DropdownMenuCheckboxItem
                      key={model.id}
                      checked={model.id === provider}
                      disabled={inFlight || !group.available}
                      onCheckedChange={() => {
                        if (model.id !== provider) {
                          fireUserAction(
                            () =>
                              chat.setModel({
                                provider: model.id,
                                reasoningEffort,
                              }),
                            {
                              area: "composer",
                              action: "model.change",
                              details: {
                                provider: model.id,
                                reasoningEffort,
                              },
                              message: `Could not change model to ${model.label}.`,
                            },
                          );
                        }
                      }}
                    >
                      <span className="u-stack">
                        <span className="lens-composer-model-name u-truncate">{model.label}</span>
                        <span className="lens-composer-model-id u-truncate">
                          {model.id}
                        </span>
                        {(model.attachment || model.reasoning || model.tool_call) && (
                          <span className="lens-composer-model-id u-row">
                            {model.attachment && (
                              <Paperclip size={11} aria-label="Accepts image / file attachments" />
                            )}
                            {model.reasoning && <Brain size={11} aria-label="Reasoning model" />}
                            {model.tool_call && <Wrench size={11} aria-label="Supports tool calling" />}
                          </span>
                        )}
                      </span>
                    </DropdownMenuCheckboxItem>
                  ))}
                </div>
              );
            })}
          </div>
          {totalMatches > shownMatches && (
            <DropdownMenuItem disabled>
              Showing first {shownMatches} of {totalMatches} models. Type to narrow.
            </DropdownMenuItem>
          )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function formatModelLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}

// Real subscription utilization. Polls every 60s + on each turn
// (snapshot.episode change). Click opens a popover with the per-bucket
// breakdown. Last good result is cached per provider so transient backend
// unavailability doesn't make the button blink out.
function UsageRing() {
  const { activeProfile, snapshot } = useChatPort();
  const providerPort = useProviderPort();
  const episode = snapshot?.episode ?? 0;
  const providerId = activeProfile?.bundle.provider ?? "";
  const [usageState, setUsageState] = useState<UsageDisplayState | null>(null);

  useEffect(() => {
    let cancelled = false;

    if (!providerId) {
      setUsageState(null);
      return () => {
        cancelled = true;
      };
    }

    if (!isSubscriptionUsageProvider(providerId)) {
      clearCachedUsage(providerId);
      setUsageState(null);
      return () => {
        cancelled = true;
      };
    }

    const cached = readCachedUsage(providerId);
    setUsageState(cached);

    const refresh = async () => {
      try {
        const u = await providerPort.getSubscriptionUsage(providerId);
        if (cancelled) return;
        if (isDisplayableUsage(u) && usageMatchesProvider(providerId, u)) {
          const next = writeCachedUsage(providerId, u);
          setUsageState(next);
          return;
        }
        clearCachedUsage(providerId);
        setUsageState((prev) =>
          prev ? { ...prev, cached: true, error: u.error } : null,
        );
      } catch (e) {
        if (!cancelled) {
          console.warn("[usage] fetch failed", e);
          setUsageState((prev) =>
            prev ? { ...prev, cached: true, error: String(e) } : null,
          );
        }
      }
    };
    refresh();
    const id = window.setInterval(refresh, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [episode, providerId, providerPort]);

  if (!usageState) return null;

  const { usage } = usageState;
  const topPct = usage.buckets.reduce<number>((acc, b) => {
    const p = b.utilization_pct ?? 0;
    return p > acc ? p : acc;
  }, 0);
  const r = 6;
  const c = 2 * Math.PI * r;
  const offset = c - (Math.min(topPct, 100) / 100) * c;
  const ringLevel = topPct >= 90 ? "danger" : topPct >= 70 ? "warn" : "ok";

  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton
          type="button"
          title={`Subscription utilization · ${topPct.toFixed(0)}%${
            usageState.cached ? " · cached" : ""
          }`}
          variant="ghost"
          size="icon-sm"
          className="lens-composer-usage-ring"
          data-level={ringLevel}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              opacity="0.25"
            />
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={offset}
              transform="rotate(-90 8 8)"
            />
          </svg>
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="lens-composer-usage-popover">
        <div className="lens-composer-usage-body u-stack u-gap-2">
          <div className="lens-composer-usage-head u-row">
            <span className="lens-composer-usage-plan">{usage.plan ?? "Subscription"}</span>
            <span className="lens-composer-muted">{usage.provider}</span>
          </div>
          <div className="lens-composer-usage-buckets u-stack">
            {usage.buckets.map((b) => (
              <UsageBar
                key={b.label}
                label={b.label}
                pct={b.utilization_pct}
                resetsAt={b.resets_at}
              />
            ))}
          </div>
          {usage.fetched_at && (
            <div className="lens-composer-usage-note">
              fetched {new Date(usage.fetched_at).toLocaleTimeString()}
            </div>
          )}
          {usageState.cached && (
            <div className="lens-composer-usage-note">
              cached {new Date(usageState.cachedAt).toLocaleTimeString()}
            </div>
          )}
          {usageState.error && (
            <div className="lens-composer-usage-note">
              latest check failed: {usageState.error}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface UsageDisplayState {
  usage: ProviderUsageResult;
  cachedAt: string;
  cached: boolean;
  error?: string | null;
}

interface UsageCachePayload {
  providerId: string;
  cachedAt: string;
  usage: ProviderUsageResult;
}

const USAGE_CACHE_PREFIX = "lens.subscription_usage.";
const SUBSCRIPTION_USAGE_PROVIDERS = [
  "claude-code",
  "codex",
  "gemini-cli",
] as const;

function usageProviderRoot(providerId: string | null | undefined): string {
  return (providerId ?? "").split(":", 1)[0];
}

function isSubscriptionUsageProvider(providerId: string): boolean {
  const root = usageProviderRoot(providerId);
  return SUBSCRIPTION_USAGE_PROVIDERS.some((provider) => provider === root);
}

function isDisplayableUsage(usage: ProviderUsageResult): boolean {
  return usage.available && usage.buckets.length > 0;
}

function usageMatchesProvider(
  providerId: string,
  usage: ProviderUsageResult,
): boolean {
  return usage.provider === usageProviderRoot(providerId);
}

function usageCacheKey(providerId: string): string | null {
  return providerId ? `${USAGE_CACHE_PREFIX}${encodeURIComponent(providerId)}` : null;
}

function clearCachedUsage(providerId: string): void {
  const key = usageCacheKey(providerId);
  if (!key) return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Cache cleanup is best-effort.
  }
}

function readCachedUsage(providerId: string): UsageDisplayState | null {
  const key = usageCacheKey(providerId);
  if (!key) return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const cached = JSON.parse(raw) as Partial<UsageCachePayload>;
    if (
      cached.providerId !== providerId ||
      typeof cached.cachedAt !== "string" ||
      !cached.usage ||
      !isDisplayableUsage(cached.usage)
    ) {
      return null;
    }
    return {
      usage: cached.usage,
      cachedAt: cached.cachedAt,
      cached: true,
    };
  } catch {
    return null;
  }
}

function writeCachedUsage(
  providerId: string,
  usage: ProviderUsageResult,
): UsageDisplayState {
  const cachedAt = usage.fetched_at ?? new Date().toISOString();
  const state: UsageDisplayState = {
    usage,
    cachedAt,
    cached: false,
  };
  const key = usageCacheKey(providerId);
  if (!key) return state;
  try {
    const payload: UsageCachePayload = { providerId, cachedAt, usage };
    window.localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Cache is a UI nicety; quota display should never fail because storage did.
  }
  return state;
}

function UsageBar({
  label,
  pct,
  resetsAt,
}: {
  label: string;
  pct: number | null;
  resetsAt: string | null;
}) {
  const value = pct ?? 0;
  const level = value >= 90 ? "danger" : value >= 70 ? "warn" : "ok";
  return (
    <div className="lens-composer-usage-bar u-stack">
      <div className="lens-composer-usage-bar-head">
        <span>{label}</span>
        <span className="lens-composer-muted">
          {pct == null ? "—" : `${value.toFixed(0)}%`}
        </span>
      </div>
      <div className="lens-composer-usage-track">
        <div
          className="lens-composer-usage-fill"
          data-level={level}
          style={{ width: `${Math.min(value, 100)}%` }}
        />
      </div>
      {resetsAt && (
        <div className="lens-composer-usage-note">
          resets {new Date(resetsAt).toLocaleString()}
        </div>
      )}
    </div>
  );
}

const REASONING_OPTIONS: Array<{
  value: ReasoningEffort;
  label: string;
  hint: string;
}> = [
  { value: "auto", label: "Auto", hint: "Provider default thinking budget" },
  { value: "low", label: "Low", hint: "Lower reasoning budget" },
  { value: "medium", label: "Medium", hint: "Balanced reasoning budget" },
  { value: "high", label: "High", hint: "Higher reasoning budget" },
  { value: "xhigh", label: "Extra High", hint: "Maximum exposed reasoning budget" },
  { value: "minimal", label: "Minimal", hint: "Minimal reasoning where supported" },
  { value: "none", label: "None", hint: "Disable reasoning where supported" },
];

function ReasoningEffortSelect() {
  const chat = useChatPort();
  const { activeModel, inFlight } = chat;
  const provider = activeModel?.provider;
  const reasoningEffort = activeModel?.reasoningEffort ?? "auto";
  const selected = REASONING_OPTIONS.find((option) => option.value === reasoningEffort);
  const disabled = inFlight || !provider;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          disabled={disabled}
          variant="ghost"
          size="sm"
          className="lens-composer-control lens-composer-chip lens-composer-effort"
          title={`Thinking budget · ${selected?.hint ?? reasoningEffort}`}
        >
          <span className="u-truncate">{selected?.label ?? reasoningEffort}</span>
          <ChevronDown className="lens-composer-icon-sm u-shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="lens-composer-effort-menu">
        <DropdownMenuLabel>Reasoning</DropdownMenuLabel>
        {REASONING_OPTIONS.map((option) => (
          <DropdownMenuCheckboxItem
            key={option.value}
            checked={option.value === reasoningEffort}
            disabled={disabled}
            onCheckedChange={() => {
              if (!provider || option.value === reasoningEffort) return;
              fireUserAction(
                () =>
                  chat.setModel({
                    provider,
                    reasoningEffort: option.value,
                  }),
                {
                  area: "composer",
                  action: "reasoning.change",
                  details: {
                    provider,
                    reasoningEffort: option.value,
                  },
                  message: `Could not change reasoning to ${option.label}.`,
                },
              );
            }}
            title={option.hint}
          >
            {option.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

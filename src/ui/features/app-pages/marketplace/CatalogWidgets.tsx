import type { ReactNode } from "react";
import {
  Check,
  Loader2,
  Pencil,
  Trash2,
} from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type { ActiveProfileResult } from "@/ports";
import { deleteRequestLabel } from "./model/profileHelpers";
import type { ProfileDeleteRequest } from "./model/types";

export function CatalogSection({
  action,
  children,
  headingClassName = "text-sm",
  icon,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  headingClassName?: string;
  icon?: ReactNode;
  title: string;
}) {
  return (
    <section className="mb-8">
      <h2
        className={`flex items-center border-b pb-2 font-medium text-foreground ${headingClassName}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {icon ? (
            <span className="flex size-5 items-center justify-center text-muted-foreground">
              {icon}
            </span>
          ) : null}
          <span className="truncate">{title}</span>
        </span>
        {action ? <span className="ml-auto pl-3">{action}</span> : null}
      </h2>
      <div className="pt-3">{children}</div>
    </section>
  );
}

export function SectionPlusButton({
  ariaLabel,
  loading,
  onClick,
}: {
  ariaLabel: string;
  loading: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={ariaLabel}
      title={ariaLabel}
      disabled={loading}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="flex size-6 shrink-0 items-center justify-center text-lg leading-none text-muted-foreground transition-colors hover:text-foreground disabled:opacity-60"
    >
      {loading ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <span aria-hidden="true">+</span>
      )}
    </Button>
  );
}

export function CurrentProfileSection({
  activeProfile,
  isCustom,
  onOpen,
}: {
  activeProfile: ActiveProfileResult;
  isCustom: boolean;
  onOpen: () => void;
}) {
  const bundle = activeProfile.bundle;
  const title = bundle.name?.trim() || "Current profile";
  const provider = bundle.provider?.trim() || "";
  const description = provider || "Agent profile";
  return (
    <CatalogSection
      title="Current profile"
      icon={provider ? <ProviderLogo providerKey={provider} size={16} /> : <EgregoreLogo small />}
      headingClassName="text-base"
    >
      <ProfileCatalogRow
        title={title}
        description={description}
        current={false}
        badge={isCustom ? "Custom" : undefined}
        icon={
          provider ? (
            <ProviderLogo providerKey={provider} size={24} />
          ) : (
            <EgregoreLogo />
          )
        }
        onOpen={onOpen}
        selecting={false}
      />
    </CatalogSection>
  );
}

export function ProfileCatalogRow({
  badge,
  current,
  deleting = false,
  description,
  icon,
  onDelete,
  onOpen,
  onSelect,
  selecting,
  title,
}: {
  badge?: string;
  current: boolean;
  deleting?: boolean;
  description: string;
  icon: ReactNode;
  onDelete?: () => void;
  onOpen: () => void;
  onSelect?: () => void;
  selecting: boolean;
  title: string;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className="group grid min-h-[68px] w-full grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent/40"
    >
      <div className="flex size-11 items-center justify-center rounded-lg bg-secondary text-foreground">
        {icon}
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <div className="truncate text-sm font-medium">{title}</div>
          {badge ? (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {badge}
            </span>
          ) : current ? (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              Current
            </span>
          ) : null}
        </div>
        <div className="truncate text-xs text-muted-foreground">{description}</div>
      </div>
      <div className="flex items-center gap-1">
        {onDelete ? (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
            disabled={deleting || selecting}
            className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-60"
            aria-label={`Delete ${title}`}
            title={`Delete ${title}`}
          >
            {deleting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-4" />
            )}
          </IconButton>
        ) : null}
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          aria-label={`Edit ${title}`}
          title={`Edit ${title}`}
        >
          <Pencil className="size-4" />
        </IconButton>
        {onSelect && !current ? (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={(event) => {
              event.stopPropagation();
              onSelect();
            }}
            disabled={selecting}
            className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-60"
            aria-label={`Apply ${title}`}
            title={`Apply ${title}`}
          >
            {selecting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Check className="size-4" />
            )}
          </IconButton>
        ) : null}
      </div>
    </div>
  );
}

export function ProfileDeleteDialog({
  busy,
  onCancel,
  onConfirm,
  request,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  request: ProfileDeleteRequest | null;
}) {
  if (!request) return null;
  const label = deleteRequestLabel(request);
  const description =
    request.kind === "scaffold"
      ? "This removes the saved scaffold-profile JSON bundle. It does not delete scaffold implementations."
      : "This removes the saved profile JSON. Existing sessions are left alone.";
  return (
    <div className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-delete-title"
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 id="profile-delete-title" className="text-sm font-semibold">
          Delete {label}?
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {description}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={onConfirm}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Delete
          </Button>
        </div>
      </section>
    </div>
  );
}

export function EgregoreLogo({ small = false }: { small?: boolean }) {
  return (
    <img
      src="/white-sigil.svg"
      alt=""
      className={`${small ? "size-4" : "size-9"} object-contain`}
      draggable={false}
    />
  );
}

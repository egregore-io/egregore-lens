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
  icon,
  title,
  size = "sm",
}: {
  action?: ReactNode;
  children: ReactNode;
  icon?: ReactNode;
  title: string;
  size?: "sm" | "base";
}) {
  return (
    <section className="lens-market-section">
      <h2
        className="lens-market-section-heading"
        data-size={size}
      >
        <span className="lens-market-section-heading-slot u-truncate">
          {icon ? (
            <span className="lens-market-section-icon">
              {icon}
            </span>
          ) : null}
          <span className="u-truncate">{title}</span>
        </span>
        {action ? <span className="lens-market-section-action">{action}</span> : null}
      </h2>
      <div className="lens-market-section-body">{children}</div>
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
      className="lens-market-plus-btn"
    >
      {loading ? (
        <Loader2 className="lens-market-plus-spinner" />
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
      size="base"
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
      className="lens-market-catalog-row"
    >
      <div className="lens-market-catalog-icon">
        {icon}
      </div>
      <div className="lens-market-catalog-text">
        <div className="lens-market-catalog-title-row">
          <div className="lens-market-catalog-title">{title}</div>
          {badge ? (
            <span className="lens-market-catalog-badge">
              {badge}
            </span>
          ) : current ? (
            <span className="lens-market-catalog-badge">
              Current
            </span>
          ) : null}
        </div>
        <div className="lens-market-catalog-description">{description}</div>
      </div>
      <div className="lens-market-catalog-actions">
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
            className="lens-market-catalog-btn"
            data-tone="delete"
            aria-label={`Delete ${title}`}
            title={`Delete ${title}`}
          >
            {deleting ? (
              <Loader2 className="lens-market-catalog-btn-spinner" />
            ) : (
              <Trash2 className="lens-market-catalog-btn-glyph-sm" />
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
          className="lens-market-catalog-btn"
          data-tone="neutral"
          aria-label={`Edit ${title}`}
          title={`Edit ${title}`}
        >
          <Pencil className="lens-market-catalog-btn-glyph-sm" />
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
            className="lens-market-catalog-btn"
            data-tone="neutral"
            aria-label={`Apply ${title}`}
            title={`Apply ${title}`}
          >
            {selecting ? (
              <Loader2 className="lens-market-catalog-btn-spinner" />
            ) : (
              <Check className="lens-market-catalog-btn-glyph-sm" />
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
    <div className="lens-modal-overlay u-absolute u-inset-0 u-center" style={{ zIndex: 120, padding: "var(--lens-space-6) var(--lens-space-8)" }}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-delete-title"
        className="lens-modal-panel lens-market-delete-panel"
      >
        <h2 id="profile-delete-title" className="lens-market-delete-title">
          Delete {label}?
        </h2>
        <p className="lens-market-delete-body">
          {description}
        </p>
        <div className="lens-market-delete-footer">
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
            className="lens-market-delete-confirm"
          >
            {busy ? <Loader2 className="lens-market-header-spinner" /> : null}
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
      className="lens-market-egregore-logo"
      data-size={small ? "sm" : "md"}
      draggable={false}
    />
  );
}

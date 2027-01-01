/**
 * The one header row (36 px) every surface except the left rail wears:
 *
 *   [mark crumb title] [items ...]            [tools ...] | [⤢ ⋯ ×]
 *    identity (frame)   individual (surface, muted)        general (hover/focus)
 *
 * The row folds by its OWN width, not the window's (≤520 the crumb goes,
 * ≤440 the row icons fold into ⋯, ≤400 words become marks and extras fold,
 * ≤330 the last items fold; the mark never goes). Folded items are listed at
 * the top of the ⋯ menu.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Info, MoreHorizontal } from "lucide-react";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhoneDrawerClose } from "@/ui/workbench/layout/PhoneDrawerContext";
import { usePhonePlace } from "./phonePlaces";
import type {
  SurfaceHeaderDeclaration,
  SurfaceHeaderItem,
  SurfacePlacement,
} from "./surfaceHeader";
import { surfaceFramePolicy, type SurfaceFrameAction } from "./surfaceFrameActions";
import "./surfaceFrame.css";
import { useWidthFoldLevel } from "./widthFoldLevel";

export type FoldLevel = 0 | 1 | 2 | 3 | 4;

/** 0 wide · 1 ≤520 · 2 ≤440 · 3 ≤400 · 4 ≤330 (the row's own width). */
export function foldLevelForWidth(width: number): FoldLevel {
  if (width <= 0) return 0;
  if (width <= 330) return 4;
  if (width <= 400) return 3;
  if (width <= 440) return 2;
  if (width <= 520) return 1;
  return 0;
}

/** A whole toolbar folds at twice the width, so that its size button never leaves the row. */
export const toolbarFoldLevel = (width: number): FoldLevel => foldLevelForWidth(width / 2);


/** A page that names itself needs no row: only its controls stand in the pane's corner. */
export const isCornerRow = ({ quiet, decl, tabStrip, identityFallback }: {
  quiet?: boolean; decl: unknown; tabStrip?: ReactNode; identityFallback?: ReactNode;
}) => Boolean(quiet && !decl && !tabStrip && !identityFallback);

/** Items still in the row at this fold level, and those moved into ⋯. */
export function splitFoldedItems(
  items: readonly SurfaceHeaderItem[],
  level: FoldLevel,
): { shown: SurfaceHeaderItem[]; folded: SurfaceHeaderItem[] } {
  // `fold` is the fold level at which the item leaves the row:
  // 1 (≤520), 2 (≤440), 3 (≤400), 4 (≤330). 0 or absent: never.
  const shown: SurfaceHeaderItem[] = [];
  const folded: SurfaceHeaderItem[] = [];
  for (const item of items) {
    const at = item.fold ?? 0;
    if (at === "always" || (at > 0 && level >= at)) folded.push(item);
    else shown.push(item);
  }
  return { shown, folded };
}

/** Whether a folded item has something to say or do in the menu: what cannot be done now is left out. */
function offeredInMenu(item: SurfaceHeaderItem): boolean {
  if (item.menuContent !== undefined) return !item.disabled;
  if (item.options) return item.options.some((option) => option.selected || !option.disabled);
  return !item.onSelect || !item.disabled;
}

/** One declared header item, as the row draws it (the pane tab reuses it). */
export function ItemView({ item, compact }: { item: SurfaceHeaderItem; compact: boolean }) {
  const iconOnly = item.display === "icon" || (compact && item.icon !== undefined);
  const title = item.disabled ? `${item.label}: ${item.disabled}` : item.label;
  const common = {
    "data-frame-item": item.id,
    "data-kind": item.kind ?? "item",
    "data-tone": item.tone,
    "data-display": item.display ?? "text",
    "data-grow": item.grow ? "true" : undefined,
  } as const;
  if (item.content !== undefined) {
    return (
      <span className="lens-surface-frame-item" {...common}>
        {item.content}
      </span>
    );
  }
  if (item.options) {
    return (
      <span className="lens-surface-frame-switch" role="group" aria-label={item.label} title={title} {...common}>
        {item.options.map((option) => (
          <button
            key={option.id}
            type="button"
            className="lens-surface-frame-switch-option"
            aria-pressed={option.selected}
            aria-label={option.label}
            aria-disabled={option.disabled ? true : undefined}
            title={option.disabled ? `${option.label}: ${option.disabled}` : option.label}
            data-option={option.id}
            onClick={() => {
              if (!option.disabled && !option.selected) option.onSelect();
            }}
          >
            {option.icon ?? <span>{option.label}</span>}
          </button>
        ))}
      </span>
    );
  }
  const inner = (
    <>
      {item.icon !== undefined ? <span className="lens-surface-frame-item-icon" aria-hidden="true">{item.icon}</span> : null}
      {iconOnly ? null : <span className="lens-surface-frame-item-label">{item.label}</span>}
      {/* An icon-only item keeps its state in its name and tooltip. */}
      {item.state && !compact && !iconOnly ? <span className="lens-surface-frame-item-state">{item.state}</span> : null}
    </>
  );
  if (item.onSelect) {
    return (
      <button
        type="button"
        className="lens-surface-frame-item lens-surface-frame-item-button"
        aria-label={item.state ? `${item.label}, ${item.state}` : item.label}
        aria-pressed={item.pressed}
        aria-disabled={item.disabled ? true : undefined}
        title={title}
        onClick={() => {
          if (!item.disabled) item.onSelect?.();
        }}
        {...common}
      >
        {inner}
      </button>
    );
  }
  return (
    <span
      className="lens-surface-frame-item"
      role={iconOnly ? "img" : undefined}
      aria-label={iconOnly ? (item.state ? `${item.label}, ${item.state}` : item.label) : undefined}
      title={item.state ? `${item.label} · ${item.state}` : title}
      {...common}
    >
      {inner}
    </span>
  );
}

type MenuParts = {
  Item: typeof DropdownMenuItem | typeof ContextMenuItem;
  Separator: typeof DropdownMenuSeparator | typeof ContextMenuSeparator;
};

const DROPDOWN_PARTS: MenuParts = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
};

const CONTEXT_PARTS: MenuParts = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
};

/** The rows of the ⋯ menu and of the tab's right-click menu (one list, two doors): only what can be done now. */
function FrameMenuContent({
  surfaceId,
  kind,
  title,
  folded,
  actions,
}: {
  surfaceId: string;
  kind: "context" | "more";
  title: string;
  folded: readonly SurfaceHeaderItem[];
  actions: readonly SurfaceFrameAction[];
}) {
  const { Item, Separator } = kind === "context" ? CONTEXT_PARTS : DROPDOWN_PARTS;
  const afterClose = useRef<(() => void) | null>(null);
  const onCloseAutoFocus = (event: Event) => {
    const run = afterClose.current;
    if (!run) return;
    event.preventDefault();
    afterClose.current = null;
    run();
  };
  const rows: ReactNode[] = [];
  for (const item of folded.filter(offeredInMenu)) {
    if (item.menuContent !== undefined) {
      rows.push(
        <DropdownMenuSub key={item.id}>
          <DropdownMenuSubTrigger data-frame-menu-item={item.id}>
            {item.label}
          </DropdownMenuSubTrigger>
          <DropdownMenuPortal>
            <DropdownMenuSubContent data-frame-shortcut-owner={surfaceId}>{item.menuContent}</DropdownMenuSubContent>
          </DropdownMenuPortal>
        </DropdownMenuSub>,
      );
      continue;
    }
    if (item.options) {
      for (const option of item.options) {
        if (option.disabled && !option.selected) continue;
        rows.push(
          <Item
            key={`fold-${item.id}-${option.id}`}
            disabled={option.selected}
            onSelect={() => option.onSelect()}
            data-frame-menu-item={`${item.id}:${option.id}`}
          >
            <span className="lens-surface-frame-menu-icon" aria-hidden="true">{option.icon}</span>
            <span className="lens-surface-frame-menu-text">{`${item.label}: ${option.label}`}</span>
            {option.selected ? <span className="lens-surface-frame-menu-key">here</span> : null}
          </Item>,
        );
      }
      continue;
    }
    rows.push(
      <Item
        key={`fold-${item.id}`}
        disabled={!item.onSelect}
        onSelect={() => item.onSelect?.()}
        data-frame-menu-item={item.id}
      >
        <span className="lens-surface-frame-menu-icon" aria-hidden="true">{item.icon}</span>
        <span className="lens-surface-frame-menu-text">{item.state ? `${item.label} · ${item.state}` : item.label}</span>
      </Item>,
    );
  }
  let group = -1;
  for (const action of actions) {
    if (!action.enabled) continue;
    if (action.group !== group && rows.length > 0) {
      rows.push(<Separator key={`sep-${action.key}`} />);
    }
    group = action.group;
    const Icon = action.icon;
    rows.push(
      <Item
        key={action.key}
        onSelect={() => {
          // Once the menu's focus trap releases, Pop out can focus the new frame.
          if (action.id === "pop-out") afterClose.current = action.run;
          else action.run();
        }}
        data-frame-action={action.id}
        data-frame-action-key={action.key}
      >
        <Icon className="lens-surface-frame-menu-icon" aria-hidden="true" />
        <span className="lens-surface-frame-menu-text">{action.label}</span>
        {action.shortcut ? <span className="lens-surface-frame-menu-key">{action.shortcut}</span> : null}
      </Item>,
    );
  }
  if (rows.length === 0) return null;
  const contentProps = {
    className: "lens-surface-frame-menu",
    // The ⋯ menu is also named after its button ("More for ..."): dialogs follow that link to give the focus back.
    "aria-label": title,
    "data-surface-frame-menu": kind,
    "data-frame-shortcut-owner": surfaceId,
    onCloseAutoFocus,
  };
  return kind === "context"
    ? <ContextMenuContent {...contentProps}>{rows}</ContextMenuContent>
    : <DropdownMenuContent {...contentProps} align="end">{rows}</DropdownMenuContent>;
}

/** The tab's right-click menu: the same rows as ⋯. Wrap the tab in `ContextMenu` + `ContextMenuTrigger`. */
export function SurfaceFrameContextMenuContent({
  surfaceId,
  title,
  actions,
  items = [],
}: {
  surfaceId: string;
  title: string;
  actions: readonly SurfaceFrameAction[];
  /** The surface's own header items marked `tabMenu` (plain actions only). */
  items?: readonly SurfaceHeaderItem[];
}) {
  const tabMenuItems = items.filter((item) =>
    item.tabMenu && item.onSelect && item.menuContent === undefined && !item.options);
  return (
    <FrameMenuContent surfaceId={surfaceId} kind="context" title={title} folded={tabMenuItems} actions={actions} />
  );
}

/** What a surface draws itself, in the card behind "..." on the phone. Its plain actions are rows of the head. */
function PhoneFrameTools({ items, own }: { items: readonly SurfaceHeaderItem[]; own: ReactNode }) {
  return (
    <div className="lens-phone-tools">
      {items.filter((item) => !item.phone && !item.tab && !item.onSelect).map((item) =>
        item.menuContent !== undefined && item.content === undefined ? (
          <DropdownMenu key={item.id}>
            <DropdownMenuTrigger asChild>
              <button type="button" className="lens-phone-tool" disabled={Boolean(item.disabled)}>{item.icon}{item.label}</button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">{item.menuContent}</DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <div key={item.id} className="lens-phone-tool">
            {item.content === undefined && item.icon}
            <span>{item.label}</span>
            {(item.content !== undefined || item.options) && <ItemView item={item} compact={false} />}
          </div>
        ))}
      {own}
    </div>
  );
}

function IdentityTitle({
  title,
  card,
  compact,
  onDoubleClick,
}: {
  title: string;
  card?: ReactNode;
  compact?: boolean;
  onDoubleClick?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const openedByHover = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTimer = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };
  useEffect(() => clearTimer, []);
  if (!card) {
    return (
      <span className="lens-surface-frame-title" title={title} data-frame-title onDoubleClick={onDoubleClick}>
        {title}
      </span>
    );
  }
  return (
    <Popover open={open} onOpenChange={(next) => {
      clearTimer();
      if (next) openedByHover.current = false;
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="lens-surface-frame-title lens-surface-frame-title-button"
          aria-haspopup="dialog"
          aria-label={`${title}: details`}
          title={title}
          data-frame-title
          onDoubleClick={onDoubleClick}
          onPointerEnter={() => {
            clearTimer();
            if (!open) hoverTimer.current = setTimeout(() => {
              openedByHover.current = true;
              setOpen(true);
            }, 450);
          }}
          onPointerLeave={clearTimer}
        >
          {compact ? <Info aria-hidden="true" size={15} /> : title}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="lens-surface-frame-card" data-frame-card
        onOpenAutoFocus={(event) => { if (openedByHover.current) event.preventDefault(); }}
        onCloseAutoFocus={(event) => { if (openedByHover.current) event.preventDefault(); }}
      >
        {card}
      </PopoverContent>
    </Popover>
  );
}

export type SurfaceFrameRowProps = Omit<HTMLAttributes<HTMLElement>, "title"> & {
  surfaceId: string;
  placement: SurfacePlacement;
  title: string;
  /** The frame's default mark (contribution icon, extension logo). */
  defaultMark?: ReactNode;
  decl: SurfaceHeaderDeclaration | null;
  actions: readonly SurfaceFrameAction[];
  menuActions: readonly SurfaceFrameAction[];
  tabStrip?: ReactNode;
  /** An existing title seat drawn when the surface declares no identity (app header). */
  identityFallback?: ReactNode;
  /** Legacy right-zone controls drawn among the tools (until their surface declares items). */
  extraTools?: ReactNode;
  /** Shown even at rest (a popped-out surface's close; touch). */
  generalAlwaysVisible?: boolean;
  /** Double-clicking the title expands. */
  onTitleDoubleClick?: () => void;
  /** rail strip seat: the tab already names the pane, so the row draws
   *  only its items and the corner capsule. "leading": and the control
   *  before the name. */
  showIdentity?: boolean | "leading";
  /** The row holds the surface's whole toolbar on one line with its tabs. */
  toolbar?: boolean;
  /** The size button stays in the row at rest, whatever the surface declares. */
  sizeInSight?: boolean;
  /** Controls drawn just before the corner capsule (the main chat's ⓘ Brief). */
  beforeCapsule?: ReactNode;
  /** rail pair: the companion's Swap and ×, drawn just before the capsule. */
  companionControls?: ReactNode;
  /** A page alone, whose name stands above it and on it: without anything of its own
   *  the row takes no line, and only its controls stand in the page's corner. */
  quiet?: boolean;
};

export function SurfaceFrameRow({
  surfaceId,
  placement,
  title: frameTitle,
  tabStrip,
  defaultMark,
  decl,
  actions,
  menuActions,
  identityFallback,
  extraTools,
  generalAlwaysVisible = false,
  onTitleDoubleClick,
  showIdentity = true,
  toolbar = false,
  sizeInSight = false,
  beforeCapsule,
  companionControls,
  quiet = false,
  className,
  ...rowProps
}: SurfaceFrameRowProps) {
  const [rowElement, setRowElement] = useState<HTMLElement | null>(null);
  const level = useWidthFoldLevel(rowElement, toolbar ? toolbarFoldLevel : foldLevelForWidth);
  const [menuOpen, setMenuOpen] = useState(false);
  const phone = usePhoneLayout();
  // A page of the phone has no row: the head draws its name, and its tools stand in the card behind "...".
  // A window over the page and the drawer at the right keep theirs.
  const inDrawer = usePhoneDrawerClose() !== null;
  const underPhoneHead = phone && placement !== "overlay" && !inDrawer;
  const phoneTools = usePhonePlace(underPhoneHead ? `tools:${surfaceId}` : null);
  const identity = decl?.identity;
  const title = identity?.title ?? frameTitle;
  const items = decl?.items?.filter((item) => !tabStrip || !item.tab) ?? [];
  // Phone pages have no window menu. Keep the surface's own tools in
  // the scrollable row; a close-only modal still owns its dismiss button.
  const canFold = !phone && menuActions.length > 0;
  const { shown, folded } = canFold
    ? splitFoldedItems(items, level)
    : { shown: [...items], folded: [] as SurfaceHeaderItem[] };
  // No button without rows behind it.
  const hasMenu = canFold && (menuActions.some((action) => action.enabled) || folded.some(offeredInMenu));
  const leftItems = shown.filter((item) => (item.kind ?? "item") === "item");
  const centerItems =
    placement === "rail"
      ? []
      : shown.filter((item) => item.kind === "center");
  const tools = shown.filter((item) => item.kind === "tool");
  const compact = level >= 3;
  // A pop-out (in-window float or modal pop-up) has nowhere else to close
  // from: its × stays in the row, shown at rest, on every width.
  const popOut = placement === "overlay";
  const alwaysVisible = generalAlwaysVisible || popOut;
  // ≤440 (and on a phone): only More stays in the row, with the usual hover
  // and focus rules; a pop-out keeps its × beside it.
  const rowOrder = surfaceFramePolicy(placement).row;
  const foldRow = (phone || level >= 2) && menuActions.length > 0;
  const sizeAction = !phone && (sizeInSight || decl?.growsInPlace)
    ? actions.find((action) => action.id === "expand" && action.inRow) : undefined;
  const rowActions = actions
    .filter((action) => action !== sizeAction && action.inRow && (!foldRow || (popOut && action.id === "close")))
    .sort((a, b) => rowOrder.indexOf(a.id) - rowOrder.indexOf(b.id));
  const onMenuOpenChange = useCallback((next: boolean) => setMenuOpen(next), []);
  const useFallback = identity === undefined && identityFallback !== undefined;
  const hasCenter = centerItems.length > 0;
  // What a surface or a tab puts into the row needs the row.
  const corner = isCornerRow({ quiet, decl, tabStrip, identityFallback });
  const holdsGrowing = shown.some((item) => item.grow) ? "" : undefined;

  if (underPhoneHead) {
    return phoneTools && createPortal(
      <PhoneFrameTools items={items} own={<>{identity ? null : identityFallback}{decl ? null : extraTools}</>} />, phoneTools);
  }

  const identityNode = tabStrip ? (
    <>
      {identity?.leading ? (
        <span className="lens-surface-frame-leading" data-frame-leading>{identity.leading}</span>
      ) : null}
      {tabStrip}
      {identity?.card && !decl?.inlineSessionTools ? (
        <IdentityTitle key={surfaceId} compact title={title} card={identity.card} />
      ) : null}
    </>
  ) : showIdentity === "leading" ? (
    identity?.leading ? <span className="lens-surface-frame-leading" data-frame-leading>{identity.leading}</span> : null
  ) : showIdentity && !corner ? (
    <div className="lens-surface-frame-identity" data-frame-identity data-drag-tab={placement === "main" ? surfaceId : undefined}>
      {useFallback ? (
        identityFallback
      ) : (
        <>
          {identity?.leading ? (
            <span className="lens-surface-frame-leading" data-frame-leading>
              {identity.leading}
            </span>
          ) : null}
          <span className="lens-surface-frame-mark" aria-hidden="true">
            {identity?.mark ?? defaultMark}
          </span>
          {identity?.crumb && level < 1 ? (
            <span className="lens-surface-frame-crumb" title={identity.crumb}>
              {identity.crumb}
            </span>
          ) : null}
          <IdentityTitle title={title} card={identity?.card} onDoubleClick={phone ? undefined : onTitleDoubleClick} />
        </>
      )}
    </div>
  ) : null;

  const leftItemsNode = leftItems.length > 0 ? (
    <div className="lens-surface-frame-items" data-frame-items="item" data-holds-growing={leftItems.some((item) => item.grow) ? "" : undefined}>
      {leftItems.map((item) => (
        <ItemView key={item.id} item={item} compact={compact} />
      ))}
    </div>
  ) : null;

  const rightClusterNode = (
    <>
      {tools.length > 0 || extraTools ? (
        <div className="lens-surface-frame-items lens-surface-frame-tools" data-frame-items="tool">
          {tools.map((item) => (
            <ItemView key={item.id} item={item} compact={compact} />
          ))}
          {extraTools}
        </div>
      ) : null}
      {beforeCapsule && !decl?.inlineSessionTools ? (
        <div className="lens-surface-frame-before-capsule" data-frame-before-capsule>
          {beforeCapsule}
        </div>
      ) : null}
      {companionControls ? (
        <div className="lens-surface-frame-companion" data-frame-companion>
          {companionControls}
        </div>
      ) : null}
      {sizeAction ? (
        <span className="lens-surface-frame-size" data-frame-size>
          <GeneralButton action={keepsKeyboard(sizeAction, surfaceId)} />
        </span>
      ) : null}
      {rowActions.length > 0 || hasMenu ? (
        <div
          className="lens-surface-frame-general"
          data-frame-general
          data-menu-open={menuOpen ? "true" : undefined}
          data-always-visible={alwaysVisible ? "true" : undefined}
        >
          {rowActions
            .filter((action) => action.id !== "close")
            .map((action) => (
              <GeneralButton key={action.id} action={action.id === "expand" ? keepsKeyboard(action, surfaceId) : action} />
            ))}
          {hasMenu ? (
            <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="lens-surface-frame-action"
                  aria-label={`More for ${title}`}
                  title="More"
                  data-frame-action="more"
                >
                  <MoreHorizontal className="lens-surface-frame-action-icon" aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <FrameMenuContent
                surfaceId={surfaceId}
                kind="more"
                title={title}
                folded={folded}
                actions={menuActions}
              />
            </DropdownMenu>
          ) : null}
          {rowActions
            .filter((action) => action.id === "close")
            .map((action) => (
              <GeneralButton key={action.id} action={action} />
            ))}
        </div>
      ) : null}
    </>
  );

  return (
    <header
      ref={setRowElement}
      className={cn("lens-surface-frame-row", className)}
      data-surface-frame-row={placement}
      data-frame-shortcut-owner={surfaceId}
      data-placement={placement}
      data-frame-tabbed={tabStrip ? "true" : undefined}
      data-corner={corner ? "" : undefined}
      data-holds-growing={holdsGrowing}
      data-fold-level={level}
      data-has-center={hasCenter ? "true" : undefined}
      data-general-visible={alwaysVisible ? "true" : undefined}
      {...rowProps}
    >
      {hasCenter ? (
        <>
          <div className="lens-surface-frame-zone-left">
            {identityNode}
            {leftItemsNode}
          </div>
          <div className="lens-surface-frame-center" data-frame-items="center">
            {centerItems.map((item) => (
              <ItemView key={item.id} item={item} compact={compact} />
            ))}
          </div>
          <div className="lens-surface-frame-zone-right">
            {rightClusterNode}
          </div>
        </>
      ) : (
        <>
          {identityNode}
          {leftItemsNode}
          {!tabStrip && <span className="lens-surface-frame-spacer" aria-hidden="true" />}
          {rightClusterNode}
        </>
      )}
    </header>
  );
}

/** The size button moves with its row between the pane and the rail's strip: the
 *  keyboard goes along, unless something else took it. */
function keepsKeyboard(action: SurfaceFrameAction, surfaceId: string | undefined): SurfaceFrameAction {
  const follow = (tries: number) => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const button = document.querySelector<HTMLElement>(
      `[data-surface-frame-row][data-frame-shortcut-owner=${JSON.stringify(surfaceId)}] [data-frame-action="expand"]`,
    );
    if (button) button.focus({ preventScroll: true });
    else if (tries) window.setTimeout(() => follow(tries - 1), 50);
  };
  return { ...action, run: () => { action.run(); window.setTimeout(() => follow(4)); } };
}

function GeneralButton({ action }: { action: SurfaceFrameAction }) {
  const Icon = action.icon;
  const tip = action.shortcut ? `${action.label} (${action.shortcut})` : action.label;
  return (
    <button
      type="button"
      className={cn(
        "lens-surface-frame-action",
        action.id === "close" && "lens-surface-frame-action-close",
      )}
      aria-label={action.label}
      aria-keyshortcuts={action.shortcut?.includes("click") ? undefined : action.shortcut?.replace(/ /g, " ")}
      title={tip}
      data-frame-action={action.id}
      onClick={() => action.run()}
    >
      <Icon className="lens-surface-frame-action-icon" aria-hidden="true" />
    </button>
  );
}

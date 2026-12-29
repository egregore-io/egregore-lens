import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, KeyRound, Search } from "lucide-react";
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
  Popover, PopoverAnchor, PopoverContent,
} from "@/ui/design/primitives";
import { EffortSlider } from "@/ui/design/primitives/controls/EffortSlider";
import "@/ui/features/chat/composer/composer.css";
import type { HarnessModel } from "../model";
import type { FirstModel as Model } from "../harnessModels";
import { KEY_MAKERS, makerName, type KeyMaker, type OpenCodeKeys as Keys } from "../opencodeKeys";
import { formatHarnessLabel } from "./HarnessMark";
import { OpenCodeKeys } from "./OpenCodeKeys";
import "./firstModel.css";

export const SEARCH_FROM = 9;
/** The group already says it. */
export const nameOf = (model: HarnessModel) => model.free ? model.name.replace(/\s+free$/i, "") : model.name;
export const effortLabel = (id: string) => id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1);

/** The models that match, in the groups a person knows them by. */
export function modelGroups(models: readonly HarnessModel[], query: string, keys?: Keys) {
  const wanted = query.trim().toLowerCase();
  const found = models.filter(row => `${row.name} ${row.id}`.toLowerCase().includes(wanted));
  const ready = found.filter(row => !row.free && !row.requiresSignIn);
  const withKey = KEY_MAKERS.filter(({ id }) => keys?.state === "ready" && keys.saved.some(key => key.maker === id));
  return [
    { title: "Free, ready now", rows: found.filter(row => row.free) },
    ...withKey.map(({ id }) => ({ title: `With your ${makerName(id)} key`, rows: ready.filter(row => row.provider === id) })),
    { title: "Signed in", rows: ready.filter(row => !withKey.some(({ id }) => id === row.provider)) },
    { title: "With your sign-in", rows: found.filter(row => !row.free && row.requiresSignIn) },
  ].filter(group => group.rows.length);
}

/** What is said in place of a list. Null when there is one. */
export function modelNote(model: Model | null | undefined, why: string): { text: string; signIn?: boolean } | null {
  if (!model) return { text: why };
  const program = formatHarnessLabel(model.kind) ?? model.kind;
  const { status, models, refreshing } = model.list;
  if (status === "unsupported") return { text: `${program} picks the model by itself.` };
  if (status === "sign_in_required") return { text: `Sign in to ${program} to see its models.`, signIn: true };
  if (models.length) return null;
  return { text: refreshing ? "Looking for models. You can send already." : `Lens could not read the models. ${program} uses its own.` };
}

/** The model for the next chat, under the message box, where the chat itself keeps it. */
export function FirstModel({ model, why, disabled, onSignIn, keys }: {
  model?: Model | null;
  /** Without a list, the one line that says why. */
  why: string;
  disabled: boolean;
  onSignIn?: () => void;
  /** Only for OpenCode, and only where Nexus takes keys. */
  keys?: Keys;
}) {
  const [open, setOpen] = useState(false);
  /** The menu has turned into the key part. */
  const [keyOpen, setKeyOpen] = useState(false);
  const toKey = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const takesKeys = keys?.state === "ready";
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const program = model ? formatHarnessLabel(model.kind) ?? model.kind : "";
  const models = model?.list.models ?? [];
  const note = modelNote(model, why);
  useEffect(() => { if (!open) setQuery(""); }, [open]);
  useEffect(() => {
    if (open) list.current?.querySelector("[data-state=checked]")?.scrollIntoView?.({ block: "nearest" });
  }, [open]);

  const detail = !model?.current ? null
    : model.current.free ? "Free"
      : model.current.requiresSignIn ? "Sign in when you send"
        : model.effort ? effortLabel(model.effort) : null;
  const label = <>
    <span className="nx-first-model-name">{model?.current ? nameOf(model.current) : "Default model"}</span>
    {detail && <span className="nx-first-model-detail">{detail}</span>}
  </>;
  const wanted = query.trim().toLowerCase();
  const groups = modelGroups(models, query, keys);
  const countFrom = (maker: KeyMaker) => model?.settling ? undefined
    : models.filter(row => row.provider === maker && !row.free && !row.requiresSignIn).length;
  const backToModels = () => { setKeyOpen(false); setOpen(true); };
  const grouped = models.some(row => row.free) || models.some(row => row.requiresSignIn);
  const rows = (title: string, items: HarnessModel[]) => <div role="group" aria-label={title} key={title}>
    {grouped && <DropdownMenuLabel className="nx-first-model-group">{title}</DropdownMenuLabel>}
    {items.map(row => <DropdownMenuCheckboxItem key={row.id} className="lens-composer-model-row"
      checked={row.id === model?.current?.id} title={row.id} // lens-id-allow: model identifier tooltip recognized by users
      onSelect={event => { if (row.efforts.length) event.preventDefault(); }}
      onCheckedChange={() => model?.choose({ model: row.id })}>
      <span className="lens-composer-model-name u-truncate">{nameOf(row)}</span>
    </DropdownMenuCheckboxItem>)}
  </div>;
  const focusRow = () => list.current?.querySelector<HTMLElement>("[role=menuitemcheckbox]")?.focus();

  return <Popover open={keyOpen && takesKeys} onOpenChange={setKeyOpen}><PopoverAnchor asChild><div className="nx-first-model">
    <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button ref={trigger} type="button" className="nx-first-model-chip" aria-label={`Model: ${model?.current ? nameOf(model.current) : "Default model"}`}>
          {label}<ChevronDown size={13} aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" sideOffset={6} collisionPadding={12}
        className="lens-composer-model-menu" aria-label="Model"
        onCloseAutoFocus={event => {
          if (toKey.current) event.preventDefault();
          toKey.current = false;
        }}>
        {models.length >= SEARCH_FROM && <div className="lens-composer-model-search"
          onKeyDown={event => {
            if (event.key === "ArrowDown") { event.preventDefault(); focusRow(); }
            else if (event.key === "Enter") {
              event.preventDefault();
              if (!event.repeat && !event.nativeEvent.isComposing) list.current?.querySelector<HTMLElement>("[role=menuitemcheckbox]")?.click();
            } else if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); }
            else if (event.key === "Escape" || event.key === "Tab") return;
            event.stopPropagation();
          }}>
          <Search className="lens-composer-model-search-icon" aria-hidden="true" />
          <input ref={field} autoFocus value={query} onChange={event => setQuery(event.target.value)} spellCheck={false}
            placeholder="Search models" aria-label="Search models" className="lens-composer-model-search-input" />
        </div>}
        {note ? note.signIn ? <div className="nx-first-model-note">
          <p>{note.text}</p>
          {onSignIn && <button type="button" onClick={() => { setOpen(false); onSignIn(); }}>Sign in</button>}
        </div> : <p className="nx-first-model-note" role="status">{note.text}</p>
        : <div ref={list} className="lens-composer-model-list u-scroll-y">
          {!wanted && model && !model.list.suggestedModel && <DropdownMenuCheckboxItem className="lens-composer-model-row"
            checked={!model.current} onCheckedChange={() => model.choose({ model: null })}>
            <span className="lens-composer-model-name u-truncate">Default model</span>
            <span className="nx-first-model-detail">{program} decides</span>
          </DropdownMenuCheckboxItem>}
          {groups.map(group => rows(group.title, group.rows))}
          {!groups.length && <p className="nx-first-model-note" role="status">No models match “{query.trim()}”.</p>}
        </div>}
        {!!model?.current?.efforts.length && <div className="lens-composer-model-options">
          <div className="lens-composer-model-opt">
            <span className="lens-composer-model-opt-label">Effort</span>
            <EffortSlider choices={model.current.efforts.map(id => ({ id, label: effortLabel(id) }))}
              current={model.effort} offer={model.current.id}
              onPick={effort => model.choose({ model: model.current!.id, effort })} />
          </div>
        </div>}
        {takesKeys && <DropdownMenuItem className="nx-first-model-key" onSelect={() => {
          toKey.current = true;
          setKeyOpen(true);
        }}><KeyRound size={15} aria-hidden="true" />Use my own key{" "}{keys.saved.length > 0 && <small>{keys.saved.length} saved</small>}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  </div></PopoverAnchor>
  <PopoverContent align="start" side="top" sideOffset={6} collisionPadding={12} className="nx-first-model-keys"
    aria-label="Your own key" onOpenAutoFocus={event => event.preventDefault()}
    onEscapeKeyDown={event => { event.preventDefault(); backToModels(); }}
    onCloseAutoFocus={event => { event.preventDefault(); if (!open) trigger.current?.focus({ preventScroll: true }); }}>
    <header><button type="button" aria-label="Back to the models" onClick={backToModels}><ChevronLeft size={16} aria-hidden="true" /></button>Your own key</header>
    {keys && <OpenCodeKeys keys={keys} found={countFrom} autoFocus />}
  </PopoverContent></Popover>;
}

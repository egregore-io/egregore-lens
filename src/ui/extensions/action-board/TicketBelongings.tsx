import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Check, Plus, X } from "lucide-react";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, IconButton,
} from "@/ui/design/primitives";
import { DialogFrame } from "@/ui/design/patterns/frames/DialogFrame";
import { useLensRuntimeOptional } from "@/runtime";
import type { BoardLink } from "@/runtime/types/projects";
import {
  DecisionChip, FileChip, MarkdownPathLink, TicketChip,
  type ActionItemDocument,
} from "@/ui/extensions/host";
import { formatAssociationError, KIND_LABEL, LINK_KINDS, parseDocInput } from "./ActionBoardAssociations";
import { captureBoardIntent, isOpen, type BoardIntent } from "./actionBoardColumns";
import { activeBoardLinks, boardDocumentKind, boardTags } from "./actionBoardListModel";
import { actionDisplayTitle, humanAttributionRuleLabel, isCommitReceipt, linkVersion, shortSha, type ActionItem, type DraftAction } from "./actionBoardModel";
import { addManualBoardLink, readActionBoardItems, useActionItemAssociations } from "./actionBoardStore";
import { designKindNames, documentKind, documentKindNames, linkName, ticketLinkNames } from "./BoardLinkPicker";
import { MarkerMenu } from "./MarkerMenu";
import { useFocusAfterMenu } from "./useFocusAfterMenu";
import { useBoardLinks } from "./ticketHistory";
import { said as inWords, wordOf } from "@/lib/boardWord";

const UNDO_MS = 6000;
const ORDER = ["Part of", "Mock-ups", "Documents", "Related", "Labels", "Tests", "Work", "Decisions"] as const;
type Group = typeof ORDER[number];
type Mark = { key: string; node: ReactNode };
type Way = { value: string; label: string };
type Undo = { said: string; undo: () => Promise<unknown> };

export type AddKind = "subtask" | "criterion" | "mockup" | "document" | "ticket" | "decision" | "label" | "work";
const ADD: Record<AddKind, { word: string; ask: string }> = {
  subtask: { word: "Subtask", ask: "What has to be done?" },
  criterion: { word: "What “done” means", ask: "It is done when…" },
  mockup: { word: "Mock-up", ask: "Path of the mock-up, or a link" },
  document: { word: "Document or file", ask: "Path or link, or drop a file here" },
  ticket: { word: "Ticket", ask: "Its number, or words of its title" },
  decision: { word: "Decision", ask: "Its number" },
  label: { word: "Label", ask: "A word" },
  work: { word: "Branch, pull request or link", ask: "Name or link" },
};

const isImage = (doc: ActionItemDocument) => Boolean(doc.is_image);

/** A small picture that opens large. Lens reads it only while it is shown. */
function Picture({ doc, read, items }: { doc: ActionItemDocument; read: (id: string) => Promise<{ data_url?: string | null }>; items: ReactNode }) {
  const [url, setUrl] = useState<string | null>(null);
  const [large, setLarge] = useState(false);
  const name = doc.label || doc.file_name || doc.target;
  useEffect(() => {
    if (!doc.exists) return;
    let live = true;
    read(doc.id).then((result) => {
      if (live && result.data_url?.startsWith("data:image/")) setUrl(result.data_url);
    }, () => undefined);
    return () => { live = false; };
  }, [doc.id, doc.exists, read]);
  if (!url) return <MarkerMenu name={name} openLabel="Open in Files" items={items}><FileChip path={doc.target} written={doc.target} label={name} /></MarkerMenu>;
  return <>
    <MarkerMenu name={name} openLabel="Look at it" items={items}>
      <button type="button" className="ticket-picture" title={name} aria-label={`Look at ${name}`} onClick={() => setLarge(true)}>
        <img src={url} alt="" />
      </button>
    </MarkerMenu>
    {large ? <DialogFrame title={name} kind="shows" size="large" onClose={() => setLarge(false)}>
      <img className="ticket-picture-large" src={url} alt={name} />
      <FileChip path={doc.target} written={doc.target} label={name} />
    </DialogFrame> : null}
  </>;
}

export function TicketBelongings({ item, tests, dropped, onPatch, onAddSubtask }: {
  item: ActionItem;
  /** The latest totals a test run told of. */
  tests: { passed: number; failed: number } | null;
  /** A file dropped on the ticket, a new object per drop. */
  dropped?: { path: string; nonce: number } | null;
  onPatch?: (patch: Partial<DraftAction>) => Promise<void>;
  onAddSubtask?: ((title: string, intent: BoardIntent) => Promise<void>) | null;
}) {
  const linked = useActionItemAssociations(item.id);
  const board = useBoardLinks(item.id);
  const runtime = useLensRuntimeOptional();
  const api = runtime?.actionItems;
  const lookup = runtime?.projects?.lookupRef;
  const [undo, setUndo] = useState<Undo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ kind: AddKind; intent: BoardIntent } | null>(null);
  const [moving, setMoving] = useState<{ id: string; name: string } | null>(null);
  const current = useRef(item.id);
  current.current = item.id;
  useEffect(() => {
    setUndo(null);
    setError(null);
    setAdding(null);
    setMoving(null);
  }, [item.id]);
  useEffect(() => {
    if (!undo) return;
    const timer = window.setTimeout(() => setUndo(null), UNDO_MS);
    return () => window.clearTimeout(timer);
  }, [undo]);

  /** Runs one change for the ticket in view. What was refused is said here, and the caller hears whether it worked. */
  const attempt = async (work: () => Promise<unknown>, said?: Undo): Promise<boolean> => {
    const id = item.id;
    setError(null);
    try {
      await work();
      if (current.current === id && said) setUndo(said);
      return true;
    } catch (cause) {
      if (current.current === id) setError(formatAssociationError(cause));
      return false;
    }
  };
  const drop = useRef(linked.addDocument);
  drop.current = linked.addDocument;
  const lastDrop = useRef<number | null>(null);
  useEffect(() => {
    if (!dropped || dropped.nonce === lastDrop.current) return;
    lastDrop.current = dropped.nonce;
    void attempt(() => drop.current({ kind: "file", target: dropped.path }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropped]);

  const groups = new Map<Group, Mark[]>();
  const put = (group: Group, key: string, node: ReactNode) => groups.set(group, [...groups.get(group) ?? [], { key, node }]);
  const associations = linked.associations?.item_id === item.id ? linked.associations : null;
  const documents = associations?.documents ?? [];
  const links = associations?.links ?? [];

  for (const doc of documents) {
    const name = doc.label || doc.file_name || doc.target;
    const remove = <DropdownMenuItem onSelect={() => void attempt(() => linked.removeDocument(doc.id), {
      said: `${name} is removed.`, undo: () => linked.addDocument({ kind: doc.kind, target: doc.target, label: doc.label || undefined }),
    })}>Remove</DropdownMenuItem>;
    put("Documents", doc.id, isImage(doc) ? <Picture doc={doc} read={linked.readDocumentImage} items={remove} /> : <>
      <MarkerMenu name={name} openLabel={doc.kind === "url" ? "Open" : "Open in Files"} items={remove}>
        {doc.kind === "url" ? <MarkdownPathLink href={doc.target}>{name}</MarkdownPathLink>
          : <FileChip path={doc.target} written={doc.target} label={name} />}
      </MarkerMenu>
      {doc.kind === "file" && doc.exists === false ? <small>is no longer there</small> : null}
    </>);
  }
  for (const link of links) {
    const name = link.target_ref || link.target_title;
    put("Related", link.id, <>
      <MarkerMenu name={name} items={<>
        {LINK_KINDS.map(({ kind, label }) => <DropdownMenuItem key={kind} onSelect={() => {
          if (kind !== link.kind) void attempt(() => linked.updateLink({ id: link.id, kind }));
        }}>
          <span className="lens-menu-indicator">{kind === link.kind ? <Check aria-hidden="true" size={14} /> : null}</span>{label}
        </DropdownMenuItem>)}
        <DropdownMenuItem onSelect={() => void attempt(() => linked.removeLink(link.id), {
          said: `${name} is removed.`, undo: () => linked.addLink({ target_item_id: link.target_item_id, kind: link.kind }),
        })}>Remove</DropdownMenuItem>
      </>}>
        {link.target_ref ? <TicketChip alias={link.target_ref} /> : <button type="button" className="ticket-quiet-action">{link.target_title}</button>}
      </MarkerMenu>
      <small>{KIND_LABEL[link.kind]}</small>
    </>);
  }

  const known = new Set([...documents, ...links].map((row) => row.id));
  const rows = [...// What was read for this ticket says more than the copy that came with the board.
    new Map([...activeBoardLinks(item), ...board.rows].map((row) => [row.id, row])).values()].filter((row) =>
    !known.has(row.id) && row.state !== "pruned" && row.state !== "removed" && row.toRef.trim() &&
    !["reviewed_by", "review_round", "verdict", "discussed_in", "in_project", "built_by"].includes(row.kind) &&
    !isCommitReceipt(row) &&
    (row.fromId === item.id || row.kind === "decides" || (row.toType === "item" && row.toRef === item.id)));
  // Its parts and its story have places of their own on the page.
  const family = new Set([item.parent_id, ...readActionBoardItems().flatMap((row) => row.parent_id === item.id ? [row.id, row.ref] : row.id === item.parent_id ? [row.ref] : [])]);
  for (const row of rows) {
    if (["parent_of", "sub_task_of"].includes(row.kind) && family.has(row.fromId === item.id ? row.toRef : row.fromId)) continue;
    const { group, mark, name, hint, title } = boardMark(row, item);
    const auto = (row.origin ?? row.metadata?.origin) === "auto";
    const how = [title, auto ? `linked by Lens, ${humanAttributionRuleLabel(row.rule ?? row.metadata?.rule)}` : ""].filter(Boolean).join("; ");
    const removable = api?.removeBoardLink && row.fromId === item.id && (row.removable ?? row.metadata?.removable) === true;
    const movable = Boolean(api?.reattributeBoardLink && row.fromId === item.id && row.kind === "implemented_in");
    put(group, row.id, <>
      <MarkerMenu name={name} items={removable || movable ? <>
        {movable ? <DropdownMenuItem onSelect={() => setMoving({ id: row.id, name })}>Move to another {wordOf(item.egregoreProjectId)}…</DropdownMenuItem> : null}
        {removable ? <DropdownMenuItem onSelect={() => void attempt(async () => {
          const result = await api!.removeBoardLink!({ itemId: item.id, linkId: row.id, suppressAuto: auto });
          if (!result.removed) throw new Error("It could not be removed.");
          board.refresh();
        }, { said: `${name} is removed.`, undo: async () => {
          await api!.addBoardLink?.({ fromId: item.id, kind: row.kind, toType: row.toType, toRef: row.toRef,
            ...(row.toVersion ? { toVersion: row.toVersion } : {}), metadata: textsOf(row.metadata) });
          board.refresh();
        } })}>{auto ? "Remove, and do not link it again" : "Remove"}</DropdownMenuItem> : null}
      </> : undefined}>{mark}</MarkerMenu>
      {hint ? <small title={how || undefined}>{hint}</small> : null}
    </>);
  }
  for (const tag of boardTags(item)) put("Labels", tag, onPatch ? <MarkerWord name={tag}>
    <DropdownMenuItem onSelect={() => void attempt(() => onPatch({ labels: item.labels.filter((label) => label !== tag) }), {
      said: `${tag} is removed.`, undo: () => onPatch({ labels: item.labels }),
    })}>Remove</DropdownMenuItem>
  </MarkerWord> : <small>{tag}</small>);
  if (tests) put("Tests", "totals", <small>{tests.passed} passed, {tests.failed} failed</small>);
  if (item.linkedFile) put("Work", "file", <MarkerMenu name={item.linkedFile}>
    <FileChip path={item.linkedFile} written={item.linkedFile} label={item.linkedFile.split("/").pop() || item.linkedFile} />
  </MarkerMenu>);
  for (const [word, url] of [["pull request", item.linkedPullRequest], ["outside link", item.linkedIssue]]) {
    if (url) put("Work", word!, /^https?:\/\//i.test(url) ? <MarkdownPathLink href={url}>{url.split("/").filter(Boolean).slice(-2).join(" ")}</MarkdownPathLink>
      : <small>{word} {url}</small>);
  }
  if (item.branch) put("Work", "branch", <small>branch {item.branch}</small>);

  // A story and a part of one are two things: a ticket with parts, or with a story, gets no other.
  const canJoin = !item.idea && !item.parent_id && !readActionBoardItems().some((row) => row.parent_id === item.id);
  const waysOf = (kind: AddKind): Way[] => {
    const named = (names: Record<string, string>) => Object.entries(names).map(([value, label]) => ({ value, label: label.toLowerCase() }));
    if (kind === "mockup") return named(designKindNames).reverse();
    if (kind === "document") return [{ value: "", label: "document" }, ...(api?.addBoardLink ? named(documentKindNames) : [])];
    if (kind !== "ticket") return [];
    return [
      { value: "relates_to", label: "relates to" },
      ...(api?.addBoardLink && canJoin ? [{ value: "sub_task_of", label: "is part of" }] : []),
      ...LINK_KINDS.filter((way) => way.kind !== "relates_to").map(({ kind: value, label }) => ({ value, label })),
      ...(api?.addBoardLink ? named(ticketLinkNames).filter(({ value }) => value !== "sub_task_of" && !LINK_KINDS.some((way) => way.kind === value)) : []),
    ];
  };
  const save = async (kind: AddKind, text: string, way: string, intent: BoardIntent): Promise<boolean> => attempt(async () => {
    if (kind === "subtask") return onAddSubtask?.(text, intent);
    if (kind === "criterion") return onPatch?.({ acceptance_criteria: [item.acceptance_criteria.trimEnd(), `- ${text}`].filter(Boolean).join("\n") });
    if (kind === "label") return onPatch?.({ labels: [...new Set([...item.labels, ...text.split(",").map((word) => word.trim()).filter(Boolean)])] });
    if (kind === "decision") {
      const ref = /^(?:d-?)?([1-9]\d*)$/i.exec(text)?.[1];
      if (!ref) throw new Error("Write the decision's number.");
      // The board takes any number. One that names no decision would stand there and open nothing.
      await lookup!(`D-${ref}`).catch(() => { throw new Error(`There is no decision D-${ref}.`); });
      await addManualBoardLink(item, { kind: "decides", toType: "decision", toRef: `D-${ref}` });
      return board.refresh();
    }
    if (kind === "ticket") {
      const [target] = ticketsLike(text, item, way === "sub_task_of");
      if (!target) throw new Error(way === "sub_task_of" ? inWords(item.egregoreProjectId, "No open ticket of this project has that number or title.") : inWords(item.egregoreProjectId, "No ticket has that number or title."));
      const plain = LINK_KINDS.find((known) => known.kind === way);
      if (plain) return linked.addLink({ target_item_id: target.id, kind: plain.kind });
      await addManualBoardLink(item, { kind: way, toType: "item", toRef: target.id });
      return board.refresh();
    }
    if (kind === "work" && !/^https?:\/\//i.test(text)) return onPatch?.({ branch: text });
    if (kind === "work" && /\/(pull|merge_requests)\/\d+/.test(text)) return onPatch?.({ linkedPullRequest: text });
    const parsed = parseDocInput(text);
    if ("error" in parsed) throw new Error(parsed.error);
    if (way) {
      await addManualBoardLink(item, { kind: "documented_by", toType: parsed.kind === "url" ? "url" : "document", toRef: parsed.target, metadata: { docKind: way } });
      return board.refresh();
    }
    return linked.addDocument(parsed);
  });

  const offered = (Object.keys(ADD) as AddKind[]).filter((kind) => kind === "subtask" ? Boolean(onAddSubtask)
    : kind === "criterion" || kind === "label" || kind === "work" ? Boolean(onPatch)
      : kind === "mockup" ? Boolean(api?.addBoardLink) : kind === "decision" ? Boolean(api?.addBoardLink && lookup) : Boolean(api?.listAssociations));
  const lines = ORDER.filter((group) => groups.has(group));
  return <section className="ticket-belongings" aria-label="What belongs to it">
    {lines.length ? <dl>{lines.map((group) => <div key={group}>
      <dt>{group}</dt>
      <dd>{groups.get(group)!.map(({ key, node }) => <span key={key}>{node}</span>)}</dd>
    </div>)}</dl> : null}
    {linked.error || board.error ? <p role="alert">Lens could not read everything that belongs to it. <button type="button" onClick={() => {
      void linked.refresh();
      board.refresh();
    }}>Try again</button></p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {undo ? <p role="status">{undo.said} <button type="button" onClick={() => {
      const back = undo.undo;
      setUndo(null);
      void attempt(back);
    }}>Undo</button></p> : null}
    {moving ? <AddRow key={moving.id} label={`Move ${moving.name} to`} ask={`Number of the other ${wordOf(item.egregoreProjectId)}`} button="Move" onCancel={() => setMoving(null)}
      onAdd={async (text) => {
        const done = await attempt(async () => {
          const result = await api!.reattributeBoardLink!({ linkId: moving.id, toItemRef: text.toUpperCase(), fromItemRef: item.ref || item.id });
          if (!result.ok) throw new Error(result.message || "It could not be moved.");
          board.refresh();
        });
        if (done) setMoving(null);
      }} /> : null}
    {adding ? <AddRow key={adding.kind} label={inWords(item.egregoreProjectId, ADD[adding.kind].word)} ask={ADD[adding.kind].ask} button="Add" ways={waysOf(adding.kind)}
      suggest={adding.kind === "ticket" ? (text, way) => ticketsLike(text, item, way === "sub_task_of").map((row) => ({ value: row.ref ?? "", label: actionDisplayTitle(row) })) : undefined}
      onCancel={() => { setAdding(null); setError(null); }}
      onAdd={async (text, way) => { if (await save(adding.kind, text, way, adding.intent)) setAdding(null); }} />
      : offered.length ? <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button" className="ticket-quiet-action"><Plus aria-hidden="true" />Add</button></DropdownMenuTrigger>
        <DropdownMenuContent align="start" onCloseAutoFocus={(event) => event.preventDefault()}>
          {offered.map((kind) => <DropdownMenuItem key={kind} onSelect={() => {
            setError(null);
            setAdding({ kind, intent: captureBoardIntent(item.egregoreProjectId || "", item.id) });
          }}>{inWords(item.egregoreProjectId, ADD[kind].word)}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu> : null}
  </section>;
}

function MarkerWord({ name, children }: { name: string; children: ReactNode }) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><button type="button" className="ticket-word">{name}</button></DropdownMenuTrigger>
    <DropdownMenuContent align="start">{children}</DropdownMenuContent>
  </DropdownMenu>;
}

function AddRow({ label, ask, button, ways = [], suggest, onAdd, onCancel }: {
  label: string; ask: string; button: string; ways?: readonly Way[];
  suggest?: (text: string, way: string) => { value: string; label: string }[];
  onAdd: (text: string, way: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const [way, setWay] = useState(ways[0]?.value ?? "");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useFocusAfterMenu(field);
  const submit = async (event?: FormEvent, value = text) => {
    event?.preventDefault();
    if (!value.trim() || busy) return;
    setBusy(true);
    await onAdd(value.trim(), way);
    setBusy(false);
  };
  const found = suggest && text.trim() ? suggest(text, way) : [];
  return <form className="ticket-add" aria-label={label} onSubmit={(event) => void submit(event)} onKeyDown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  }}>
    {ways.length ? <select aria-label="How they are related" value={way} onChange={(event) => setWay(event.target.value)}>
      {ways.map(({ value, label: words }) => <option key={value} value={value}>{words}</option>)}
    </select> : null}
    <input ref={field} aria-label={label} placeholder={ask} value={text} disabled={busy} onChange={(event) => setText(event.target.value)} />
    <Button type="submit" size="sm" variant="primary" className="ticket-key" disabled={!text.trim() || busy}>{button}</Button>
    <IconButton type="button" size="icon-sm" variant="ghost" aria-label="Cancel" title="Cancel" onClick={onCancel}><X aria-hidden="true" /></IconButton>
    {found.length ? <ul>{found.map(({ value, label: title }) => <li key={value}>
      <button type="button" disabled={busy} onClick={() => void submit(undefined, value)}><b>{value}</b> {title}</button>
    </li>)}</ul> : null}
  </form>;
}

function ticketsLike(text: string, item: ActionItem, story = false): ActionItem[] {
  const words = text.trim().toLowerCase();
  const number = /^(?:t-)?(\d+)$/.exec(words)?.[1];
  const rows = readActionBoardItems().filter((row) => row.id !== item.id && row.ref &&
    (!story || (row.egregoreProjectId === item.egregoreProjectId && !row.parent_id && !row.idea && isOpen(row))));
  const exact = number ? rows.filter((row) => row.ref!.toLowerCase() === `t-${number}`) : [];
  return [...exact, ...rows.filter((row) => !exact.includes(row) && `${row.ref} ${actionDisplayTitle(row)}`.toLowerCase().includes(words))].slice(0, 6);
}

const textsOf = (metadata: Record<string, unknown> = {}) =>
  Object.fromEntries(Object.entries(metadata).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

const BACK: Record<string, string> = {
  parent_of: "sub_task_of", blocks: "blocked_by", duplicates: "duplicated_by", follow_up_of: "has_follow_up", causes: "caused_by",
};

/** One stored link as a marker, and the line it stands on. */
function boardMark(row: BoardLink, item: ActionItem): { group: Group; mark: ReactNode; name: string; hint: string; title?: string } {
  const outgoing = row.fromId === item.id;
  const target = outgoing ? row.toRef : row.fromId;
  const meta = row.metadata ?? {};
  const said = typeof meta.label === "string" && meta.label.trim() ? meta.label.trim() : "";
  const kind = outgoing ? row.kind : BACK[row.kind] ?? row.kind;
  const state = { draft: "draft", complete: "" }[String(row.docState ?? meta.docState ?? "complete")] ?? "";
  const words = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(", ");
  if (row.kind === "decides" || row.toType === "decision") {
    return { group: "Decisions", name: target, hint: "", mark: /^D-\d+$/.test(target) ? <DecisionChip alias={target} /> : <small>{said || "A decision"}</small> };
  }
  if (row.toType === "item") {
    const ticket = readActionBoardItems().find((candidate) => candidate.id === target || candidate.ref === target);
    const ref = ticket?.ref ?? (/^T-/.test(target) ? target : null);
    return {
      group: kind === "sub_task_of" ? "Part of" : "Related", name: ref ?? said, hint: linkName(kind).toLowerCase(),
      mark: ref ? <TicketChip alias={ref} /> : <small>{said || inWords(item.egregoreProjectId, "A ticket of another project")}</small>,
    };
  }
  const file = target.split("/").pop() || target;
  if (["file", "document", "mockup", "doc", "url", "evidence", "path"].includes(row.toType)) {
    const what = boardDocumentKind(row);
    const design = what === "mockup" || what === "design";
    const shownKind = design || ["documented_by", "document", "doc", "file", ""].includes(what) ? "" : linkName(what).toLowerCase();
    return {
      group: design ? "Mock-ups" : "Documents", name: said || file, hint: words(shownKind, linkVersion(row) && `at ${linkVersion(row)}`, state),
      mark: /^(?:https?|lens):\/\//i.test(target) ? <MarkdownPathLink href={target}>{said || file}</MarkdownPathLink>
        : <FileChip path={target} written={target} label={said || file} documentKind={design ? "mockup" : documentKind(what)} />,
    };
  }
  if (row.kind === "tested_by") return { group: "Tests", name: target, hint: "", mark: <code>{target}</code> };
  const short = shortSha(target);
  const made = ["agentName", "harness", "model"].flatMap((key) => typeof meta[key] === "string" && meta[key] ? [meta[key] as string] : []);
  return {
    group: "Work", name: short, title: made.join(", "), hint: words(["branch", "worktree", "pr"].includes(row.toType) ? linkName(row.toType).toLowerCase() : "", row.toVersion && `at ${shortSha(row.toVersion)}`, meta.agentName ? `by ${made[0]}` : ""),
    mark: item.egregoreProjectId && /^[0-9a-f]{7,64}$/i.test(target)
      ? <MarkdownPathLink href={`lens://project/${item.egregoreProjectId}/commit/${target}`}>{short}</MarkdownPathLink>
      : <code title={short === target ? undefined : target}>{short}</code>,
  };
}

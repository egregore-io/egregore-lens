# Nerve Center passage search

C45 extension for T-1138 phase 4.1. [Page admission](./nerve-center.md)
and the [page reader](./nerve-center.md#operator-review-of-a-page-revision)
remain authoritative for project-home documents.

## Scope

The Projects command `projects.project_docs_search` retains the default
case-insensitive substring path and exact legacy response. An explicit
`mode: "passages"` selects a second projection for the host operator.
The host supplies the caller and validates the exact project ID. This
projection covers current internal project-home pages in plans, docs and
reports. No attached repositories, generated indexes, templates, agent
memory, external report aliases, public editions or historical releases
are indexed. Never infer a grant from Markdown. Caller-supplied scope,
release, audience, file paths and identity fields are refused.

Reconcile the admitted set before ranking. Resolve folders and pages by
descriptor under the project root without following links. Admit only
regular single-link text files with canonical, addressable names. Recheck
candidate hashes against that project before returning any text. A page
read must match the hit's project, kind, slug and raw SHA-256 before the
reader uses its coordinates. A stale result requires a new search.

## Index and identities

The profile's Projects product store assigns opaque UUIDs to each active
project-home document, its current observed revision and its blocks.
The active path locates the document. An observed deletion retires the
binding. Do not infer a rename from matching bytes. Each observed change
of raw bytes gets a fresh revision UUID, including a restoration. Reuse
only exact, unambiguous blocks across revisions. Reordering a unique
paragraph or table row and renaming a parent heading preserve that block's
ID. Ambiguous duplicates receive fresh IDs when the source changes.
The current identity map holds hashes and IDs, with no body text or
authority to approve, publish or reassign comments.

A separate per-project SQLite FTS5 cache under Lens cache stores only
rebuildable current search data. Rebuilding from unchanged sources must
preserve identity. Parse changed files only. Refresh search entries only
for changed blocks, changed heading or table context, additions and
deletions. Track coordinate changes separately. Preserve code as a unit.
Omit frontmatter and include heading ancestry and table column labels in
the projection. Never write project files, Git history or notifications.
A query uses literal terms with BM25 after reconciliation. Arbitrary FTS
syntax is unavailable. Try the full conjunction first. Only after a miss
may a plain-language query drop common question words and try its remaining
terms together, then individually in BM25 order. A question naming a
ticket, decision or thread must always match every named identifier.
Do not broaden quoted or wildcard input. A later reranker can only reorder
admitted candidates.

## Result

Keep the existing result envelope. Each passage adds `source_id`
(`project-home`), `document_id`, `revision_id`, `block_id`, `block_kind`,
`heading_path`, `range`, `parent_range`, `access_scope_id` (`local-operator`)
and `audience` (`internal`). Both ranges carry one-based inclusive file
`start_line` and `end_line` and half-open UTF-8 `start_byte` and `end_byte`
excluding the final line terminator. The parent is the enclosing heading
through the end of its section, or the introductory body. The original
`line` field denotes the start of this passage. The original `sha256`
identifies the complete saved bytes including header and line endings.

Limit the query to 200 characters and return at most 50 hits with
160-character snippets. Bound indexing to 2,000 files, 512 KiB per page
and 16 MiB total. Skip incomplete pages. Report a truncated result when a
limit, unavailable source or concurrent change prevents full coverage.

## Optional ranking

In passage mode `ranking` defaults to `bm25`. Request `hybrid` to use the
installed offline model for the same authorized corpus. The response
identifies the ranking actually used as `bm25`, `hybrid` or
`bm25_fallback`. A missing model, incomplete scan or corpus above 512
blocks keeps the full lexical result order. Never mix embeddings across
projects, access scopes, audiences or editions. Any promoted candidate
must resolve in the current admitted set and pass the same file checks
before its snippet leaves the service.

# Nerve Center documentation coverage

T-1138 · Phase 3 · Projects owns documentation assessments under C45.
C37 owns ticket facts and associations. C44 owns repository bindings.

## Recording an assessment

An internal, trusted workflow supplies a project, operation ID, release,
feature, Board ticket ID, linked repository ID and full landed commit.
There is no public recording command. The source verifier must resolve the
ticket and repository in this project and prove the associated commit
reached main. A status, a hook delivery or a passing review cannot establish
that fact. Unverified candidates stay out of the merged count.

The workflow supplies the complete set of applicable guides, including
unchanged guides. An empty set leaves an assessment open unless the workflow
provides an exemption reason. A guide names its audience and relative C45
page. A verified guide requires an agent, verification receipt, immutable
page commit, content SHA-256 and cited blocks. Historical content comes from
C45 at the indicated page commit. The recorder checks the complete digest
and each cited block's one-based inclusive lines and UTF-8 digest, excluding
the final line terminator. Citations must match verified source evidence.
The workflow owns generation and verification receipts and must pass the
original evidence through for still-applicable passages.

Each write appends a complete immutable snapshot. A correction names the
preceding operation for this project, release, feature and ticket. Replaying
the same operation with the same inputs returns its original receipt.
Reusing an ID with changed inputs or superseding a stale snapshot fails.
The first assessment of a new release seals prior releases. A revert or
supersession is a fresh assessment with its own source commit. Preserve
earlier revisions and retire inapplicable guides in the new assessment.
No Board lifecycle or page mutations are part of this operation.

## Reading coverage

`projects.project_page_coverage` reads one project's ledger in a consistent
snapshot without installing tables. Restrict results to tickets and linked
repositories still in this project. Scope by release, feature, audience or
stable ticket ID. A kind and slug select a guide. An optional page commit
or SHA-256 selects a historical revision. Show all applicable guides on
matching ticket rows, so an open second guide remains visible. A ticket
or guide search spans releases unless one is specified. The overview
defaults to the latest release. The optional `state` filter applies to
rows before pagination. Totals always include every state in the selected
scope. `has_more` refers to the filtered rows. Return at most 50 rows of
24 KiB each after JSON escaping and 256 labels per release or feature
selector. Transport sends the whole result or refuses it.

Count one assessment per ticket, feature and release. An audience filter
evaluates the selected guides only. Project-wide unassessed and exempt
tickets stay visible. Every applicable guide must be verified for coverage.
Outstanding guides distinguish missing evidence, pending generation,
failed verification and pending review. Divide covered by covered plus
outstanding. Display “No applicable changes” for a zero denominator and
mark assessments incomplete while any remain open. Counts cover recorded
assessments only. An empty ledger cannot prove there were no merges.

### Entry points

The Documents index opens project coverage. The ticket's Work & tests
section opens that ticket's recorded guide revisions. Page history can
select the contributing tickets for a specific C45 commit. These reads
run on demand. Opening a recorded guide reads the named C45 blob, checks
its digest and renders a passive preview. Evidence for a paragraph names
its original line range, ticket and supporting immutable references.

The source verifier reuses the bounded local C44 repository reader.
Require an active Board link and a unique project resource or an explicit
verified resource. Resolve the landed commit on local main. A missing
workspace, ambiguous resource, removed link or unverifiable commit cannot
supply a verified source.

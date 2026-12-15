# Updating a guide after a merge

T-1138 · Phase 5 · Internal Projects workflow contract

An event can wake the existing workflow. The runtime owns execution,
retries and job identity. The workflow resolves the project, the ticket
and its repository using the [coverage verifier](nerve-coverage.md).
The planner neither subscribes to the bus nor records Board changes.
It has no public command or write capability.

## Inputs and evidence

The workflow passes the verified source proof and full landed commit.
It obtains one implementation excerpt and one test excerpt through
`read_artifact` in the admitted repository. Read the regular Git blob
from that commit, verify its object ID and keep the complete bytes and
SHA-256. The working tree and later tip cannot supply either excerpt.
The design excerpt comes from the exact approved mock version. Its
reference, version and digest must match a Board receipt. The workflow
selects only passages cleared for the intended audience.

`plan_update` recomputes all three content digests and verifies quoted
passages. Return their original line numbers and hashes, without raw
files. Store these references with the workflow outcome. Pass the
resulting block and its verified commit and mock evidence to coverage
after C45 confirms the guide revision. A test file alone cannot prove
that a test passed. Only a trusted workflow that validated the examples
and claims against this exact input may supply a verification receipt.

## Editing boundary

Create user and developer guides as separate `docs` pages from the
`note` template. The frontmatter binds the audience, slug and ownership.
Replace only the text between the named top-level Markdown comments
`<!-- lens:generated main -->` and `<!-- /lens:generated main -->`.
Verify the last published block digest before replacing anything. A
missing marker, duplicate target or changed passage is a conflict.
Keep every other byte, including manual additions and line endings.
Historical documents cannot be targets. Cite the new block by one-based
inclusive lines and SHA-256 without its final line terminator.

## Outcomes

* `preview` shows the deterministic extraction. The first run uses a copy.
* `pending_review` keeps collaborative edits and separately proposed prose
  for a person. Treat proposal text as inert. Never include it in automatic
  output.
* `ready` means the generated block has a verification receipt, passes
  page validation and qualifies under the generated-content policy. The
  publisher still checks the current job order, project and exact C45
  base using `create_only` or `expected_sha256`.
* `unchanged` preserves the current page and records applicable evidence.
* `exempt` records a specific reason supplied by the workflow.

Failures distinguish `missing_evidence`, `failed_verification` and
`conflict`. Keep the last verified guide visible. The publisher persists
these outcomes and the exemption reason without logging document contents.
Every outcome leaves the development ticket and historical material intact.

## Publication and recovery

Only an existing trusted workflow may invoke `run_update`. A Board delivery
is a wake-up signal. Reconcile it or a missed event with `replay_requests`
using the durable project link and the workflow's pinned binding. Ignore
documentation-only commits. An explicit generated policy and an enrolled
C45 history are required to publish. Preview, unverified edits and proposals
stay off the page. Generation can pause per project without changing tickets.

The project ledger binds each operation ID to one request digest. Prepare
all targets before any save. Record intended digests and passage coordinates
before entering the normal C45 conditional writer. Each page is independently
atomic. An interruption can leave some pages saved. On retry, verify those
revisions and resume the remaining writes. Append coverage only after every
target matches. Refuse stale input, including an older merge received late.
Retain outstanding outcomes separately from the latest verified coverage.
No raw proposal, design, source file or page belongs in the operation ledger.

## Runtime integration

The synchronous `process_guide_event(project_id, bindings, event=event)`
entry runs on the existing workflow worker. Omit the event to reconcile a
missed delivery, including after a restart. Each result names the original
ticket and the verification or publication state. Only a preview or a
review result contains proposed guide text. Keep these results private to
the initiating workflow. The adapter never installs hooks or infers a policy.

A binding specifies a project repository ID, Board ticket ID, feature,
release, exact commit and one guide per audience. Each guide supplies
a slug, title, audience, author, base page and block digests, three evidence
descriptors and, when verified, the trusted verification reference. The
recorded author field is `agent`. Use null base digests only for creation.
For an exemption use an empty guide list with a nonempty reason. Use the
prior assessment ID as `previous_id` for changes in the same release.
Changing policy or evidence creates a new request. The workflow can call
`pause_generation` and inspect `outstanding_runs` without changing a ticket.
See the [isolated workflow test](../../src-tauri/src-python/lens/domains/projects/tests/test_guide_pipeline.py)
for the full request and recovery checks.

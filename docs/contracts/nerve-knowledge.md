# Nerve Center knowledge explorer

Phase 6 projects a graph from [coverage](./nerve-coverage.md) and the
project's Board. The [C45 operator boundary](./nerve-center.md#operator-review-of-a-page-revision)
applies to reads and reviews. The host selects the profile. A request
can name only an exact project, release and feature. These internal
views grant no publication, runtime, approval or Board authority.

## Facts and scope

`projects.project_knowledge` defaults to the latest visible release and
the first feature. Read one consistent store snapshot. Scope the latest
assessment for each ticket and feature to a currently admitted Board ticket
and repository binding before generating facets, edges or explanations.
Exclude reverted proof. Each link carries the selected release via the
response, the originating ticket and landed commit, an explanation and
a typed target. The v1 vocabulary comprises features, components, APIs,
decisions, tickets, tests, releases and documents. Component and API
relationships require explicit typed evidence. Neither file names nor
a project's vocabulary establish them. Only verified guides supply
documentation links. Current decision references must resolve to an
active Board decision link. A sealed release preserves its original
citation while the decision and ticket remain in the project.

## Candidates and judgments

Shared evidence generates a directed dependency candidate. Its ID binds
the project, release, direction, both assessments and the common evidence.
Inference has its own list and cannot change the graph. On the current
release only, `projects.project_knowledge_review` requires a candidate from
the selected feature, the observed revision and explicit confirmation.
A transaction rechecks admission, release, revision and state. Accept or
reject a pending candidate. Merge a pending duplicate only into an accepted
edge with the same endpoints. Retire an accepted edge. There is no caller
identity field. Store timestamped judgments in the Projects product store.
Keep past judgments when an assessment changes. A new evidence identity
requires a new review. Retiring an edge also removes its merged support
from traversal. No operation edits coverage, decisions or source files.

Follow accepted dependencies up to three hops with cycle detection.
Return the intermediate feature names in `via`. Also list directly affected
dependents. An incoming edge is a projection of the same reviewed direction.
An edge never conveys authority to change the underlying ruling. A review
is effective from its event until the next event for that candidate within
the release. Rebuilding search has no effect on these events.

## Names and bounds

A trusted project workflow can record an explicit rename at a new release
when the same admitted ticket supports the old and new labels. Require the
current graph revision. Keep both receipts and resolve aliases only while
both are admitted. No label matching or automatic migration of judgments
across releases. A decision replacement belongs to the Board and appears
through a new assessment. The explorer has no decision edit command.

The response contains at most 256 release labels, 256 feature labels,
160 links and 100 candidates. Cap a projection at 512 assessments and
2,048 dependency candidates. Mark incomplete projections truncated and
disable review. A bare read never creates tables. No search index is a
source of truth.

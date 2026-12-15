# C45 · Offline guide releases

T-1138 Phase 7. Projects owns a deterministic, local export function. It has
no IPC entry point, startup hook, scheduler, project write or deployment.
The operator's existing workflow owns source verification, access policy
and approval. A successful [guide update](nerve-updates.md) or a page
review alone grants no permission to distribute content.

## Inputs

The trusted workflow supplies one project, a numeric dotted release and
the exact UTF-8 contents of verified C45 docs. Each input names its
audience, slug, project, page commit, source commit, digest and verification
receipt. Use the [coverage verifier](nerve-coverage.md) before admitting
source evidence. Copy-only tests use isolated receipts. The export module
has no authority to mint receipts, contact a repository or read live pages.

A separate release approval explicitly binds each of those fields to the
release, visibility and approved asset, component and example pins. User
and developer guides require public clearance. Internal guides have their
own edition and require internal clearance. Missing, stale, ambiguous or
extra approvals fail the entire build. Never infer approval from Markdown.
The caller must exclude confidential prose, examples and imagery before
granting clearance. Pattern matching cannot classify arbitrary secrets.

## Static projection

Only explicitly admitted guide bodies enter the edition. Drop frontmatter
and standalone comments. Reject private record references, raw active
content, undeclared components, external or broken links and unverified
examples. Page links resolve only within their own edition. Decode and
re-encode declared PNG images without source metadata. Render approved
version 1 components as reviewed plain text, even if their provider is
missing. No provider or example runs. Search entries contain only rendered
edition text and relative destinations.

## Versioning

Use a dedicated private directory in the isolated workspace. A release
directory is immutable after its staged rename. Its private manifest pins
the source and document commits, content and approval digests, audiences,
example and asset hashes, component versions and output files. Each
edition is independently readable from its index. Only distribute an
individual approved public edition directory. Keep the container, manifest
and internal edition inaccessible to readers.

Building never selects a release. Selecting or rolling back requires the
trusted manifest digest and the expected current digest. Recheck the
complete destination before an atomic pointer replacement. Refuse missing,
modified, extra or linked files. No version is deleted. A stale request,
invalid input or failed verification leaves the active pointer unchanged.

## Invocation and proof

Call code in `lens.domains.projects.guide_release` from the isolated
workflow. `export_release(output, project_id=…, release=…, guides=…,
approvals=…, assets=…)` returns the release and manifest SHA-256.
`select_release(output, **receipt, expected_current=…)` requires the
previously selected manifest digest or `None` for the first selection.
Create the dedicated empty directory with mode 0700. The current
implementation uses a local POSIX directory lock.

Each guide uses the verified `docs` content, its C45 commit in `revision`,
the full implementation commit in `source_commit`, and a verification
reference. The trusted approval repeats those identifiers, the SHA-256
of the full UTF-8 source and the audience. It records `approved=true`,
the destination release and visibility. The workflow provides these pins
when present.

* `components` maps BottomLine, StageTrack or lens.plugins.nexus.agent-activity
  to a reviewed version number and a plain-text fallback.
* `assets` maps each referenced relative PNG path to its exact input
  SHA-256. The separate release asset map holds those bytes.
* `examples` lists SHA-256 values for verified fenced examples in source
  order, including the Markdown parser's final newline.

The test `test_two_version_offline_pilot_and_guarded_rollback` creates
isolated source and guide repositories with synthetic release approvals.
Run under `scripts/test-python -s` with `LENS_TEST_KEEP_SANDBOX=1` to
retain the copy. The `NERVE_OFFLINE_PILOT` line gives its directory and
receipts. Open each `<release>/<audience>/index.html` independently.
Both releases remain present after the pointer returns to version 1.0.
The pilot carries no approval for the separate Agent identities drafts.

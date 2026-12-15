"""Project one admitted coverage release into typed facts and reviewable hypotheses."""
from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
import hashlib
import json

from lens.schemas.projects import KnowledgeLink, ProjectCoverageRow


def digest(*parts) -> str:
    return hashlib.sha256(json.dumps(parts, separators=(",", ":"), ensure_ascii=True).encode()).hexdigest()


@dataclass(frozen=True)
class Assessment:
    operation: str
    row: ProjectCoverageRow


# Evidence kinds come from the assessment. Never infer types from labels or paths.
_TYPES = {
    "component": ("component", "implemented by"),
    "api": ("api", "uses"),
    "decision": ("decision", "governed by"),
    "test_case": ("test", "tested by"),
    "test": ("test", "tested by"),
    "document": ("document", "references"),
    "doc": ("document", "references"),
}


def _facts(assessment: Assessment):
    row = assessment.row
    yield "ticket", "changed by", row.ticket_ref, row.title[:200], ("ticket", row.ticket_id)
    yield "release", "shipped in", row.release, "Recorded merge assessment", None
    for guide in row.guides:
        if guide.state == "verified":
            page = f"{guide.kind}/{guide.slug}.md"
            yield ("document", "documented in", page, f"{guide.audience} guide at {guide.commit}",
                   ("guide", page, guide.commit, guide.sha256))
    for item in row.evidence:
        if item.kind not in _TYPES:
            continue
        kind, relation = _TYPES[item.kind]
        proof = f"{row.ticket_ref} cites {item.ref}"
        if item.version:
            proof += f" at {item.version}"
        yield kind, relation, item.ref, proof, (kind, item.ref, item.version, item.sha256)


def project_graph(project_id, release, assessments, observed):
    """An evidence group yields proposals only. It never becomes traversal authority."""
    facts = defaultdict(list)
    common = defaultdict(dict)
    for item in assessments:
        row = item.row
        for kind, relation, label, reason, proof in _facts(item):
            facts[row.feature].append(KnowledgeLink(
                id=digest(project_id, item.operation, relation, label, proof), source=row.feature,
                target=label, kind=kind, relation=relation, reason=reason, ticket_ref=row.ticket_ref,
                commit=row.commit, state="verified", origin="coverage",
            ))
            if proof:
                common[proof].setdefault(row.feature, item)
        common[("merge", row.repository_id, row.commit)].setdefault(row.feature, item)

    candidates = {}
    for proof, group in common.items():
        if len(group) < 2:
            continue
        for source, left in group.items():
            for target, right in group.items():
                if source == target:
                    continue
                if len(candidates) >= 2048:
                    return facts, candidates, True
                key = digest("dependency-v1", project_id, release, source, target,
                             left.operation, right.operation, proof)
                state, merge = observed.get(key, ("pending", None))
                evidence = proof[1]
                if proof[0] == "merge":
                    evidence = proof[2]
                elif proof[0] == "ticket":
                    evidence = left.row.ticket_ref
                elif proof[0] == "guide":
                    evidence += " at " + proof[2]
                reason = (f"{left.row.ticket_ref} and {right.row.ticket_ref} share "
                          f"{proof[0]} {evidence}. Target commit {right.row.commit}.")
                candidates[key] = KnowledgeLink(
                    id=key, source=source, target=target, relation="depends on", kind="feature",
                    reason=reason, ticket_ref=left.row.ticket_ref, commit=left.row.commit,
                    origin="inferred" if state == "pending" else "reviewed", state=state, merged_into=merge,
                )
    return facts, candidates, False


def impact(feature, facts, candidates):
    """Follow reviewed edges only. Label the shortest path and stop on cycles."""
    edges = defaultdict(list)
    for link in candidates.values():
        if link.state == "accepted":
            edges[link.source].append(link)
            if link.target == feature:
                yield link.model_copy(update={"source": feature, "target": link.source, "relation": "required by"})
    queue = deque([(feature, [])])
    visited = {feature}
    while queue:
        source, via = queue.popleft()
        for link in edges[source]:
            if link.target in visited:
                continue
            visited.add(link.target)
            yield link.model_copy(update={"via": via})
            if len(via) + 1 < 3:
                queue.append((link.target, via + [link.target]))
    yield from facts[feature]

"""A reusable project composition must be approved at exactly its current revision."""
import pytest

from lens.domains.projects.tests.test_action_decisions import _dispatch, _project, events

FRAGMENT = '''---
label: Handoff
section: documents
plugins: []
---
# {{title}}

<PageComponent name="Handoff" version="1" source="page" inputs="agent,task">
  <BottomLine text="{{agent}} owns {{task}}." />
  <StageTrack />
</PageComponent>

<Local name="Handoff" version="1" agent="Timber" task="the reader" />
'''


def test_only_the_reviewed_fragment_is_reusable(events, tmp_path, monkeypatch):
    monkeypatch.setattr("lens.domains.projects.page_templates.emit_change", lambda *a, **k: None)
    project_id = _project().id
    key = "component-handoff"
    target = {"project_id": project_id, "slug": key, "kind": "templates"}

    def current():
        result = _dispatch("projects.project_page_templates", {"project_id": project_id})
        return next(t for t in result.templates if t.id == key)

    original = _dispatch("projects.project_doc_write", {**target, "content": FRAGMENT, "create_only": True})
    pending = current()
    assert not pending.approved and not pending.approved_content
    assert pending.pending_content == FRAGMENT
    review = {"project_id": project_id, "template": key, "confirmed": True, "sha256": original.sha256}
    _dispatch("projects.project_page_template_review", review)
    assert current().approved_content == FRAGMENT
    _dispatch("projects.project_doc_write", {
        **target, "content": FRAGMENT.replace("Timber", "Alex"), "expected_sha256": original.sha256,
    })
    assert not current().approved_content
    with pytest.raises(RuntimeError, match="changed"):
        _dispatch("projects.project_page_template_review", review)
    assert not current().approved


def test_template_fields_and_local_inputs_have_separate_scope():
    from lens.domains.projects.page_templates import _fill, _fill_fields
    result = _fill_fields(_fill(FRAGMENT, {"title": "Sample", "agent": "Default"}), {"task": "Unrelated"})
    assert "# Sample" in result
    assert "{{agent}} owns {{task}}" in result

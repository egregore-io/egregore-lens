import os
import time

from lens.domains.logs.core.generic import parse_generic_line
from lens.domains.logs.core.ingest import chunk_lines, redact_for_embedding
from lens.domains.logs.core.records import LogParseContext
from lens.domains.logs.egregore.parser import parse_egregore_line
from lens.domains.logs.egregore_lens.parser import parse_lens_line
from lens.domains.logs.lens_data.parser import parse_data_line
from lens.domains.logs.lens_interactions.parser import parse_interaction_line
from lens.domains.logs.lens_renderer.parser import parse_renderer_line


def parse_generic_for_test(
    source_id: str,
    source_path: str | None,
    line_number: int | None,
    byte_offset: int | None,
    raw: str,
    *,
    seen_at: str,
):
    return parse_generic_line(
        LogParseContext(
            source_id=source_id,
            source_path=source_path,
            line_number=line_number,
            byte_offset=byte_offset,
            seen_at=seen_at,
        ),
        raw,
    )


def parse_lens_for_test(
    source_id: str,
    source_path: str | None,
    line_number: int | None,
    byte_offset: int | None,
    raw: str,
    *,
    seen_at: str,
):
    return parse_lens_line(
        LogParseContext(source_id, source_path, line_number, byte_offset, seen_at),
        raw,
    )


def parse_egregore_for_test(
    source_id: str,
    source_path: str | None,
    line_number: int | None,
    byte_offset: int | None,
    raw: str,
    *,
    seen_at: str,
):
    return parse_egregore_line(
        LogParseContext(source_id, source_path, line_number, byte_offset, seen_at),
        raw,
    )


def parse_interaction_for_test(
    source_id: str,
    source_path: str | None,
    line_number: int | None,
    byte_offset: int | None,
    raw: str,
    *,
    seen_at: str,
):
    return parse_interaction_line(
        LogParseContext(source_id, source_path, line_number, byte_offset, seen_at),
        raw,
    )


def _content_hash_for_message(message: str) -> str:
    return parse_generic_line(
        LogParseContext(
            "hash-check",
            None,
            1,
            0,
            "2026-06-30T18:28:49Z",
        ),
        message,
    ).content_hash


def test_generic_parser_extracts_json_line_fields():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=4,
            byte_offset=128,
            seen_at="2026-06-30T10:00:00Z",
        ),
        '{"timestamp":"2026-06-30T09:59:59Z","level":"warn","component":"sync.worker","message":"retry scheduled","session_id":"s1"}',
    )

    assert line.source_id == "extension"
    assert line.timestamp_text == "2026-06-30T09:59:59Z"
    assert line.timestamp_sort == "2026-06-30T09:59:59Z"
    assert line.level == "WARN"
    assert line.component == "sync.worker"
    assert line.message == "retry scheduled"
    assert line.session_id == "s1"
    assert line.content_hash


def test_generic_parser_keeps_unknown_lines_conservative():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=5,
            byte_offset=256,
            seen_at="2026-06-30T10:00:00Z",
        ),
        "unstructured text that should not be split",
    )

    assert line.level == "LOG"
    assert line.component is None
    assert line.timestamp_text is None
    assert line.message == "unstructured text that should not be split"


def test_egregore_parser_extracts_time_level_component_message():
    line = parse_egregore_line(
        LogParseContext(
            "egregore",
            "/tmp/egregore-debug.log",
            10,
            500,
            "2026-06-30T10:28:49Z",
        ),
        "18:28:48.703 DEBUG egregore.core.agent.base: Tool system initialized for agent 6b0e55fb",
    )

    assert line.timestamp_text == "18:28:48.703"
    assert line.timestamp_sort == "2026-06-30T18:28:48.703"
    assert line.level == "DEBUG"
    assert line.component == "egregore.core.agent.base"
    assert line.message == "Tool system initialized for agent 6b0e55fb"
    assert line.content_hash == _content_hash_for_message(
        "Tool system initialized for agent 6b0e55fb"
    )


def test_egregore_parser_uses_local_seen_at_date_for_time_only_sort():
    previous_tz = os.environ.get("TZ")
    os.environ["TZ"] = "Asia/Manila"
    if hasattr(time, "tzset"):
        time.tzset()
    try:
        line = parse_egregore_line(
            LogParseContext(
                "egregore",
                "/tmp/egregore-debug.log",
                10,
                500,
                "2026-06-29T16:28:49Z",
            ),
            "00:28:48.703 DEBUG egregore.core.agent.base: Tool system initialized",
        )

        assert line.timestamp_sort == "2026-06-30T00:28:48.703"
    finally:
        if previous_tz is None:
            os.environ.pop("TZ", None)
        else:
            os.environ["TZ"] = previous_tz
        if hasattr(time, "tzset"):
            time.tzset()


def test_lens_parser_extracts_datetime_level_component_message():
    line = parse_lens_line(
        LogParseContext(
            "egregore-lens",
            "/tmp/lens.log",
            11,
            700,
            "2026-06-30T10:02:04Z",
        ),
        "2026-06-30 10:02:03,456 INFO lens.runtime: session_id=s1 bridge ready",
    )

    assert line.timestamp_text == "2026-06-30 10:02:03,456"
    assert line.timestamp_sort == "2026-06-30T10:02:03.456"
    assert line.level == "INFO"
    assert line.component == "lens.runtime"
    assert line.message == "session_id=s1 bridge ready"


def test_interaction_parser_extracts_dev_ndjson_fields():
    line = parse_interaction_line(
        LogParseContext(
            "lens-interactions",
            "/tmp/lens-interactions.ndjson",
            7,
            512,
            "2026-06-30T10:02:04Z",
        ),
        '{"t":1782813723456,"at":"10:02:03.456","category":"click","message":"pointerdown","session_id":"s1","details":{"surfaceId":"logs","paneId":"bottom"}}',
    )

    assert line.source_id == "lens-interactions"
    assert line.timestamp_text == "10:02:03.456"
    assert line.timestamp_sort == "2026-06-30T10:02:03.456Z"
    assert line.level == "INFO"
    assert line.component == "lens.interaction.click"
    assert line.logger == "lens.interaction.click"
    assert line.session_id == "s1"
    assert line.message == "click · pointerdown"
    assert line.content_hash == line.raw_hash


def test_data_parser_extracts_dev_dataflow_ndjson_fields():
    line = parse_data_line(
        LogParseContext(
            "lens-data",
            "/tmp/lens-data.ndjson",
            8,
            700,
            "2026-06-30T10:02:04Z",
        ),
        '{"t":1782813723456,"at":"10:02:03.456","dir":"recv","channel":"agui:RUN_STARTED","corr":"s1","seq":12,"payload":{"type":"RUN_STARTED"}}',
    )

    assert line.source_id == "lens-data"
    assert line.timestamp_text == "10:02:03.456"
    assert line.timestamp_sort == "2026-06-30T10:02:03.456Z"
    assert line.level == "LOG"
    assert line.component == "lens.data.agui.RUN_STARTED"
    assert line.logger == "lens.data.agui.RUN_STARTED"
    assert line.session_id == "s1"
    assert line.message == "recv/agui:RUN_STARTED corr=s1 seq=12"
    assert line.content_hash == line.raw_hash


def test_renderer_parser_extracts_dev_renderer_ndjson_fields():
    line = parse_renderer_line(
        LogParseContext(
            "lens-renderer",
            "/tmp/lens-renderer.ndjson",
            9,
            900,
            "2026-06-30T10:02:04Z",
        ),
        '{"t":1782813723456,"at":"10:02:03.456","level":"WARN","component":"lens.layout","message":"slot lock forced closed","session_id":"s1","details":{"region":"bottom"}}',
    )

    assert line.source_id == "lens-renderer"
    assert line.timestamp_text == "10:02:03.456"
    assert line.timestamp_sort == "2026-06-30T10:02:03.456Z"
    assert line.level == "WARN"
    assert line.component == "lens.layout"
    assert line.logger == "lens.layout"
    assert line.session_id == "s1"
    assert line.message == "slot lock forced closed"
    assert line.content_hash == line.raw_hash
    assert line.session_id == "s1"


def test_generic_parser_extracts_common_text_before_inline_metadata():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=6,
            byte_offset=320,
            seen_at="2026-06-30T10:02:04Z",
        ),
        "2026-06-30 10:02:03,456 INFO lens.runtime: session_id=s1 bridge ready",
    )

    assert line.timestamp_text == "2026-06-30 10:02:03,456"
    assert line.level == "INFO"
    assert line.component == "lens.runtime"
    assert line.session_id == "s1"
    assert line.message == "session_id=s1 bridge ready"


def test_generic_parser_extracts_inline_agent_id_from_common_text():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=6,
            byte_offset=320,
            seen_at="2026-06-30T10:02:04Z",
        ),
        (
            "2026-06-30 10:02:03,456 INFO lens.runtime: "
            "session_id=s1 agent_id=a1 task_id=t1 bridge ready"
        ),
    )

    assert line.session_id == "s1"
    assert line.agent_id == "a1"
    assert line.task_id == "t1"


def test_generic_parser_ignores_unrelated_metadata_suffixes():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=7,
            byte_offset=384,
            seen_at="2026-06-30T10:02:04Z",
        ),
        "parent_session_id=s-parent not_task_id=t-false queued",
    )

    assert line.session_id is None
    assert line.task_id is None


def test_generic_parser_ignores_schema_annotation_metadata_fields():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=8,
            byte_offset=448,
            seen_at="2026-06-30T10:02:04Z",
        ),
        '{"message":"schema","session_id":"Optional[str]","task_id":"Any"}',
    )

    assert line.session_id is None
    assert line.task_id is None


def test_generic_parser_ignores_schema_annotation_metadata_matches():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=10,
            byte_offset=576,
            seen_at="2026-06-30T10:02:04Z",
        ),
        "session_id: typing.Optional[str] task_id: Optional[str]",
    )

    assert line.session_id is None
    assert line.task_id is None


def test_generic_parser_rejects_schema_type_fragments_as_ids():
    ctx = LogParseContext(
        source_id="extension",
        source_path="/tmp/ext.log",
        line_number=11,
        byte_offset=640,
        seen_at="2026-06-30T10:02:04Z",
    )

    cases = [
        "session_id: typing.Union[str, None]",
        "task_id: Annotated[str, ...]",
        "session_id: FieldInfo(annotation=str)",
    ]

    for raw in cases:
        line = parse_generic_line(ctx, raw)
        assert line.session_id is None
        assert line.task_id is None


def test_generic_parser_rejects_structured_metadata_values():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=13,
            byte_offset=768,
            seen_at="2026-06-30T10:02:04Z",
        ),
        '{"message":"schema","session_id":{"anyOf":[{"type":"string"},{"type":"null"}]},"task_id":["task-7"]}',
    )

    assert line.session_id is None
    assert line.task_id is None


def test_generic_parser_keeps_real_runtime_ids():
    ctx = LogParseContext(
        source_id="extension",
        source_path="/tmp/ext.log",
        line_number=12,
        byte_offset=704,
        seen_at="2026-06-30T10:02:04Z",
    )

    line = parse_generic_line(ctx, "session_id=abc.def:123 task_id=task-7")

    assert line.session_id == "abc.def:123"
    assert line.task_id == "task-7"


def test_generic_parser_treats_dash_runtime_context_as_empty():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=14,
            byte_offset=832,
            seen_at="2026-06-30T10:02:04Z",
        ),
        "session_id=- agent_id=- task_id=- branch_id=- ready",
    )

    assert line.session_id is None
    assert line.agent_id is None
    assert line.task_id is None
    assert line.branch_id is None


def test_generic_parser_keeps_logfmt_without_message_compact():
    line = parse_generic_line(
        LogParseContext(
            source_id="extension",
            source_path="/tmp/ext.log",
            line_number=9,
            byte_offset=512,
            seen_at="2026-06-30T10:02:04Z",
        ),
        "level=INFO event=start session_id=s1",
    )

    assert line.level == "INFO"
    assert line.session_id == "s1"
    assert line.message == "event=start session_id=s1"


def test_parse_lens_line_with_session_metadata():
    raw = "2026-06-30 10:02:03,456 INFO lens.runtime: session_id=session-1 task_id=task-7 bridge ready"

    line = parse_lens_for_test(
        "lens",
        "/tmp/lens.log",
        12,
        400,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.source_id == "lens"
    assert line.line_number == 12
    assert line.byte_offset == 400
    assert line.level == "INFO"
    assert line.logger == "lens.runtime"
    assert line.session_id == "session-1"
    assert line.task_id == "task-7"
    assert line.message == "session_id=session-1 task_id=task-7 bridge ready"
    assert line.raw == raw


def test_parse_lens_line_ignores_schema_type_annotations_as_session_ids():
    raw = (
        "2026-06-30 10:02:03,456 DEBUG openai._base_client: "
        "Request options: {'json_data': {'properties': {'session_id': "
        "{'anyOf': [{'type': 'string'}, {'type': 'null'}], 'title': 'Session Id'}}}} "
        "session_id: Optional[str]"
    )

    line = parse_lens_for_test(
        "lens",
        "/tmp/lens.log",
        12,
        400,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.session_id is None


def test_lens_parse_line_ignores_typing_optional_session_id_fragment():
    raw = "2026-06-30 10:02:03,456 DEBUG openai._base_client: session_id: typing.Optional[str]"

    line = parse_lens_for_test(
        "lens",
        "/tmp/lens.log",
        12,
        400,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.session_id is None


def test_lens_parse_line_rejects_schema_type_fragments_as_ids():
    cases = [
        "session_id: typing.Union[str, None]",
        "task_id: Annotated[str, ...]",
        "session_id: FieldInfo(annotation=str)",
    ]

    for raw in cases:
        line = parse_lens_for_test(
            "lens",
            "/tmp/lens.log",
            12,
            400,
            f"2026-06-30 10:02:03,456 DEBUG openai._base_client: {raw}",
            seen_at="2026-06-30T10:02:04Z",
        )

        assert line.session_id is None
        assert line.task_id is None


def test_lens_parse_line_rejects_schema_dict_list_metadata_fragments():
    raw = (
        "2026-06-30 10:02:03,456 DEBUG openai._base_client: "
        "session_id: dict(anyOf=[{'type': 'string'}]) task_id: list[str]"
    )

    line = parse_lens_for_test(
        "lens",
        "/tmp/lens.log",
        12,
        400,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.session_id is None
    assert line.task_id is None


def test_parse_malformed_line_preserves_raw():
    raw = "not a formatted line"

    line = parse_lens_for_test(
        "lens",
        "/tmp/lens.log",
        1,
        0,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.level == "LOG"
    assert line.logger is None
    assert line.sent_at is None
    assert line.message == raw
    assert line.raw == raw


def test_parse_egregore_debug_line():
    raw = (
        "18:28:55.255 INFO  egregore.core.agent.base: "
        "Agent 60e8d0bf initialized: ProviderInfo(name=egregore-provider:deepseek-v4-pro)"
    )

    line = parse_egregore_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        9,
        900,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.source_id == "egregore"
    assert line.level == "INFO"
    assert line.logger == "egregore.core.agent.base"
    assert line.sent_at == "18:28:55.255"
    assert line.message.startswith("Agent 60e8d0bf initialized")
    assert line.agent_id == "60e8d0bf"


def test_parse_egregore_debug_line_with_printed_agent_id_metadata():
    raw = (
        "18:28:55.255 INFO  egregore.providers.core.provider: "
        "session_id=s1 agent_id=a1 [WIRE] role=tool"
    )

    line = parse_egregore_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        10,
        950,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.session_id == "s1"
    assert line.agent_id == "a1"
    assert line.message == "session_id=s1 agent_id=a1 [WIRE] role=tool"


def test_parse_egregore_stamped_runtime_context_line():
    raw = (
        "09:03:51.123 INFO  egregore.core.agent.base.controller "
        "session_id=session-direct agent_id=agent-direct task_id=abcd1234 "
        "branch_id=main Started execution abcd1234 for agent agent-direct"
    )

    line = parse_egregore_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        11,
        1000,
        raw,
        seen_at="2026-06-30T01:03:52Z",
    )

    assert line.timestamp_text == "09:03:51.123"
    assert line.timestamp_sort == "2026-06-30T09:03:51.123"
    assert line.level == "INFO"
    assert line.component == "egregore.core.agent.base.controller"
    assert line.logger == "egregore.core.agent.base.controller"
    assert line.session_id == "session-direct"
    assert line.agent_id == "agent-direct"
    assert line.task_id == "abcd1234"
    assert line.branch_id == "main"
    assert line.message == "Started execution abcd1234 for agent agent-direct"


def test_parse_egregore_stamped_placeholder_context_is_not_indexed():
    raw = (
        "09:03:52.124 DEBUG egregore.core.agent.base "
        "session_id=- agent_id=- task_id=- branch_id=- Tool system initialized"
    )

    line = parse_egregore_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        12,
        1100,
        raw,
        seen_at="2026-06-30T01:03:53Z",
    )

    assert line.session_id is None
    assert line.agent_id is None
    assert line.task_id is None
    assert line.branch_id is None
    assert line.message == "Tool system initialized"


def test_parse_egregore_stamped_content_hash_ignores_context_fields():
    first = parse_egregore_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        13,
        1200,
        (
            "09:03:53.125 INFO  egregore.providers.core.provider "
            "session_id=s1 agent_id=a1 task_id=t1 branch_id=b1 Provider bridge ready"
        ),
        seen_at="2026-06-30T01:03:54Z",
    )
    second = parse_egregore_for_test(
        "egregore",
        "/tmp/egregore-debug.log",
        14,
        1300,
        (
            "09:03:54.126 INFO  egregore.providers.core.provider "
            "session_id=s2 agent_id=a2 task_id=t2 branch_id=b2 Provider bridge ready"
        ),
        seen_at="2026-06-30T01:03:55Z",
    )

    assert first.message == "Provider bridge ready"
    assert second.message == "Provider bridge ready"
    assert first.content_hash == second.content_hash
    assert first.content_hash == _content_hash_for_message("Provider bridge ready")


def test_parse_generic_logfmt_line_with_session_metadata():
    raw = (
        "timestamp=2026-06-29T18:38:13.888Z level=INFO run=a29299ce "
        "message=stream component=custom-provider model=example-model "
        "session.id=ses_0ebb90798ffeEoBxlmFOTN8S4t small=false"
    )

    line = parse_generic_for_test(
        "extension",
        "/tmp/extension.log",
        22,
        1200,
        raw,
        seen_at="2026-06-30T10:02:04Z",
    )

    assert line.source_id == "extension"
    assert line.level == "INFO"
    assert line.sent_at == "2026-06-29T18:38:13.888Z"
    assert line.session_id == "ses_0ebb90798ffeEoBxlmFOTN8S4t"
    assert "stream" in line.message
    assert "component=custom-provider" in line.message


def test_redaction_masks_secret_values():
    raw = "Authorization: Bearer sk-live-secret path=/tmp/project token=abc123"

    redacted = redact_for_embedding(raw)

    assert "sk-live-secret" not in redacted
    assert "abc123" not in redacted
    assert "[redacted]" in redacted
    assert redact_for_embedding("sk-live-secret") == "[redacted]"
    assert "key456" not in redact_for_embedding('{"api_key":"key456"}')
    assert "key456" not in redact_for_embedding("{'api_key': 'key456'}")
    assert "correct" not in redact_for_embedding('{"password":"correct horse"}')
    assert "horse" not in redact_for_embedding('{"password":"correct horse"}')
    assert "correct" not in redact_for_embedding("{'password': 'correct horse'}")
    assert "horse" not in redact_for_embedding("{'password': 'correct horse'}")
    redaction_cases = [
        "'Authorization': 'Bearer sk-live-secret'",
        '"Authorization": "Bearer sk-live-secret"',
        '{"apiKey":"key456"}',
        "{'accessToken': 'abc123'}",
        "auth_token=abc123",
        "client_secret=abc123",
        '{"clientSecret":"abc123"}',
        "password=hunter2",
        "{'secret': 'abc123'}",
    ]
    for secret_text in redaction_cases:
        assert "sk-live-secret" not in redact_for_embedding(secret_text)
        assert "key456" not in redact_for_embedding(secret_text)
        assert "abc123" not in redact_for_embedding(secret_text)
        assert "hunter2" not in redact_for_embedding(secret_text)


def test_chunk_lines_keeps_session_and_source_boundary():
    lines = [
        parse_lens_for_test(
            "lens",
            "/tmp/lens.log",
            1,
            0,
            "2026-06-30 10:00:00,000 INFO lens: session_id=s1 first",
            seen_at="2026-06-30T10:00:01Z",
        ),
        parse_lens_for_test(
            "lens",
            "/tmp/lens.log",
            2,
            80,
            "2026-06-30 10:00:01,000 INFO lens: session_id=s1 second",
            seen_at="2026-06-30T10:00:02Z",
        ),
        parse_lens_for_test(
            "lens",
            "/tmp/lens.log",
            3,
            160,
            "2026-06-30 10:00:02,000 INFO lens: session_id=s2 third",
            seen_at="2026-06-30T10:00:03Z",
        ),
    ]

    chunks = chunk_lines(lines, max_lines=20, max_chars=2000)

    assert [chunk.session_id for chunk in chunks] == ["s1", "s2"]
    assert chunks[0].text == "session_id=s1 first\nsession_id=s1 second"
    assert chunks[1].text == "session_id=s2 third"

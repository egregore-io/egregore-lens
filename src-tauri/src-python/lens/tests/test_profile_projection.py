import unittest

from lens.profile_projection import (
    project_agent_profile_to_egregore,
    project_scaffold_profile_to_egregore,
    split_provider_surface,
)
from lens.profile_settings import normalize_agent_settings, profile_auxiliaries, set_auxiliary_ref


class ProfileProjectionTests(unittest.TestCase):
    def test_split_provider_surface_accepts_provider_model(self) -> None:
        self.assertEqual(
            split_provider_surface("openai-oauth:gpt-5.5"),
            ("openai-oauth", "gpt-5.5"),
        )
        self.assertEqual(
            split_provider_surface("opencodego:deepseek-v4-flash"),
            ("opencodego", "deepseek-v4-flash"),
        )
        self.assertEqual(split_provider_surface("anthropic-oauth"), ("anthropic-oauth", None))

    def test_scaffold_profile_projection_keeps_mount_settings(self) -> None:
        projected = project_scaffold_profile_to_egregore(
            "dev",
            {
                "name": "Dev scaffolds",
                "scaffolds": ["shell", "file_manager"],
                "scaffold_configs": {
                    "shell": {"viewport_mode": "managed"},
                    "file_manager": {"max_files": 5},
                },
            },
        )

        self.assertEqual(projected["id"], "dev")
        self.assertEqual(projected["kind"], "scaffold_profile")
        self.assertEqual(projected["scaffolds"]["shell"]["type"], "shell")
        self.assertEqual(
            projected["scaffolds"]["shell"]["settings"]["viewport_mode"],
            "managed",
        )
        self.assertEqual(projected["scaffolds"]["file_manager"]["settings"]["max_files"], 5)

    def test_agent_profile_projection_keeps_scaffold_and_auxiliary_refs(self) -> None:
        projected = project_agent_profile_to_egregore(
            "peer-aux-test",
            {
                "name": "Peer Aux Test",
                "provider": "openai-oauth:gpt-5.5",
                "call_mode": "call",
                "instructions": "Follow the runtime protocol.",
                "scaffold_profile_id": "dev-events",
                "agent_settings": {
                    "reasoning_effort": "high",
                    "max_tool_hops": None,
                    "auxiliaries": {"overseer": "overseer-default"},
                },
            },
        )

        self.assertEqual(projected["provider_profile"], "openai-oauth")
        self.assertEqual(projected["model"], "gpt-5.5")
        self.assertEqual(projected["scaffold_profile"], "dev-events")
        self.assertEqual(projected["reasoning_effort"], "high")
        self.assertEqual(projected["auxiliaries"], {"overseer": "overseer-default"})
        self.assertIsNone(projected["max_tool_hops"])

    def test_agent_settings_normalizes_top_level_auxiliary_shape(self) -> None:
        settings = normalize_agent_settings(
            {"reasoning_effort": "auto"},
            top_level_auxiliaries={"overseer": "overseer-default"},
        )

        self.assertEqual(settings["auxiliaries"], {"overseer": "overseer-default"})

        list_settings = normalize_agent_settings(
            {"reasoning_effort": "auto"},
            top_level_auxiliaries=["pager"],
        )

        self.assertEqual(list_settings["auxiliaries"], {"pager": "pager"})

        projected = project_agent_profile_to_egregore(
            "legacy-shaped",
            {
                "name": "Legacy shaped",
                "provider": "openai-oauth:gpt-5.5",
                "auxiliaries": {"overseer": "overseer-default"},
                "agent_settings": {"reasoning_effort": "auto"},
            },
        )

        self.assertEqual(projected["auxiliaries"], {"overseer": "overseer-default"})

    def test_agent_settings_empty_auxiliaries_explicitly_clears_fallback(self) -> None:
        settings = normalize_agent_settings(
            {"auxiliaries": {}},
            fallback={"auxiliaries": {"overseer": "overseer-default"}},
        )

        self.assertEqual(settings["auxiliaries"], {})

    def test_profile_auxiliaries_reads_either_profile_shape(self) -> None:
        self.assertEqual(
            profile_auxiliaries({"agent_settings": {"auxiliaries": {"overseer": "a"}}}),
            {"overseer": "a"},
        )
        self.assertEqual(
            profile_auxiliaries({"auxiliaries": {"overseer": "b"}}),
            {"overseer": "b"},
        )
        self.assertEqual(
            profile_auxiliaries({"auxiliaries": ["pager"]}),
            {"pager": "pager"},
        )

    def test_set_auxiliary_ref_updates_canonical_settings(self) -> None:
        settings = set_auxiliary_ref({}, "overseer", "overseer-default")
        self.assertEqual(settings["auxiliaries"], {"overseer": "overseer-default"})
        self.assertEqual(set_auxiliary_ref(settings, "overseer", None)["auxiliaries"], {})


if __name__ == "__main__":
    unittest.main()

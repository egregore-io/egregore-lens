import unittest

from lens.commands.usage import register
from lens.schemas import UsageArgs


class FakeCommands:
    def __init__(self):
        self.commands = {}

    def command(self):
        def decorator(fn):
            self.commands[fn.__name__] = fn
            return fn

        return decorator


class FakeLogger:
    def exception(self, *_args, **_kwargs):
        pass


class UsageCommandTests(unittest.IsolatedAsyncioTestCase):
    async def test_requested_non_subscription_provider_never_falls_back_to_anthropic(self):
        commands = FakeCommands()
        calls = {"profile": 0, "claude": 0}

        class ClaudeCode:
            def fetch_usage(self, *_args, **_kwargs):
                calls["claude"] += 1
                raise AssertionError("anthropic usage should not be fetched")

        def profile_bundle_for_execution(_session_id):
            calls["profile"] += 1
            return "profile", {"provider": "anthropic-oauth:claude-opus-4-7"}

        register(
            commands,
            logger=FakeLogger(),
            get_current_session_id=lambda: "session-a",
            profile_bundle_for_execution=profile_bundle_for_execution,
            install_frontend_log_handler=lambda _app_handle: None,
            claude_code=ClaudeCode(),
            codex=None,
            gemini=None,
        )

        result = await commands.commands["get_subscription_usage"](
            UsageArgs(provider_id="opencodego:deepseek-v4-flash"),
            object(),
        )

        self.assertFalse(result.available)
        self.assertEqual(result.provider, "opencodego")
        self.assertEqual(calls, {"profile": 0, "claude": 0})

    async def test_legacy_call_without_provider_uses_active_profile(self):
        commands = FakeCommands()
        calls = {"profile": 0}

        def profile_bundle_for_execution(_session_id):
            calls["profile"] += 1
            return "profile", {"provider": "opencodego:deepseek-v4-flash"}

        register(
            commands,
            logger=FakeLogger(),
            get_current_session_id=lambda: "session-a",
            profile_bundle_for_execution=profile_bundle_for_execution,
            install_frontend_log_handler=lambda _app_handle: None,
            claude_code=None,
            codex=None,
            gemini=None,
        )

        result = await commands.commands["get_subscription_usage"](UsageArgs(), object())

        self.assertFalse(result.available)
        self.assertEqual(result.provider, "opencodego")
        self.assertEqual(calls["profile"], 1)


if __name__ == "__main__":
    unittest.main()

import asyncio

from lens_nexus_plugin.terminal import FRAME_OUTPUT, TerminalAttach, encode_frame


def test_empty_output_is_not_initial_screen_readiness():
    async def scenario():
        reader = asyncio.StreamReader()
        emitted = []
        attach = TerminalAttach("review", reader, None, emitted.append)
        task = asyncio.create_task(attach.start())
        reader.feed_data(encode_frame(FRAME_OUTPUT, b""))
        try:
            done, _ = await asyncio.wait({task}, timeout=.1)
            assert not done, "zero terminal bytes confirmed the current screen"
            reader.feed_data(encode_frame(FRAME_OUTPUT, b"current screen"))
            await asyncio.wait_for(task, 1)
        finally:
            reader.feed_eof()
            await asyncio.gather(task, return_exceptions=True)
            if attach._task is not None:
                await attach._task

    asyncio.run(scenario())

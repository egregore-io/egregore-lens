"""Real browser lifecycle checks. No Codex account or network required."""
import asyncio
import os
from pathlib import Path
import signal
from tempfile import TemporaryDirectory

import pytest

from lens_nexus_plugin import codex_speech as speech


def running(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


@pytest.mark.skipif(not (speech._chrome() and Path("/proc/self").exists() and speech.shutil.which("node")), reason="requires Linux Chrome and Playwright")
@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["normal", "hung", "during-launch", "exit"])
async def test_real_chrome_reaped(mode):
    peer = speech.Peer()
    peer.directory = TemporaryDirectory()
    cwd = peer.directory.name
    peer.browser = proc = await speech._spawn(
        "node", str(speech._PEER), speech._chrome(), cwd=cwd, start_new_session=True,
        env={"HOME": cwd, "PATH": os.environ["PATH"]},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL)
    try:
        async with asyncio.timeout(8):
            children = Path(f"/proc/{proc.pid}/task/{proc.pid}/children")
            while not (pids := children.read_text().split()):
                await asyncio.sleep(.005)
            chrome = int(pids[0])
            assert os.getpgid(chrome) == proc.pid
            if mode == "during-launch":
                proc.stdin.close()
                await proc.wait()
                assert not await proc.stdout.read()
                assert not running(chrome)
            else:
                assert b'"offer"' in await proc.stdout.readline()
                assert running(chrome)
                if mode == "hung":
                    os.kill(proc.pid, signal.SIGSTOP)
                if mode == "exit":
                    speech._exit_cleanup()
                    await proc.wait()
                else:
                    await peer.close()
            while running(chrome):
                await asyncio.sleep(.01)
            assert not running(proc.pid)
    finally:
        await peer.close()
        assert proc.pid not in speech._groups

import asyncio
import base64
import os
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from lens_video import backend as video
from lens_video.media_file import HEAD_SIZE


class VideoStoreTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "projects"
        self.runtime = Path(temp.name) / "runtime"
        self.root.mkdir()
        self.runtime.mkdir()
        self.handlers = {}
        video.register(self)

    def space(self, slug):
        self.assertIn(slug, ("projects", "runtime"))
        return self.root if slug == "projects" else self.runtime

    def command(self, handler):
        self.handlers[handler.__name__] = handler

    async def call(self, name, **args):
        fn = self.handlers[name]
        return await fn(fn.__annotations__["body"](**args))

    async def test_concurrent_save_and_reopen_and_scope_isolation(self):
        self.assertEqual(await self.call("library_load"), {"revision": 0, "state": None})
        state = {"draft": "一", "anchor": {"start": 45, "end": 55}}
        replies = await asyncio.gather(*(self.call("library_save", expectedRevision=0, state=state) for _ in range(3)))
        self.assertEqual(sum(reply["conflict"] for reply in replies), 2)
        video.register(self)
        self.assertEqual(await self.call("library_load"), {"revision": 1, "state": state})
        # Separate project scope is fully isolated.
        self.assertEqual(await self.call("library_load", scope="proj-alpha"), {"revision": 0, "state": None})
        await self.call("library_save", scope="proj-alpha", expectedRevision=0, state={"name": "Alpha"})
        self.assertEqual((await self.call("library_load", scope="proj-alpha"))["state"], {"name": "Alpha"})
        self.assertEqual((await self.call("library_load", scope="proj-beta"))["state"], None)
        with self.assertRaises(ValueError):
            await self.call("library_save", expectedRevision=1, state={"draft": "一" * 400000})
        self.assertEqual((await self.call("library_load"))["revision"], 1)

    async def test_chunks_staged_until_complete(self):
        media = await self.call("media_begin", mime="video/webm", size=video.CHUNK + 1)
        chunk = base64.b64encode(b"x" * video.CHUNK).decode()
        await self.call("media_append", **media, offset=0, data=chunk)
        with self.assertRaises(FileNotFoundError):
            await self.call("media_read", **media, offset=0)
        with self.assertRaises(ValueError):
            await self.call("media_commit", **media)
        with self.assertRaises(ValueError):
            await self.call("media_append", **media, offset=0, data="eA==")
        await self.call("media_append", **media, offset=video.CHUNK, data="eA==")
        await self.call("media_commit", **media)
        self.assertEqual((await self.call("media_read", **media, offset=0))["data"], chunk)
        self.assertEqual((await self.call("media_read", **media, offset=video.CHUNK))["data"], "eA==")

    async def test_only_the_free_disk_limits_a_clip_and_older_copies_stay_readable(self):
        size = 5 * 1024 ** 3
        with mock.patch("lens_video.media_file.shutil.disk_usage", return_value=mock.Mock(free=2 * 10 ** 9)):
            with self.assertRaisesRegex(ValueError, "5.4 GB needed, 2.0 GB free"):
                await self.call("media_begin", mime="video/mp4", size=size)
        with mock.patch("lens_video.media_file.shutil.disk_usage", return_value=mock.Mock(free=size)):
            media = await self.call("media_begin", mime="video/mp4", size=size)
        # All but the last piece is a hole in the file, so nothing large is written.
        os.truncate(self.root / (media["id"] + ".part"), HEAD_SIZE + size - 4)
        await self.call("media_append", **media, offset=size - 4, data="dGFpbA==")
        await self.call("media_commit", **media)
        self.assertEqual(await self.call("media_read", **media, offset=size - 4), {"size": size, "mime": "video/mp4", "data": "dGFpbA=="})

        older = "a" * 32
        (self.root / f"{older}.media").write_bytes(struct.pack(">I24s", 3, b"video/webm") + b"old")
        self.assertEqual(await self.call("media_read", id=older, offset=0), {"size": 3, "mime": "video/webm", "data": "b2xk"})

    async def test_abort_and_isolation(self):
        with self.assertRaises(ValueError):
            await self.call("media_read", id="../library.json", offset=0)
        media = await self.call("media_begin", mime="video/mp4", size=1)
        await self.call("media_abort", **media)
        self.assertFalse(list(self.root.glob("*.part")))
        target = self.root / "library.json"
        try:
            target.symlink_to(self.root / ".lock")
        except OSError as exc:
            # Windows without Developer Mode or SeCreateSymbolicLinkPrivilege denies symlink creation.
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Symlink creation requires Developer Mode or elevated privilege on Windows")
            raise
        with self.assertRaises(ValueError):
            await self.call("library_load")

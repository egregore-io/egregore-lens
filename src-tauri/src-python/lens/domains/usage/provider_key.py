"""Select an API key from OpenCode's UTF-8 auth object without decoding other logins."""

import json
import os
from pathlib import Path
from typing import BinaryIO


class _Selector:
    """Read JSON structure bytewise. Only requested string values receive byte ranges."""

    def __init__(self, stream: BinaryIO, limit: int):
        self.stream = stream
        self.limit = limit
        self.offset = 0
        self.byte = stream.read(1)

    def advance(self):
        if not self.byte or self.offset >= self.limit:
            raise ValueError("Invalid credential file")
        self.offset += 1
        self.byte = self.stream.read(1)

    def take(self, byte):
        if self.byte != byte:
            raise ValueError("Invalid credential file")
        self.advance()

    def whitespace(self):
        while self.byte in (b" ", b"\n", b"\r", b"\t"):
            self.advance()

    def string(self, candidates=()):
        """Match only known ASCII field names, including JSON Unicode escapes."""
        self.take(b'"')
        index = 0
        while self.byte != b'"':
            if not self.byte or self.byte[0] < 32:
                raise ValueError("Invalid credential file")
            code = self.byte[0]
            self.advance()
            if code == ord("\\"):
                escape = self.byte
                self.advance()
                if escape == b"u":
                    code = 0
                    for _ in range(4):
                        if not self.byte or self.byte not in b"0123456789abcdefABCDEF":
                            raise ValueError("Invalid credential escape")
                        code = 16 * code + int(self.byte, 16)
                        self.advance()
                elif escape not in b'"\\/bfnrt':
                    raise ValueError("Invalid credential escape")
                else:
                    code = -1  # None of the fields we select contain these characters.
            if candidates:
                candidates = [name for name in candidates if index < len(name) and ord(name[index]) == code]
            index += 1
        self.take(b'"')
        return next((name for name in candidates if len(name) == index), None)

    def digits(self):
        if not self.byte.isdigit():
            raise ValueError("Invalid credential file")
        while self.byte.isdigit():
            self.advance()

    def scalar(self):
        for literal in (b"true", b"false", b"null"):
            if self.byte == literal[:1]:
                for char in literal:
                    self.take(bytes((char,)))
                return
        if self.byte == b"-":
            self.advance()
        if self.byte == b"0":
            self.advance()
        else:
            self.digits()
        if self.byte == b".":
            self.advance()
            self.digits()
        if self.byte in (b"e", b"E"):
            self.advance()
            if self.byte in (b"+", b"-"):
                self.advance()
            self.digits()

    def value(self, fields=None, depth=0):
        self.whitespace()
        if depth > 64:
            raise ValueError("Invalid credential file")
        if self.byte == b'"':
            start = self.offset
            self.string()
            return (start, self.offset) if fields is not None else None
        if self.byte not in (b"{", b"["):
            self.scalar()
            return None

        obj = self.byte == b"{"
        close = b"}" if obj else b"]"
        self.advance()
        self.whitespace()
        selected = {} if obj and fields else None
        if self.byte != close:
            while True:
                name = None
                if obj:
                    name = self.string(fields or ())
                    self.whitespace()
                    self.take(b":")
                if name is None:
                    self.value(depth=depth + 1)
                else:
                    if name in selected:
                        raise ValueError("Ambiguous credential field")
                    selected[name] = self.value(fields[name], depth + 1)
                self.whitespace()
                if self.byte == close:
                    break
                self.take(b",")
                self.whitespace()
        self.take(close)
        return selected

    def decode(self, span):
        if not isinstance(span, tuple):
            return None
        start, end = span
        self.stream.seek(start)
        return json.loads(self.stream.read(end - start))


def read_provider_key(path: Path, provider: str, limit: int) -> str | None:
    with path.open("rb", buffering=0) as stream:
        before = os.fstat(stream.fileno())
        if before.st_size > limit:
            raise ValueError("Credential file exceeds limit")
        selector = _Selector(stream, limit)
        if selector.byte == b"\xef":
            for byte in (b"\xef", b"\xbb", b"\xbf"):
                selector.take(byte)
        records = selector.value({provider: {"type": {}, "key": {}}})
        selector.whitespace()
        if selector.byte or not isinstance(records, dict):
            raise ValueError("Invalid credential file")
        record = records.get(provider)
        if not isinstance(record, dict) or not isinstance(record.get("type"), tuple):
            return None
        stream.seek(record["type"][0])
        if _Selector(stream, limit).string(("api",)) != "api":
            return None
        if before.st_ctime_ns != os.fstat(stream.fileno()).st_ctime_ns:
            raise ValueError("Credential file changed")
        key = selector.decode(record.get("key"))
        after = os.fstat(stream.fileno())
        if before.st_ctime_ns != after.st_ctime_ns or before.st_size != after.st_size:
            raise ValueError("Credential file changed")
        return key if isinstance(key, str) and key else None

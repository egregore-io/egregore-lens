"""Small JSON/text patch helpers for Lens scaffold cache state."""

from __future__ import annotations

import difflib
import json
from typing import Any


def _make_text_patch(old: str, new: str) -> dict[str, Any] | None:
    if old == new:
        return None
    matcher = difflib.SequenceMatcher(a=old, b=new, autojunk=False)
    ops: list[list[Any]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            ops.append(["=", i2 - i1])
        elif tag == "delete":
            ops.append(["-", i2 - i1])
        elif tag == "insert":
            ops.append(["+", new[j1:j2]])
        elif tag == "replace":
            ops.append(["-", i2 - i1])
            ops.append(["+", new[j1:j2]])
    patch = {"$text": {"base_len": len(old), "ops": ops}}
    replace = {"$replace": new}
    if len(json.dumps(patch, separators=(",", ":"))) < len(json.dumps(replace, separators=(",", ":"))):
        return patch
    return replace


def _apply_text_patch(old: str, spec: dict[str, Any]) -> str:
    if len(old) != spec.get("base_len"):
        raise RuntimeError("text patch base length mismatch")
    out: list[str] = []
    cursor = 0
    for op in spec.get("ops") or []:
        if not isinstance(op, list) or len(op) != 2:
            raise RuntimeError("invalid text patch operation")
        kind, value = op
        if kind == "=":
            count = int(value)
            out.append(old[cursor:cursor + count])
            cursor += count
        elif kind == "-":
            cursor += int(value)
        elif kind == "+":
            out.append(str(value))
        else:
            raise RuntimeError(f"invalid text patch operation: {kind}")
    out.append(old[cursor:])
    return "".join(out)


def _make_json_patch(old: Any, new: Any) -> dict[str, Any] | None:
    if old == new:
        return None
    if isinstance(old, str) and isinstance(new, str) and max(len(old), len(new)) > 1024:
        return _make_text_patch(old, new)
    if isinstance(old, dict) and isinstance(new, dict):
        set_ops: dict[str, Any] = {}
        delete_ops = [key for key in old.keys() if key not in new]
        for key, new_value in new.items():
            if key not in old:
                set_ops[key] = {"$replace": new_value}
                continue
            child_patch = _make_json_patch(old[key], new_value)
            if child_patch is not None:
                set_ops[key] = child_patch
        if not set_ops and not delete_ops:
            return None
        return {"$dict": {"set": set_ops, "delete": delete_ops}}
    if isinstance(old, list) and isinstance(new, list):
        if len(new) >= len(old) and new[:len(old)] == old:
            return {"$list_append": new[len(old):]}
        if len(old) == len(new):
            changes: list[list[Any]] = []
            for index, (old_item, new_item) in enumerate(zip(old, new)):
                child_patch = _make_json_patch(old_item, new_item)
                if child_patch is not None:
                    changes.append([index, child_patch])
            if changes:
                return {"$list_patch": {"len": len(old), "changes": changes}}
            return None
    return {"$replace": new}


def _apply_json_patch(old: Any, patch: dict[str, Any]) -> Any:
    if "$replace" in patch:
        return patch["$replace"]
    if "$delete" in patch:
        return None
    if "$text" in patch:
        if not isinstance(old, str):
            raise RuntimeError("text patch applied to non-string value")
        return _apply_text_patch(old, patch["$text"])
    if "$dict" in patch:
        if not isinstance(old, dict):
            raise RuntimeError("dict patch applied to non-dict value")
        out = dict(old)
        spec = patch["$dict"] if isinstance(patch["$dict"], dict) else {}
        for key in spec.get("delete") or []:
            out.pop(str(key), None)
        set_ops = spec.get("set") if isinstance(spec.get("set"), dict) else {}
        for key, child_patch in set_ops.items():
            if not isinstance(child_patch, dict):
                raise RuntimeError("invalid dict child patch")
            out[key] = _apply_json_patch(out.get(key), child_patch)
        return out
    if "$list_append" in patch:
        if not isinstance(old, list):
            raise RuntimeError("list append patch applied to non-list value")
        return [*old, *(patch.get("$list_append") or [])]
    if "$list_patch" in patch:
        if not isinstance(old, list):
            raise RuntimeError("list patch applied to non-list value")
        spec = patch["$list_patch"] if isinstance(patch["$list_patch"], dict) else {}
        if len(old) != spec.get("len"):
            raise RuntimeError("list patch base length mismatch")
        out = list(old)
        for item in spec.get("changes") or []:
            if not isinstance(item, list) or len(item) != 2 or not isinstance(item[1], dict):
                raise RuntimeError("invalid list patch operation")
            index = int(item[0])
            out[index] = _apply_json_patch(out[index], item[1])
        return out
    raise RuntimeError("unknown json patch shape")

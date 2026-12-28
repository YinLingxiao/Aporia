"""在学生的文本、Markdown、CSV 或代码文件上做局部修改：保留原来的编码、BOM 和换行符。"""

import codecs

from app.services.office_writers import DocumentError

_BOMS = ((codecs.BOM_UTF8, "utf-8"), (codecs.BOM_UTF16_LE, "utf-16-le"), (codecs.BOM_UTF16_BE, "utf-16-be"))


def _decode(data: bytes) -> tuple[str, str, bytes]:
    """返回 (文字, 编码, BOM)。"""
    for bom, encoding in _BOMS:
        if data.startswith(bom):
            return data[len(bom):].decode(encoding), encoding, bom
    for encoding in ("utf-8", "gb18030"):
        try:
            return data.decode(encoding), encoding, b""
        except UnicodeDecodeError:
            continue
    raise DocumentError("认不出这份文件的文字编码，不能修改。")


def _lines(value) -> str:
    return str(value or "").replace("\r\n", "\n")


def edit_text(data: bytes, operations: list[dict]) -> tuple[bytes, list[str]]:
    try:
        raw, encoding, bom = _decode(data)
    except UnicodeDecodeError:
        raise DocumentError("认不出这份文件的文字编码，不能修改。") from None
    # 混用换行符的文件按占多数的那种写回
    newline = "\r\n" if raw.count("\r\n") * 2 > raw.count("\n") else "\n"
    text = raw.replace("\r\n", "\n")
    log: list[str] = []

    def once(find: str, number: int) -> int:
        count = text.count(find) if find else 0
        if count == 0:
            raise DocumentError(f"第 {number} 项操作：文件里没有找到「{find[:30]}」。请先读取文件确认原文。")
        return count

    for number, operation in enumerate(operations, start=1):
        kind = operation.get("op")
        find = _lines(operation.get("find"))
        if kind == "replace":
            count = once(find, number)
            if count > 1 and operation.get("all") is not True:
                raise DocumentError(f"第 {number} 项操作：「{find[:30]}」出现了 {count} 次。把 find 写长一点以唯一定位，或确实要全部替换时设 all 为 true。")
            text = text.replace(find, _lines(operation.get("replace")))
            log.append(f"替换「{find[:20]}」{count} 处")
        elif kind == "delete":
            if once(find, number) > 1:
                raise DocumentError(f"第 {number} 项操作：「{find[:30]}」不止出现一次，把 find 写长一点以唯一定位。")
            text = text.replace(find, "", 1)
            log.append(f"删除「{find[:20]}」")
        elif kind == "insert_after":
            anchor = _lines(operation.get("after"))
            if once(anchor, number) > 1:
                raise DocumentError(f"第 {number} 项操作：「{anchor[:30]}」不止出现一次，把 after 写长一点以唯一定位。")
            end = text.find("\n", text.index(anchor) + len(anchor))
            added = _lines(operation.get("text")).strip("\n")
            text = f"{text}\n{added}" if end < 0 else f"{text[:end]}\n{added}{text[end:]}"
            log.append(f"在「{anchor[:20]}」之后插入内容")
        elif kind == "append":
            added = _lines(operation.get("text"))
            if not added.strip():
                raise DocumentError(f"第 {number} 项操作的 text 是空的。")
            text = text + ("" if not text or text.endswith("\n") else "\n") + added
            log.append("在末尾追加内容")
        else:
            raise DocumentError(f"第 {number} 项操作的 op 不支持：{kind!r}（可用 replace / append / insert_after / delete）。")
    text = text.replace("\n", newline)
    try:
        return bom + text.encode(encoding), log
    except UnicodeEncodeError as exc:
        raise DocumentError(f"原文件是 {encoding} 编码，写不了「{text[exc.start:exc.end][:5]}」这类字符，请换一种写法。") from None

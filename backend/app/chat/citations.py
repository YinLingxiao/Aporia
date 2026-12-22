"""把模型写散的资料引用统一成 [label]，来源记录和前端都只认这一种写法。"""

from __future__ import annotations

import re

_CODE = re.compile(r"(```.*?(?:```|\Z)|~~~.*?(?:~~~|\Z)|`[^`\n]+`)", re.DOTALL)
_EDGE = r"，。；：、！？,.;:!?()（）\[\]【】|*"
_CITATION = re.compile(
    r"[\[【][ \t]*(?P<boxed>(?:空间|通用)?资料)[ \t]*(?P<boxed_n>[1-9]\d*)[ \t]*[\]】]"
    r"|(?P<named>(?:空间|通用)资料)[ \t]*(?P<named_n>[1-9]\d*)"
    # 「资料 2 份」「复习资料 3」是正文，不带前缀时两侧都得是标点或边界
    rf"|(?<![^\s{_EDGE}])资料[ \t]*(?P<bare_n>[1-9]\d*)(?!\d)(?=[ \t]*(?:[{_EDGE}·\n]|第[ \t]*\d|[pP]\.?[ \t]*\d|$))"
)


def normalize_citations(text: str, labels: list[str]) -> str:
    known = set(labels)
    if not known:
        return text

    def fix(match: re.Match) -> str:
        family = match["boxed"] or match["named"] or "资料"
        number = match["boxed_n"] or match["named_n"] or match["bare_n"]
        label = f"{family}{number}"
        if label not in known and family == "资料":
            # 模型漏写「空间 / 通用」：编号只对得上一份资料时才补全，否则保持原文
            same = [item for item in (f"空间资料{number}", f"通用资料{number}") if item in known]
            label = same[0] if len(same) == 1 else ""
        if label not in known or match[0] == f"[{label}]":
            return match[0]
        # 紧跟半角 ( 或 : 会被 Markdown 当成链接或链接定义，隔一个空格
        return f"[{label}]" + (" " if match.string[match.end():match.end() + 1] in ("(", ":") else "")

    parts = _CODE.split(text)
    return "".join(part if index % 2 else _CITATION.sub(fix, part) for index, part in enumerate(parts))

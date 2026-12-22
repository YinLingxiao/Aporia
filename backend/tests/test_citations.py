import pytest

from app.chat.citations import normalize_citations

GENERAL = ["通用资料1", "通用资料2"]


@pytest.mark.parametrize(("text", "expected"), [
    # 前两条是 DeepSeek 的真实回复
    ("第 1 页和课件第 1 页（资料 1、资料 2）：", "第 1 页和课件第 1 页（[通用资料1]、[通用资料2]）："),
    ("第 5 页，资料 2；同名课件第 5 页，资料 1，内容一致", "第 5 页，[通用资料2]；同名课件第 5 页，[通用资料1]，内容一致"),
    ("见【通用资料1】。", "见[通用资料1]。"),
    ("根据通用资料 2 的说法", "根据[通用资料2] 的说法"),
    ("第 1 页 [资料2·第1页；资料1·第1张]：", "第 1 页 [[通用资料2]·第1页；[通用资料1]·第1张]："),
    ("（资料 2 第 3 页）", "（[通用资料2] 第 3 页）"),
    ("[ 资料1 ]", "[通用资料1]"),
    ("[通用资料1]", "[通用资料1]"),
    ("通用资料1(第5页)", "[通用资料1] (第5页)"),
    ("通用资料1: 讲义", "[通用资料1] : 讲义"),
])
def test_loose_citations_become_canonical(text, expected):
    assert normalize_citations(text, GENERAL) == expected


@pytest.mark.parametrize("text", [
    "发了资料 2 份", "资料 2 份", "复习资料 1，做完再看", "资料 9。", "通用资料12", "资料 12。", "（资料1～5）",
    "```\n资料 1\n```", "`资料 1`", "```knowgap-widget\n{\"note\": \"资料 1\"}\n```",
])
def test_ordinary_text_and_code_stay_untouched(text):
    assert normalize_citations(text, GENERAL) == text


def test_ambiguous_number_is_left_alone():
    assert normalize_citations("（资料 1）", ["空间资料1", "通用资料1"]) == "（资料 1）"
    assert normalize_citations("（资料 1）", ["资料1"]) == "（[资料1]）"
    assert normalize_citations("（资料 1）", []) == "（资料 1）"

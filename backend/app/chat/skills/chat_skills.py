"""Skills for free/parallel conversations (`chat`) and first-run Onboarding interview."""

ONBOARDING_TITLE = "初识引导 · 定制你的学习画像"

def onboarding_greeting(display_name: str = "") -> str:
    name = (display_name or "").strip()
    hello = f"{name}，" if name and name not in {"学习者", "演示学习者"} else ""
    # 界面把每个自然段显示成一条气泡，接在欢迎页后面，不再重复自我介绍
    return (
        f"{hello}我们先花一分钟互相认识一下，我会记住你说的，以后按你的节奏来。\n\n"
        "你最近在学什么？基础怎么样，有没有考试或想达成的目标？\n\n"
        "平时你喜欢先看例子再讲定义，还是先给结论？讲完要不要来道小题？\n\n"
        "不用全答，想到什么说什么就行。"
    )

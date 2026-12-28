/** 页面改完后，把变了的地方亮一下：按最小的一块（段落、一条、一行表格）比对文字。 */

export function pageBlocks(root: Element): Element[] {
  return [...root.children].flatMap((block): Element[] => {
    if (block.tagName === "UL" || block.tagName === "OL") return [...block.children];
    const rows = block.querySelectorAll("tr");
    return rows.length > 0 && !block.querySelector("pre, iframe") ? [...rows] : [block];
  });
}

export const blockText = (block: Element) => (block.textContent ?? "").replace(/\s+/g, " ").trim();

/** 现在有、之前没有的那几块；同样的文字出现几次就抵几次 */
export function changedBlocks(before: readonly string[], blocks: readonly Element[]): Element[] {
  const left = new Map<string, number>();
  for (const text of before) left.set(text, (left.get(text) ?? 0) + 1);
  return blocks.filter((block) => {
    const text = blockText(block);
    const count = left.get(text) ?? 0;
    if (count > 0) left.set(text, count - 1);
    return count === 0 && text !== "";
  });
}

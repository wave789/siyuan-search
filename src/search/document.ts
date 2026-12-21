import type { TextMatch } from "./matcher.ts";

export interface TextPart { node: Text; start: number; end: number }
export interface BreakPart { node: HTMLBRElement; start: number; end: number }
export interface DocumentBlock { breaks?: BreakPart[]; id: string; text: string; element?: HTMLElement; parts: TextPart[] }
const SKIP = '.protyle-action, .protyle-attr, .hljs-ln-numbers, .code-block__language, .render-node, script, style, [data-type="NodeBlockQueryEmbed"], [data-type="NodeAttributeView"]';

/**
 * 将 3.9.0 编辑器的行内边界守卫还原为内核保存时的占位字符。
 * 只处理紧邻 data-inline-boundary 的末尾 WORD JOINER；普通正文和代码中的
 * 同名 Unicode 字符必须保留。等长替换可保持匹配偏移与原 DOM 的 UTF-16 坐标一致。
 * @param node 待读取的文本节点，可来自实时编辑器或离线 BlockDOM。
 * @returns 规范文本；不修改节点，无边界标记时原样返回，不主动抛出异常。
 */
function canonicalText(node: Text): string {
  const value = node.textContent || "";
  if (!value.endsWith("\u2060")) return value;
  let next = node.nextSibling;
  // 自动换行的 WBR 不属于正文，也不应切断守卫与受保护行内元素的关联。
  while (next?.nodeName === "WBR") next = next.nextSibling;
  if (next?.nodeType === Node.ELEMENT_NODE && (next as Element).hasAttribute("data-inline-boundary")) {
    return `${value.slice(0, -1)}\u200b`;
  }
  return value;
}

/**
 * 按可搜索正文读取块，统一实时编辑器与保存快照的文本及匹配坐标。
 * 跳过工具栏、属性和纯占位节点；换行单独记为一个逻辑字符，保留替换所需的 DOM 映射。
 * @param element 块或标题元素，允许连接在编辑器中或来自离线解析的快照。
 * @param id 对应内容块 ID；仅用于标识结果，不参与文本规范化。
 * @returns 文本、文本片段与换行坐标；不修改 DOM，底层 DOM 异常原样传播。
 */
export function readBlock(element: HTMLElement, id: string): DocumentBlock {
  const parts: TextPart[] = [];
  const breaks: BreakPart[] = [];
  let text = "";
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    /**
     * 排除宿主辅助节点，让实际编辑和显示状态差异不会污染搜索文本。
     * @param node TreeWalker 提供的元素或文本节点，不含注释节点。
     * @returns 接受正文文本与 BR，跳过容器和占位，拒绝辅助子树；不主动抛错。
     */
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if ((node as Element).matches(SKIP)) return NodeFilter.FILTER_REJECT;
        if ((node as Element).tagName === "BR") return NodeFilter.FILTER_ACCEPT;
        return NodeFilter.FILTER_SKIP;
      }
      // 先恢复编辑边界再判断占位节点，避免纯守卫被当成尚未保存的正文。
      const value = canonicalText(node as Text);
      return value && !/^[\u200b\ufeff]+$/.test(value) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.ELEMENT_NODE) { breaks.push({ node: node as HTMLBRElement, start: text.length, end: text.length + 1 }); text += "\n"; continue; }
    const value = canonicalText(node as Text);
    parts.push({ node: node as Text, start: text.length, end: text.length + value.length });
    text += value;
  }
  return { id, text, element, parts, breaks };
}

/** Search leaf blocks once; container text repeats the contents of its child blocks. */
export function readBlocks(container: HTMLElement): DocumentBlock[] {
  const elements = Array.from(container.querySelectorAll<HTMLElement>("[data-node-id]"));
  if (container.dataset.nodeId) elements.unshift(container);
  return elements.filter(element => !element.querySelector("[data-node-id]") && !element.closest(SKIP))
    .map(element => readBlock(element, element.dataset.nodeId!));
}

export function liveBlocks(editor: HTMLElement, rootId: string, preferred?: HTMLElement): DocumentBlock[] {
  // Since 3.8.10 a rich title contains its own Protyle before the document body.
  // Prefer the SDK's body element; DOM-only callers must skip nested editors.
  const content = preferred && editor.contains(preferred) ? preferred :
    Array.from(editor.querySelectorAll<HTMLElement>(".protyle-wysiwyg")).find(element => {
      const owner = element.closest(".protyle");
      return !element.closest(".protyle-title__rich") && (!owner || owner === editor);
    });
  const blocks = content ? readBlocks(content) : [];
  const title = editor.querySelector<HTMLElement>(".protyle-title__input");
  if (title) blocks.unshift(readBlock(title, rootId));
  return blocks;
}

export function mergeBlocks(saved: DocumentBlock[], live: DocumentBlock[]): DocumentBlock[] {
  const replacements = new Map(live.map(block => [block.id, block]));
  const merged = saved.map(block => replacements.get(block.id) || block);
  const known = new Set(saved.map(block => block.id));
  // New unsaved blocks are inserted relative to their live predecessor.
  live.forEach((block, index) => {
    if (known.has(block.id)) return;
    const previous = live[index - 1];
    const before = previous ? merged.findIndex(item => item.id === previous.id) + 1 : 0;
    merged.splice(before, 0, block);
    known.add(block.id);
  });
  return merged;
}

export function matchRange(block: DocumentBlock, match: TextMatch): Range | undefined {
  const first = block.parts.find(part => part.end >= match.start);
  const last = block.parts.find(part => part.end >= match.end);
  if (!first || !last || !first.node.isConnected || !last.node.isConnected) return;
  const range = first.node.ownerDocument.createRange();
  range.setStart(first.node, Math.max(0, match.start - first.start));
  range.setEnd(last.node, Math.max(0, match.end - last.start));
  return range;
}

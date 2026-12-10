/** Preserve list structure and link destinations when copying rendered Markdown. */
export function markdownSelectionText(selection: Selection | null): string | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const element = (node: Node | null) => node instanceof Element ? node : node?.parentElement;
  const root = element(selection.anchorNode)?.closest('.md');
  if (!root || element(selection.focusNode)?.closest('.md') !== root) return;
  if (element(selection.anchorNode)?.closest('input,textarea,[contenteditable=true]') ||
      element(selection.focusNode)?.closest('input,textarea,[contenteditable=true]')) return;
  const range = selection.getRangeAt(0);
  if (element(range.commonAncestorContainer)?.closest('pre,code')) return;
  let structured = false;
  const joinBlocks = (parts: string[]) => parts.reduce((text, part) => {
    const trailing = text.match(/\n+$/)?.[0].length ?? 0;
    const leading = part.match(/^\n+/)?.[0].length ?? 0;
    return trailing && leading && trailing + leading > 2
      ? text.slice(0, -trailing) + '\n\n' + part.slice(leading) : text + part;
  }, '');
  const visit = (node: Node, depth: number): string => {
    if (!range.intersectsNode(node)) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? '';
      return text.slice(node === range.startContainer ? range.startOffset : 0,
        node === range.endContainer ? range.endOffset : text.length);
    }
    if (!(node instanceof Element) || node.matches('button,input,textarea,select,script,style,[aria-hidden=true]')) return '';
    const tag = node.tagName;
    if (tag === 'BR') return '\n';
    if (tag === 'TR') {
      const cells = [...node.children].filter(cell => cell.matches('th,td') && range.intersectsNode(cell));
      return cells.map(cell => visit(cell, depth).replace(/^\n+|\n+$/g, '')).join('\t') + '\n';
    }
    if (tag === 'UL' || tag === 'OL') return '\n' + [...node.children].filter(child => child.tagName === 'LI').map(child => visit(child, depth + 1)).join('') + '\n';
    if (tag === 'LI') {
      const parts: {text: string; nested: boolean}[] = [];
      let own = '';
      const flush = (code = false) => { if (own.trim()) parts.push({text: code ? own.replace(/^\n+|\n+$/g, '') : own.trim(), nested: false}); own = ''; };
      for (const child of node.childNodes) {
        if (child instanceof Element && child.matches('ul,ol')) {
          flush();
          const text = visit(child, depth).replace(/^\n+|\n+$/g, '');
          if (text) parts.push({text, nested: true});
        } else if (child instanceof Element && (child.matches('pre') || child.querySelector('pre'))) {
          flush(); own = visit(child, depth); flush(true);
        } else own += visit(child, depth);
      }
      flush();
      if (!parts.length) return '';
      const parent = node.parentElement;
      let marker = '-';
      if (parent?.tagName === 'OL') {
        let number = Number(parent.getAttribute('start') ?? 1);
        for (const item of parent.children) {
          if (item.tagName !== 'LI') continue;
          if (item.hasAttribute('value')) number = Number(item.getAttribute('value'));
          if (item === node) break;
          number++;
        }
        marker = number + '.';
      }
      const indent = '  '.repeat(Math.max(0, depth - 1));
      let first = true;
      return parts.map(part => {
        if (part.nested) return part.text + '\n';
        structured = true;
        const prefix = first ? marker + ' ' : '  ';
        first = false;
        return indent + prefix + part.text.replace(/\n/g, '\n' + indent + '  ') + '\n';
      }).join('');
    }
    const children = [...node.childNodes].map(child => visit(child, depth));
    const text = tag === 'PRE' || tag === 'CODE' ? children.join('') : joinBlocks(children);
    if (tag === 'A' && text && node.hasAttribute('href')) {
      structured = true;
      const href = node.getAttribute('href')!.replace(/[\s<>\\]/g, char => encodeURIComponent(char));
      return '[' + text.replace(/[\\[\]]/g, '\\$&') + '](<' + href + '>)';
    }
    if (/^(P|DIV|PRE|BLOCKQUOTE|H[1-6])$/.test(tag) && text) return '\n' + text.replace(/^\n+|\n+$/g, '') + '\n';
    return text;
  };
  const text = joinBlocks([...root.childNodes].map(node => visit(node, 0))).replace(/^\n+|\n+$/g, '');
  return structured ? text : undefined;
}

export function installMarkdownCopy() {
  document.addEventListener('copy', event => {
    if (event.defaultPrevented || !event.clipboardData || document.activeElement?.matches('input,textarea,[contenteditable=true]')) return;
    const text = markdownSelectionText(document.getSelection());
    if (text === undefined) return;
    event.clipboardData.setData('text/plain', text);
    event.clipboardData.clearData('text/html');
    event.preventDefault();
  });
}

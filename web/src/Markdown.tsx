import { codeUrls, linkedCode } from './codeUrls.ts';
import hljs from 'highlight.js/lib/common';
import { usePaletteEnabled } from './reading.ts';
import { parseMessageLink, openMessageLink } from './messageLinks.ts';
import { rehypeMentions } from './markdownMentions.ts';
import { rehypeHexColor } from './markdownHexColor.ts';
import { scheduleLayoutRead } from './layoutBatch.ts';
import { isValidElement, useEffect, createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type ExtraProps, type Components } from 'react-markdown';
import 'katex/dist/katex.min.css';
import { MermaidBlock } from './MermaidBlock.tsx';
import { mermaidSource } from './mermaid.ts';
import { documentPath, isDocumentLink, isCodeLink } from './documentLinks.ts';
import { DocumentLink } from './DocumentLink.tsx';
import { CopyButton } from './CopyButton.tsx';
import { CONVERSATION_REMARK_PLUGINS, MARKDOWN_REHYPE_PLUGINS, MARKDOWN_REMARK_PLUGINS } from './markdownMath.ts';
import { codeBlockText, prepareMarkdown } from './markdownSource.ts';
import type { Element, ElementContent, Root } from 'hast';
import { ChartHeader, isShortMeasurement, TableChart } from './TableChart.tsx';
import { markdownExternalUrl, type MarkdownLinkPolicy } from './markdownExternalUrl.ts';
import { MarkdownImage } from './MarkdownImage.tsx';

/** Links a local app opens: AKB documents (Lectern), file URLs, and paths (no scheme). */
const APP_LINK = /^(akb|lectern|file):/i;
// agent-desk links reach the anchor below as written, which keeps only well-formed message links as links.
const transformUrl = (url: string) => {
  if (APP_LINK.test(url) || /^agent-desk:/i.test(url)) return url;
  // A bare filename with a line suffix looks like a URL scheme to Markdown.
  if (/^[^/:?#]+:\d+(?::\d+)?(?:-\d+)?$/.test(url)) {
    const relative = './' + url;
    if (isCodeLink(relative) || isDocumentLink(relative)) return relative;
  }
  return defaultUrlTransform(url);
};

export const isLocalLink = (href: string | undefined) =>
  !!href && (APP_LINK.test(href) || (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#') && !href.startsWith('//')));

const CopySource = createContext<{ markdown: ReturnType<typeof prepareMarkdown>; onNotice?: (message: string) => void } | null>(null);

function useBlockCopy(node: ExtraProps['node'], label: string, content?: () => string) {
  const source = useContext(CopySource);
  const position = node?.position;
  if (!source || position?.start.offset == null || position.end.offset == null) return null;
  return <CopyButton text={content ?? (() => source.markdown.blockSource(position))} label={label} onNotice={source.onNotice} />;
}

const CodeLinkContext = createContext(false);
function LinkableCode({node: _, children, ...props}:ComponentProps<'code'> & ExtraProps) {
  const insideLink=useContext(CodeLinkContext);
  return <code {...props}>{!insideLink&&typeof children==='string'?linkedCode(children):children}</code>;
}

// Highlight only explicitly tagged, bounded code in opted-in reading surfaces.
// Keep the original text for unknown languages and on errors.
function ReadingCode({ children, ...props }: ComponentProps<'pre'>) {
  const enabled = usePaletteEnabled();
  const pre = useRef<HTMLPreElement>(null);
  const code = isValidElement<ComponentProps<'code'>>(children) ? children.props : null;
  const language = code?.className?.match(/(?:^|\s)language-([\w+-]+)(?:\s|$)/)?.[1];
  const text = typeof code?.children === 'string' ? code.children : '';
  const [result, setResult] = useState<{ language: string; text: string; html: string }>();
  useEffect(() => {
    if (!enabled || !language || !text || text.length > 32768 || !pre.current?.closest('.md.reading-palette')) return;
    try {
      if (hljs.getLanguage(language)) setResult({ language, text, html: hljs.highlight(text, { language }).value });
    } catch { /* Keep plain code. */ }
  }, [enabled, language, text]);
  return <pre {...props} ref={pre}>{enabled && result && result.text === text && result.language === language
    ? (codeUrls(text).length ? <code className={code?.className}>{linkedCode(text,result.html)}</code> : <code className={code?.className} dangerouslySetInnerHTML={{__html:result.html}} />) : children}</pre>;
}

function CodeBlock({ node, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const source = mermaidSource(node);
  // Copying a code block yields its code, ready to paste; tables still copy their Markdown.
  const copy = useBlockCopy(node, source == null ? '코드 복사' : 'Mermaid 코드 복사', () => source ?? codeBlockText(node));
  if (source != null) return <MermaidBlock source={source} copy={copy} />;
  const pre = <ReadingCode {...props} />;
  return copy ? <div className="markdown-copy-block">{pre}{copy}</div> : pre;
}

function Table({ node, ...props }: ComponentProps<'table'> & ExtraProps) {
  const copy = useBlockCopy(node, '표 Markdown 복사');
  const table = <table {...props} />;
  return copy ? <div className="markdown-copy-block">{table}{copy}</div> : table;
}

function cellText(node: ElementContent): string {
  if (node.type==='text') return node.value;
  if (node.type!=='element') return '';
  if (node.tagName==='br') return '\n';
  if (node.tagName==='img') return String(node.properties.alt ?? '');
  if (String(node.properties.ariaHidden)==='true') return '';
  if (node.tagName==='semantics') {
    // KaTeX renders the same formula as MathML and HTML. Use its original TeX once.
    const source=elementChildren(node,'annotation').find(child=>child.properties.encoding==='application/x-tex');
    if (source) return cellText(source);
  }
  return node.children.map(cellText).join('');
}
function elementChildren(node: Element | undefined, tag:string) {
  return node?.children.filter((child):child is Element=>child.type==='element' && child.tagName===tag) ?? [];
}
const DocumentColumns = createContext<ReadonlyMap<Element, number> | null>(null);

function TableCell({node, children, ...props}:ComponentProps<'td'> & ExtraProps) {
  const text = typeof children === 'string' ? children : node ? cellText(node) : '';
  const compact = isShortMeasurement(text);
  return <td {...props} data-measurement={compact || undefined}>{children}</td>;
}

function DocumentHeader({node, ...props}:ComponentProps<'th'> & ExtraProps) {
  const columns = useContext(DocumentColumns);
  return <ChartHeader {...props} column={node ? columns?.get(node) : undefined}/>;
}

function DocumentTable(props:ComponentProps<'table'> & ExtraProps) {
  const values=useMemo(()=>{
    const head=elementChildren(elementChildren(props.node,'thead')[0],'tr')[0];
    const cells=elementChildren(head,'th');
    const heads=cells.map(cellText);
    const columns=new Map(cells.map((cell,i)=>[cell,i]));
    const rows=elementChildren(elementChildren(props.node,'tbody')[0],'tr').map(tr=>elementChildren(tr,'td').map(cellText));
    return {heads,rows,columns};
  },[props.node]);
  return <DocumentColumns.Provider value={values.columns}><TableChart heads={values.heads} rows={values.rows}><Table {...props}/></TableChart></DocumentColumns.Provider>;
}

function documentSections() {
  return (root: Root) => {
    const level = ['h2','h1','h3'].find(tag => root.children.some(child => child.type === 'element' && child.tagName === tag));
    if (!level) return;
    const blocks = root.children;
    root.children = [];
    let section: Element | undefined;
    for (const block of blocks) {
      if (block.type === 'element' && (block.tagName === level || block.tagName === 'h1')) {
        section = undefined;
        if (block.tagName === level) {
          section = { type: 'element', tagName: 'section', properties: { className: ['reading-section'] }, children: [] };
          root.children.push(section);
        }
      }
      if (section && block.type !== 'doctype') section.children.push(block);
      else root.children.push(block);
    }
  };
}

/**
 * Conversation bodies are Markdown. Raw HTML is not rendered. Web links open in a new tab; local links
 * go to `onLocalLink` (the hub opens them, since a web page can't reach local apps or files).
 */
export const Markdown = memo(function Markdown({ text, onLocalLink, onNotice, resourceBase, taskId, linkBase, linkPolicy, sections = !!resourceBase, mentions = false, emoji = false }: {
  text: string; mentions?: boolean; emoji?: boolean; onLocalLink?: (href: string) => void; onNotice?: (message: string) => void;
  resourceBase?: string; taskId?: string; linkBase?: string; linkPolicy?: MarkdownLinkPolicy; sections?: boolean;
}) {
  // Hex colors are wrapped before mentions so a code like #FFFFFF is not styled as a desk tag.
  const rehypePlugins = useMemo(() => [
    ...MARKDOWN_REHYPE_PLUGINS, rehypeHexColor,
    ...(mentions ? [rehypeMentions] : []),
    ...(sections ? [documentSections] : []),
  ], [mentions, sections]);
  const markdown = useMemo(() => prepareMarkdown(text), [text]);
  const copySource = useMemo(() => ({ markdown, onNotice }), [markdown, onNotice]);
  const components = useMemo<Components>(() => ({
        pre: CodeBlock,
        code: LinkableCode,
        ol: ({node, ...props}) => {
          const last = Number(props.start ?? 1) + (node ? elementChildren(node, 'li').length : 1) - 1;
          return <ol {...props} style={{...props.style, '--list-indent': (String(last).length + 2) + 'ch'} as React.CSSProperties} />;
        },
        table: resourceBase ? DocumentTable : Table,
        th: DocumentHeader,
        td: TableCell,
        img: ({ src, alt, title }) => <MarkdownImage src={src} alt={alt} title={title} resourceBase={linkPolicy ? undefined : resourceBase}/>,
        a: ({ node: _, ...props }) => <CodeLinkContext.Provider value={true}>{(() => {
          if (linkPolicy?.kind === 'external') return props.href
            ? <a {...props} target="_blank" rel="noopener noreferrer" /> : <span>{props.children}</span>;
          // A malformed app link is plain text, not a link that opens the desk itself in a new tab.
          if (props.href && /^agent-desk:/i.test(props.href) && !parseMessageLink(props.href, 'agent-desk://open')) return <span>{props.children}</span>;
          if (props.href && parseMessageLink(props.href, location.href)) return <a {...props} onClick={event => {
            // Modified clicks keep the browser's new-tab or new-window behaviour, like any other link.
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault(); openMessageLink(props.href!);
          }} />;
          if (!onLocalLink || !isLocalLink(props.href)) return <a {...props} target="_blank" rel="noreferrer" />;
          const path=documentPath(props.href!,linkBase), document=!!taskId&&!/^(akb|lectern):/i.test(path);
          if (document) return <DocumentLink {...props} path={path} taskId={taskId!} previewId={resourceBase?.match(/^\/_preview\/([^/]+)\//)?.[1]} unavailable={linkBase?.startsWith('/_code_snapshot/') ? '이전 버전 문서의 링크입니다. 코드뷰에서 파일을 직접 선택해 주세요.' : undefined} onPreview={()=>onLocalLink(path)} />;
          return <a {...props} className="local-link"
            title={`로컬 앱으로 열기: ${path}`}
            onClick={(e) => {
              e.preventDefault();onLocalLink(path);
            }} />;
        })()}</CodeLinkContext.Provider>,
  }), [resourceBase, onLocalLink, taskId, linkBase, linkPolicy]);
  return (
    <CopySource.Provider value={copySource}>
      <ReactMarkdown remarkPlugins={emoji && text.includes(':') ? CONVERSATION_REMARK_PLUGINS : MARKDOWN_REMARK_PLUGINS} rehypePlugins={rehypePlugins}
        urlTransform={linkPolicy?.kind === 'external' ? url => markdownExternalUrl(url, linkPolicy.baseUrl) ?? '' : transformUrl} components={components}>
        {markdown.text}
      </ReactMarkdown>
    </CopySource.Provider>
  );
});

/** Clamps a long body in the feed with a "더 보기" toggle; `full` shows everything. */
export function LongText({ full, className, onToggle, children }: {
  full: boolean; className: string; onToggle?: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  // Content updates may change overflow without changing the clamped box's dimensions.
  // Batch new bodies and resize notifications into one read phase, then update their toggles.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || full) return;
    let cancel: (() => void) | undefined;
    const measure = () => {
      cancel?.();
      cancel = scheduleLayoutRead(() => {
        const overflows = el.scrollHeight > el.clientHeight + 1;
        return () => setLong(overflows);
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => { observer.disconnect(); cancel?.(); };
  }, [full, children, className]);
  return (
    <>
      <div ref={ref} className={`${className}${full ? '' : ' clamp'}`}>{children}</div>
      {long && onToggle && (
        <button className="link more" title="펼치기 (o)" onClick={(e) => { e.stopPropagation(); onToggle(); }}>
          {full ? '접기' : '더 보기'}
        </button>
      )}
    </>
  );
}

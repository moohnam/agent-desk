/** The same format registry drives link routing, filesystem permissions and renderers. */
export type TextPreviewFormat = 'txt' | 'log' | 'json' | 'jsonl' | 'yaml' | 'toml';
export type PreviewKind = 'html' | 'markdown' | 'text' | 'pdf' | 'image' | 'table';
export interface PreviewFormat { kind: PreviewKind; format?: TextPreviewFormat; language?: string }
const formats: Record<string, PreviewFormat> = {
  md: {kind:'markdown'}, markdown: {kind:'markdown'}, html: {kind:'html'}, htm: {kind:'html'},
  pdf: {kind:'pdf'}, png: {kind:'image'}, jpg: {kind:'image'}, jpeg: {kind:'image'}, webp: {kind:'image'},
  csv: {kind:'table'}, tsv: {kind:'table'},
  txt: {kind:'text',format:'txt'}, log: {kind:'text',format:'log'},
  json: {kind:'text',format:'json',language:'json'}, jsonl: {kind:'text',format:'jsonl',language:'json'},
  yaml: {kind:'text',format:'yaml',language:'yaml'}, yml: {kind:'text',format:'yaml',language:'yaml'},
  toml: {kind:'text',format:'toml',language:'ini'},
};
export function previewFormat(path: string): PreviewFormat | undefined {
  const ext = /\.([a-z\d]+)$/i.exec(path)?.[1].toLowerCase();
  return ext && Object.hasOwn(formats, ext) ? formats[ext] : undefined;
}
export interface TextPreviewPage {
  text: string;
  /** Original one-based line number, even when the first line begins mid-line. */
  firstLine: number;
  totalLines: number;
  /** Byte cursor into the immutable, authorized snapshot; 0 means the beginning. */
  before: number;
  partialFirstLine: boolean;
}
export interface PreviewResult {
  snapshot?:boolean;
  name: string; url: string; kind: PreviewKind; text?: string; identity?: string; scriptVersion?: string;
  format?: TextPreviewFormat; language?: string; page?: TextPreviewPage;
}

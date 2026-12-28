import { DOCUMENT_SELECTION_SCRIPT } from './document-selection.ts';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import type { ServerResponse } from 'node:http';
import { parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import { HttpError } from './errors.ts';
import { TemporaryFiles, SHARED_FILE_LIMIT, sendStream } from './shared-files.ts';
import { previewFormat, type PreviewResult } from '../../shared/file-preview.ts';
import { TextSnapshot } from './text-preview.ts';

async function readTable(path:string) {
  const bytes=await readFile(path);
  if (!bytes.includes(0)) {
    try { return new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch(error) { if (!(error instanceof TypeError)) throw error; }
  }
  throw new HttpError(415,'표 미리보기에는 UTF-8 파일이 필요합니다. UTF-8로 저장한 뒤 다시 열어 주세요.');
}

const TTL = 24 * 60 * 60 * 1000;
const LEASE = 90_000;
const PREVIEW_SCROLL_STYLE = 'html { scrollbar-width: none; } html::-webkit-scrollbar { display: none; }';
const PARALLEL_SOURCES = 4;
const MAX_TRANSFERS = 32;
const versionOf = (identity: string | undefined, bytes: Buffer) =>
  createHash('sha256').update(identity ?? '').update('\0').update(bytes).digest('hex');
const MIME: Record<string,string> = {
  '.html':'text/html; charset=utf-8','.htm':'text/html; charset=utf-8','.md':'text/plain; charset=utf-8','.markdown':'text/plain; charset=utf-8',
  '.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8',
  '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.svg':'image/svg+xml','.ico':'image/x-icon',
  '.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf',
  '.pdf':'application/pdf',
};
const HTML_TAGS=new Set('html head body title style link a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup data dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd li main mark menu nav ol p picture pre q rp rt ruby s samp section small source span strong sub summary sup table tbody td th thead time tr u ul var wbr'.split(' '));
const SVG_TAGS=new Set('svg a style g defs symbol use path rect circle ellipse line polyline polygon text tspan textpath title desc clippath mask pattern marker lineargradient radialgradient stop image filter feblend fecolormatrix fecomponenttransfer fecomposite feconvolvematrix fediffuselighting fedisplacementmap fedistantlight fedropshadow feflood fefunca fefuncb fefuncg fefuncr fegaussianblur femerge femergenode femorphology feoffset fepointlight fespecularlighting fespotlight fetile feturbulence'.split(' '));
const STATIC_ATTRIBUTES=new Set('id class style title lang dir role width height alt loading decoding colspan rowspan span scope headers abbr start reversed type value open datetime cite align valign bgcolor border cellpadding cellspacing color size face translate hidden tabindex draggable contenteditable d x y x1 x2 y1 y2 dx dy cx cy r rx ry points viewbox preserveaspectratio transform fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity clip-path clip-rule mask filter vector-effect paint-order font-family font-size font-style font-weight text-anchor dominant-baseline alignment-baseline textlength lengthadjust offset stop-color stop-opacity gradientunits gradienttransform spreadmethod patternunits patterncontentunits patterntransform markerwidth markerheight markerunits refx refy orient clippathunits maskunits maskcontentunits filterunits primitiveunits in in2 result mode operator k1 k2 k3 k4 values stddeviation edgemode kernelmatrix order targetx targety divisor bias preservealpha scale xchannelselector ychannelselector surfaceScale diffuseconstant specularconstant specularexponent limitingconeangle azimuth elevation flood-color flood-opacity lighting-color numoctaves seed stitchtiles basefrequency tablevalues slope intercept amplitude exponent'.toLowerCase().split(' '));

/** Parse with scripting disabled, matching the response sandbox. Never execute document code. */
function staticDocument(source:string,svg:boolean) {
  const content=source.startsWith('\uFEFF')?source.slice(1):source;
  const document=svg?parseFragment(content,{scriptingEnabled:false}):parse(content,{scriptingEnabled:false});
  const resource=(value:string,image=false)=>{
    if(image&&/^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon);base64,[a-z\d+/=\s]+$/i.test(value))return true;
    // Only document-relative assets, matching serve's single-decoding path rules.
    if(!value||value.startsWith('/')||/[\\\x00-\x1f?#:]/.test(value))return false;
    try {
      const base='https://preview.invalid/_preview/document/';
      const url=new URL(value,base);
      if(!url.href.startsWith(base))return false;
      const path=decodeURIComponent(url.pathname.slice(new URL(base).pathname.length));
      return !/[\\%\x00-\x1f?#:]/.test(path)&&path.split('/').every(part=>part&&!part.startsWith('.'));
    }catch{return false;}
  };
  const visit=(parent:DefaultTreeAdapterTypes.ParentNode,depth=0)=>{
    if(depth>=256){parent.childNodes=[];return;}
    parent.childNodes=parent.childNodes.filter(node=>{
      if(!('tagName' in node))return node.nodeName!=='#comment';
      const tag=node.tagName.toLowerCase(),isSvg=node.namespaceURI==='http://www.w3.org/2000/svg';
      if(!(isSvg?SVG_TAGS:node.namespaceURI==='http://www.w3.org/1999/xhtml'?HTML_TAGS:new Set()).has(tag))return false;
      if(tag==='link'&&!node.attrs.some(attr=>attr.name==='rel'&&attr.value.toLowerCase()==='stylesheet'))return false;
      node.attrs=node.attrs.filter(attr=>{
        const name=attr.name.toLowerCase();
        if(name.startsWith('on'))return false;
        if(isSvg&&attr.namespace==='http://www.w3.org/2000/xmlns/')return (name==='xmlns'&&attr.value==='http://www.w3.org/2000/svg')||(name==='xlink'&&attr.value==='http://www.w3.org/1999/xlink');
        if(name==='href') {
          if(attr.namespace&&attr.namespace!=='http://www.w3.org/1999/xlink')return false;
          if(tag==='a'||(isSvg&&tag!=='image'))return /^#[^\x00-\x20]*$/.test(attr.value);
          return (tag==='link'||(isSvg&&tag==='image'))&&resource(attr.value,tag==='image');
        }
        if(attr.namespace)return false;
        if(name==='src')return tag==='img'&&resource(attr.value,true);
        if(name==='rel')return tag==='link';
        // srcset, ping, actions, targets, autofocus, srcdoc and unknown future URL attributes are omitted.
        return STATIC_ATTRIBUTES.has(name)||name.startsWith('aria-')||name.startsWith('data-');
      });
      visit(node,depth+1);return true;
    });
  };
  visit(document);
  if(!svg) {
    const head=document.childNodes.flatMap(node=>'tagName' in node&&node.tagName==='html'?node.childNodes:[])
      .find(node=>'tagName' in node&&node.tagName==='head');
    if(head&&'childNodes' in head)head.childNodes.push(...parseFragment(`<style>${PREVIEW_SCROLL_STYLE}</style>`).childNodes);
  }
  return serialize(document);
}
export function documentPath(href:string) {
  let path:string;
  try {
    const url=/^file:/i.test(href)?new URL(href):undefined;
    if(url?.hostname && url.hostname!=='localhost')throw Error();
    const raw=(url?url.pathname:href).replace(/#L\d+(-L?\d+)?$/,'');
    if(/[?#\\]/.test(raw))throw Error();
    path=decodeURIComponent(raw).replace(/#L\d+(-L?\d+)?$/,'').replace(/:\d+(:\d+)?(-\d+)?$/,'');
  } catch {throw new HttpError(400,'잘못된 파일 경로입니다');}
  if(!path || /[\x00-\x1f\x7f]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path))throw new HttpError(400,'파일 경로가 필요합니다');
  return posix.normalize(path);
}
// The filesystem reader accepts links. Encode the decoded pathname at that boundary.
const pathHref=(path:string)=>path.split('/').map(encodeURIComponent).join('/');
type Entry = { snapshot?:{owner?:string;allowed:()=>boolean}; read?:PreviewReader; approvedPath?:string; identity?:string; source:string; task:string; href:string; name:string; at:number; busy:number; files:Map<string,Promise<string>>; textSnapshot?:Promise<TextSnapshot> };
type Grant = { entry:Entry; until:number; allowed:()=>boolean; owner?:string; scripts?:string };
export type PreviewReader = (source:string,task:string,href:string,base:string|undefined,receive:(r:Response)=>Promise<string>,approvedPath?:string,signal?:AbortSignal)=>Promise<string>;

/** Aborts when the browser's request ends, finished or not. */
export function requestSignal(res:ServerResponse):AbortSignal {
  const gone=new AbortController();
  if(res.destroyed)gone.abort();else res.once('close',()=>gone.abort());
  return gone.signal;
}

/** Private copies with document-scoped, revocable read capabilities for sandboxed frames. */
export class DocumentPreviews {
  private files: TemporaryFiles;
  private versions = new Set<Entry>();
  private maintenance:Promise<unknown> = Promise.resolve();
  private entries = new Map<string,Entry>();
  private grants = new Map<string,Grant>();
  private queue: { source: string; start: () => void }[] = [];
  private activeSources = new Set<string>();
  private transfers = new Map<Promise<string>,{waiting:number;cancel:()=>void}>();
  private stopped = false;
  private timer = setInterval(()=>{void this.collect().catch(()=>{});},60_000);
  private read:PreviewReader;
  constructor(read:PreviewReader, limits: {maxBytes?:number;maxFiles?:number} = {}) {
    this.read=read;this.files=new TemporaryFiles(undefined,{...limits,managed:true});this.timer.unref();
  }
  private expireGrants() {
    for(const [id,grant] of this.grants)if(Date.now()>=grant.until||!grant.allowed())this.grants.delete(id);
  }
  async archiveSource(id:string,owner:string) {
    this.expireGrants();
    const grant=this.grants.get(id);
    if(!grant || grant.owner!==owner || grant.entry.snapshot || grant.scripts)
      throw new HttpError(403,'원본 문서를 다시 열어 주세요');
    const entry=grant.entry;
    const copy=entry.files.get(entry.name);
    if(!copy)throw new HttpError(404,'보관할 미리보기가 없습니다');
    entry.busy++;
    try {
      const bytes=await readFile(await copy);
      this.expireGrants();
      if(this.grants.get(id)!==grant)throw new HttpError(403,'문서 접근 권한이 만료됐습니다');
      return {source:entry.source,task:entry.task,name:entry.name,href:entry.href,approvedPath:entry.approvedPath,bytes};
    } finally {entry.busy--;}
  }
  private protectedEntry(entry:Entry) {
    return entry.busy>0 || [...this.grants.values()].some(g=>g.entry===entry);
  }
  private readRevision=new WeakMap<Entry,number>();
  async usage() {
    this.expireGrants();
    const sizes=this.files.usage();
    const eligible=new WeakMap<Entry,number>();
    let clearable=0;
    for(const entry of [...this.versions]){
      if(this.protectedEntry(entry)||entry.snapshot)continue;
      const paths=await Promise.allSettled(entry.files.values());
      if(!this.versions.has(entry)||this.protectedEntry(entry))continue;
      eligible.set(entry,this.readRevision.get(entry)??0);
      for(const p of paths)if(p.status==='fulfilled')clearable+=sizes.get(p.value)??0;
    }
    return {bytes:[...sizes.values()].reduce((a,b)=>a+b,0),clearable,clear:()=>this.clearIdle(eligible)};
  }
  async clearIdle(eligible?:WeakMap<Entry,number>) {
    const result={removed:0,failed:0};
    await this.collect(undefined,false,result,eligible);
    return result;
  }
  private collect(size?:number, entryRoom=false,manual?:{removed:number;failed:number},eligible?:WeakMap<Entry,number>) {
    const run=this.maintenance.then(async()=>{
      this.expireGrants();
      const current=new Set(this.entries.values());
      for(const entry of [...this.versions].sort((a,b)=>a.at-b.at)) {
        if(this.protectedEntry(entry)||(manual&&entry.snapshot))continue;
        if(eligible&&eligible.get(entry)!==(this.readRevision.get(entry)??0))continue;
        if(!manual&&current.has(entry)&&Date.now()-entry.at<TTL
          && !(entryRoom&&this.entries.size>=100)&&!(size!==undefined&&!this.files.canReceive(size)))continue;
        // Remove the index and the whole version together; no cached promise may point at a deleted file.
        for(const [key,value] of this.entries)if(value===entry)this.entries.delete(key);
        const results=await Promise.allSettled([...entry.files.values()].map(async work=>{
          const path=await work.catch(()=>null);if(!path)return;
          const bytes=manual?this.files.usage().get(path)??0:0;
          try {await this.files.discard(path);if(manual)manual.removed+=bytes;}
          catch(error){if(!manual)throw error;manual.failed+=bytes;throw error;}
        }));
        // Keep failed deletions in the retired set so a later cleanup can reclaim their quota.
        const failure=results.find(r=>r.status==="rejected");
        if(failure){if(!manual)throw failure.reason;continue;}
        this.versions.delete(entry);
      }
    });
    this.maintenance=run.catch(()=>{});return run;
  }
  renew(id:string) {
    this.expireGrants();const grant=this.grants.get(id);
    if(!grant)throw new HttpError(404,'문서 미리보기가 만료됐습니다. 다시 열어 주세요');
    grant.until=Date.now()+LEASE;grant.entry.at=Date.now();
  }
  private drain() {
    while (this.activeSources.size < PARALLEL_SOURCES) {
      const next = this.queue.findIndex(job => !this.activeSources.has(job.source));
      if (next < 0) return;
      const [job] = this.queue.splice(next, 1);
      this.activeSources.add(job.source);
      job.start();
    }
  }
  private schedule(source: string, read: () => Promise<string>, signal: AbortSignal) {
    const work = new Promise<string>((resolve, reject) => {
      const job = { source, start: () => {
        void Promise.resolve().then(read).then(resolve, reject).finally(() => {
          this.activeSources.delete(source);
          this.drain();
        });
      } };
      this.queue.push(job);
      signal.addEventListener('abort', () => {
        const at = this.queue.indexOf(job);
        if (at >= 0) { this.queue.splice(at, 1); reject(signal.reason); }
      }, { once: true });
    });
    this.drain();
    return work;
  }
  /** Waits for a transfer until `signal` aborts; the last one to stop waiting cancels it. Without a signal it runs to its end. */
  private wait(work:Promise<string>,signal?:AbortSignal) {
    const transfer=this.transfers.get(work);
    if(!transfer)return work;
    transfer.waiting++;
    if(!signal)return work;
    const leave=()=>{if(!--transfer.waiting)transfer.cancel();};
    if(signal.aborted){leave();return work;}
    signal.addEventListener('abort',leave,{once:true});
    return work.finally(()=>signal.removeEventListener('abort',leave));
  }
  private file(entry:Entry,path:string,signal?:AbortSignal):Promise<string> {
    if(entry.approvedPath!==undefined&&path!==entry.name)throw new HttpError(403,'허용한 문서 한 파일만 볼 수 있습니다. 부속 파일은 포함하지 않습니다');
    const prior=entry.files.get(path);
    if(prior)return this.wait(prior,signal).then(async file=>{
      try {await stat(file);return file;}
      catch(error) {
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
        // Another hub may reap crash-age copies while this process is suspended.
        await this.files.discard(file);
        if(entry.files.get(path)===prior){entry.files.delete(path);entry.textSnapshot=undefined;}
        return this.file(entry,path,signal);
      }
    });
    if(this.stopped)throw new HttpError(503,'허브가 종료 중입니다');
    if(this.transfers.size>=MAX_TRANSFERS)throw new HttpError(429,'문서를 불러오는 중입니다. 잠시 뒤 다시 시도해 주세요');
    entry.busy++;
    const canceled=new AbortController();
    // A runner gets one transfer at a time. Another runner can fill an unused global slot.
    const work=this.schedule(entry.source,async()=>{
      if(this.stopped)throw new HttpError(503,'허브가 종료 중입니다');
      const href=path===entry.name?entry.href:posix.join(posix.dirname(entry.href),path);
      const copy=await (entry.read??this.read)(entry.source,entry.task,pathHref(href),path===entry.name?undefined:pathHref(entry.href),async response=>{
        const type=previewFormat(entry.name);
        const limit=type?.format==='log'||type?.kind==='pdf'||type?.kind==='image'?SHARED_FILE_LIMIT:5*1024*1024;
        if(path===entry.name&&Number(response.headers.get('content-length'))>limit)
          throw new HttpError(413,limit===SHARED_FILE_LIMIT?'로그는 50 MB까지 미리 볼 수 있습니다':'문서 본문은 5 MB까지 미리 볼 수 있습니다');
        const result=await this.files.receive(response,size=>this.collect(size));
        if(result.kind!=='file')throw new HttpError(502,'파일 응답이 필요합니다');
        if(path===entry.name) {
          const identity=response.headers.get('x-desk-document-identity');
          entry.identity=identity&&/^[a-f0-9]{64}$/.test(identity)?identity:undefined;
        }
        return result.path;
      },entry.approvedPath,canceled.signal);
      // Nothing refers to a copy completed just after its transfer was canceled.
      if(canceled.signal.aborted)await this.files.discard(copy);
      canceled.signal.throwIfAborted();
      return copy;
    },canceled.signal).catch(error=>{
      if(entry.files.get(path)===work)entry.files.delete(path);
      throw canceled.signal.aborted?new HttpError(499,'문서를 기다리는 화면이 없어 가져오기를 취소했습니다'):error;
    }).finally(()=>{this.transfers.delete(work);entry.busy--;});
    entry.files.set(path,work);
    this.transfers.set(work,{waiting:0,cancel:()=>{
      // A screen that opens the document from now on starts its own transfer.
      if(entry.files.get(path)===work)entry.files.delete(path);
      canceled.abort();
    }});
    return this.wait(work,signal);
  }
  async snapshot(source:string,task:string,name:string,bytes:Buffer,allowed:()=>boolean,owner?:string,resource?:(path:string)=>Promise<Buffer>) {
    if(!previewFormat(name)||name.includes('/')||bytes.length>5*1024*1024)throw new HttpError(413,'렌더링할 파일 형식과 크기를 확인해 주세요 (최대 5 MB)');
    await this.collect(undefined,true);
    if(this.entries.size>=100)throw new HttpError(429,'열어 둔 문서가 너무 많습니다');
    const href='/_code_snapshot/'+randomBytes(24).toString('base64url')+'/'+name;
    const entry:Entry={source,task,href,name,at:Date.now(),busy:0,files:new Map(),snapshot:{owner,allowed},read:async(_source,_task,_href,base,receive)=>{
      if(base)throw new HttpError(404,'부속 파일을 찾을 수 없습니다');
      return receive(new Response(new Uint8Array(bytes),{headers:{'content-length':String(bytes.length)}}));
    }};
    const key=JSON.stringify([source,task,href,null]);
    this.entries.set(key,entry);this.versions.add(entry);
    // Materialize before returning; the browser never supplies snapshot bytes.
    try{await this.file(entry,name);}
    catch(error){this.entries.delete(key);this.versions.delete(entry);throw error;}
    finally{bytes=Buffer.alloc(0);}
    entry.read=async(_source,_task,href,base,receive)=>{
      if(!base||!resource)throw new HttpError(410,'보관한 파일이 만료됐습니다. 코드뷰에서 다시 렌더링해 주세요');
      if(!allowed())throw new HttpError(403,'문서 접근 권한이 취소되었습니다');
      const path=decodeURIComponent(href).slice(entry.href.lastIndexOf('/')+1);
      const bytes=await resource(path);
      return receive(new Response(new Uint8Array(bytes),{headers:{'content-length':String(bytes.length)}}));
    };
    return pathHref(href);
  }
  async prepare(source:string,task:string,href:string,refresh:boolean,allowed:()=>boolean,approvedPath?:string,owner?:string,signal?:AbortSignal):Promise<PreviewResult> {
    href=href.startsWith('/_code_snapshot/')?decodeURIComponent(href):documentPath(href);
    if(approvedPath!==undefined&&(typeof approvedPath!=='string'||!posix.isAbsolute(approvedPath)||approvedPath.length>4096||/[\x00-\x1f]/.test(approvedPath)))throw new HttpError(400,'확인한 문서의 절대 경로가 필요합니다');
    const format=previewFormat(href);
    if(!format)throw new HttpError(400,'미리보기를 지원하지 않는 파일 형식입니다');
    if(this.stopped)throw new HttpError(503,'허브가 종료 중입니다');
    await this.collect(undefined,true);
    const key=JSON.stringify([source,task,href,approvedPath??null]);
    let entry=this.entries.get(key);
    if(href.startsWith('/_code_snapshot/')){
      if(!entry?.snapshot||entry.snapshot.owner!==owner||!entry.snapshot.allowed())throw new HttpError(410,'보관한 파일이 만료됐습니다. 코드뷰에서 다시 렌더링해 주세요');
      refresh=false;
      const permitted=allowed,original=entry.snapshot.allowed;allowed=()=>permitted()&&original();
    }
    if(this.grants.size>=256)throw new HttpError(429,'열어 둔 문서가 너무 많습니다');
    // Explicit document approval must revalidate the source path on each prepare, including symlinks.
    if(!entry||refresh||approvedPath!==undefined){
      if(!entry&&this.entries.size>=100)throw new HttpError(429,'열어 둔 문서가 너무 많습니다');
      entry={source,task,href,approvedPath,name:posix.basename(href),at:Date.now(),busy:0,files:new Map()};
      this.entries.set(key,entry);this.versions.add(entry);
    }
    this.readRevision.set(entry,(this.readRevision.get(entry)??0)+1);
    entry.busy++;entry.at=Date.now();
    try {
      const path=await this.file(entry,entry.name,signal);
      const {kind}=format;
      const text=kind==='table'?await readTable(path):kind==='markdown'||kind==='text'&&format.format!=='log'?await readFile(path,'utf8'):undefined;
      if(kind==='text')entry.textSnapshot??=TextSnapshot.inspect(path);
      const snapshot=kind==='text'?await entry.textSnapshot:undefined;
      const page=snapshot?(format.format==='log'?await snapshot.page():{text:text??'',firstLine:1,totalLines:snapshot.totalLines,before:0,partialFirstLine:false}):undefined;
      const scriptVersion=kind==='html'?versionOf(entry.identity,await readFile(path)):undefined;
      if(!allowed())throw new HttpError(403,'문서 접근 권한이 취소되었습니다');
      if(this.grants.size>=256)throw new HttpError(429,'열어 둔 문서가 너무 많습니다');
      const id=randomBytes(24).toString('base64url');
      this.grants.set(id,{entry,allowed,until:Date.now()+LEASE,owner});
      const url=`/_preview/${id}/${encodeURIComponent(entry.name)}`;
      return {url,name:entry.name,...format,...(entry.snapshot?{snapshot:true}:{}),...(page&&{page}),...(entry.identity&&{identity:entry.identity}),...((kind==='markdown'||kind==='table')&&text!==undefined?{text}:{}),...(scriptVersion&&{scriptVersion})};
    } catch(error) {
      if(this.entries.get(key)===entry)this.entries.delete(key);
      throw error;
    } finally {entry.busy--;void this.collect().catch(()=>{});}
  }
  async textPage(id:string,before:number,owner?:string) {
    this.expireGrants();const grant=this.grants.get(id);
    if(!grant||grant.owner!==owner||!grant.allowed()||!grant.entry.textSnapshot)
      throw new HttpError(404,'텍스트 미리보기가 만료됐습니다. 다시 열어 주세요');
    const entry=grant.entry;entry.busy++;
    try {
      const page=await (await entry.textSnapshot!).page(before);
      if(this.grants.get(id)!==grant||grant.until<=Date.now()||!grant.allowed())throw new HttpError(403,'문서 접근 권한이 취소되었습니다');
      return page;
    }finally{entry.busy--;}
  }
  async interactive(id: string, version: string, owner: string, signal?: AbortSignal) {
    this.expireGrants();
    const grant = this.grants.get(id);
    if (!grant || grant.owner!==owner || !/\.html?$/i.test(grant.entry.name)) throw new HttpError(404,'HTML 미리보기를 다시 열어 주세요');
    const {source,task,href,approvedPath}=grant.entry;
    const refreshed=await this.prepare(source,task,pathHref(href),true,grant.allowed,approvedPath,owner,signal);
    const nextId=refreshed.url.split('/')[2];
    try {
      if(refreshed.scriptVersion!==version)throw new HttpError(409,'문서가 변경되었습니다. 다시 확인한 뒤 JavaScript를 허용하세요.');
      const entry=this.grants.get(nextId)!.entry;
      const bytes=await readFile(await this.file(entry,entry.name));
      if(!grant.allowed()||!this.grants.has(id))throw new HttpError(403,'문서 접근 권한이 취소되었습니다');
      if(versionOf(entry.identity,bytes)!==version)throw new HttpError(409,'문서가 변경되었습니다. 다시 확인한 뒤 JavaScript를 허용하세요.');
      const active=this.grants.get(nextId)!;
      active.scripts=version;
      // A separate capability never upgrades the static URL. Closing/revoking the
      // original preview also revokes this document and all its relative assets.
      active.allowed=()=>this.grants.get(id)===grant&&grant.until>Date.now()&&grant.allowed();
      return {url:refreshed.url};
    } catch(error) { await this.release(nextId); throw error; }
  }
  async release(id:string) {
    const grant=this.grants.get(id);if(!grant)return;
    this.grants.delete(id);grant.entry.at=Date.now();await this.collect();
  }
  /** Reuse only this live document capability, never its directory or another task's approval. */
  approvedPath(id: string | null, source: string, task: string, href: string): string | undefined {
    const grant = id ? this.grants.get(id) : undefined;
    if (!grant || grant.until <= Date.now() || !grant.allowed()) return undefined;
    const entry = grant.entry;
    return entry.source === source && entry.task === task && entry.href === documentPath(href) ? entry.approvedPath : undefined;
  }
  /** `sending` is told whose file is about to be streamed. */
  async serve(id:string,rawPath:string,res:ServerResponse,origin:string,sending?:(owner:string|undefined)=>void) {
    this.expireGrants();const grant=this.grants.get(id);
    if(!grant||!grant.allowed())throw new HttpError(404,'문서 미리보기가 만료됐습니다. 다시 열어 주세요');
    let path:string;
    try {path=decodeURIComponent(rawPath);}catch{throw new HttpError(400,'잘못된 파일 경로입니다');}
    // The main document already has a grant. Apply the narrower resource rules to its attachments.
    if(path!==grant.entry.name&&(!path||path.split('/').some(p=>!p||p.startsWith('.'))||/[\\%\x00-\x1f?#:]/.test(path)))throw new HttpError(403,'문서 폴더 밖의 파일은 볼 수 없습니다');
    const ext=/\.[a-z0-9]+$/i.exec(path)?.[0].toLowerCase();
    const mime=ext && MIME[ext];
    if(!mime)throw new HttpError(415,'미리보기를 지원하지 않는 부속 파일입니다');
    const entry=grant.entry;entry.busy++;entry.at=Date.now();
    try {
    const file=await this.file(entry,path,requestSignal(res));
    if(this.grants.get(id)!==grant||grant.until<=Date.now()||!grant.allowed())throw new HttpError(403,'문서 접근 권한이 취소되었습니다');
    // Only the explicitly approved top-level HTML gets scripts. Other HTML/SVG
    // files in the document directory remain static, including direct navigation.
    const scripts=typeof grant.scripts==='string'&&path===entry.name;
    const selectionBridge=(ext==='.html'||ext==='.htm')&&path===entry.name;
    const nonce=selectionBridge?randomBytes(18).toString('base64'):undefined;
    let body:Buffer|undefined;
    if(['.html','.htm','.svg'].includes(ext)) {
      const bytes=await readFile(file);
      // A temporary copy can disappear during suspension and be fetched again.
      if(scripts&&versionOf(entry.identity,bytes)!==grant.scripts)throw new HttpError(409,'문서가 변경되었습니다. 다시 확인한 뒤 JavaScript를 허용하세요.');
      body=scripts?bytes:Buffer.from(staticDocument(bytes.toString('utf8'),ext==='.svg'));
    }
    if(selectionBridge&&body) {
      // Install keys before document content or parser-blocking assets become visible. Keep the
      // original doctype/BOM and all file bytes; the HTTP charset and sandbox policy stay unchanged.
      const source=body.toString('utf8');
      const bom=source.startsWith('\uFEFF')?1:0;
      const document=parse(source.slice(bom),{sourceCodeLocationInfo:true});
      const html=document.childNodes.find((node):node is DefaultTreeAdapterTypes.Element=>'tagName' in node&&node.tagName==='html');
      const head=html?.childNodes.find((node):node is DefaultTreeAdapterTypes.Element=>'tagName' in node&&node.tagName==='head');
      const doctype=document.childNodes.find(node=>node.nodeName==='#documentType');
      const offset=(head?.sourceCodeLocation?.startTag?.endOffset??html?.sourceCodeLocation?.startTag?.endOffset
        ??doctype?.sourceCodeLocation?.endOffset??0)+bom;
      const at=Buffer.byteLength(source.slice(0,offset));
      body=Buffer.concat([body.subarray(0,at),Buffer.from('<script nonce="'+nonce+'">'+DOCUMENT_SELECTION_SCRIPT+'</script>'),body.subarray(at)]);
    }
    const size=body?.length??(await stat(file)).size;
    const root=`${origin}/_preview/${id}/ ${origin.replace(/^http:/,'https:')}/_preview/${id}/`;
    // Header sandbox also protects direct navigation, not just the UI's iframe.
    const policy=`sandbox${scripts||selectionBridge?' allow-scripts':''}; default-src 'none'; script-src ${scripts?"'unsafe-inline'":nonce?"'nonce-"+nonce+"'":"'none'"}; style-src 'unsafe-inline' ${root}; img-src data: ${root}; font-src data: ${root}; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`;
    if(this.grants.get(id)!==grant||grant.until<=Date.now()||!grant.allowed())throw new HttpError(403,'문서 접근 권한이 취소되었습니다');
    res.writeHead(200,{'content-type':mime,'content-length':size,'cache-control':'no-store','referrer-policy':'no-referrer',
      'x-content-type-options':'nosniff','content-security-policy':policy,'access-control-allow-origin':'*',
      // Defense in depth on supporting browsers, not a cross-browser guarantee.
      'connection-allowlist':`("${origin}/_preview/${id}/*" "${origin.replace(/^http:/,'https:')}/_preview/${id}/*")`,
      'permissions-policy':'camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), payment=()'});
    if(body)res.end(body);else{sending?.(grant.owner);await sendStream(()=>createReadStream(file),res);}
    } finally {entry.busy--;void this.collect().catch(()=>{});}
  }
  async close(){this.stopped=true;clearInterval(this.timer);await Promise.allSettled(this.transfers.keys());await this.maintenance;this.grants.clear();this.entries.clear();this.versions.clear();await this.files.close();}
}

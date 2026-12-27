/** Server-assigned identities. No credentials or native model session IDs on the public timeline. */
export type MemberRole = 'Owner' | 'Editor' | 'Viewer';
/** The engines a hub can run a shared request with. The server stores any well-formed name, so a newer hub's may arrive here. */
export type CollaborationEngine = 'codex' | 'claude' | 'pi';
/** A model ID and effort of the engine. Absent: its default. Members see them, so Pi's stay on the computer that runs it. */
export interface ModelChoice { model?:string; effort?:string }
/** The form of an engine or effort name. */
export const CHOICE_NAME=/^[a-z][a-z0-9-]{0,31}$/;
/** One engine this computer can choose for a shared request. `modelShared`: members see the chosen model. */
export interface SharedEngine {
  engine:CollaborationEngine;
  label:string;
  available:boolean;
  /** Why it is not available. */
  reason?:string;
  modelShared:boolean;
  models:{id:string;label:string;efforts:string[];defaultEffort?:string;isDefault?:boolean}[];
}
/** `engineChoice` false: the server keeps no model or effort yet, so do not offer them. */
export interface SharedEngines { engineChoice:boolean; engines:SharedEngine[] }
export type RunState = 'queued' | 'confirm' | 'running' | 'stopping' | 'cancelled' | 'done' | 'failed';
export interface LineReference { path: string; line: number; revision: string }
export interface TurnInput extends ModelChoice {
  key: string;
  thread: string;
  engine: CollaborationEngine;
  text: string;
  reference?: LineReference;
  takeover?: number;
}
export interface SharedTurn extends ModelChoice {
  takeover?:number;
  seq: number;
  project: string;
  thread: string;
  author: string;
  engine: CollaborationEngine;
  text: string;
  write: boolean;
  state: RunState;
  reference?: LineReference;
}
/** What the hub adds to the answer for `submit` and `startProject`. `notice`: accepted, but not quite as asked. Show it. */
export interface Submitted { notice?:string }
export type InheritedRequest=Pick<SharedTurn,'seq'|'author'|'text'|'reference'>;

// Only follow explicit handovers, never ordinary earlier turns or fork history.
export function inheritedRequests(seq:number,lookup:(seq:number)=>SharedTurn|undefined){
  const requests:InheritedRequest[]=[];
  let next:number|undefined=seq;
  while(next!==undefined){
    const prior=lookup(next);
    if(!prior||prior.seq!==next||(prior.takeover!==undefined&&prior.takeover>=next))
      throw Error('인수할 요청 기록을 확인하세요');
    const {author,text,reference}=prior;
    requests.push({seq:next,author,text:writeRequested(text)?text.slice(6).trimStart():text,reference});
    next=prior.takeover;
  }
  return requests.reverse();
}

export interface DirectoryPage {
  items:{name:string;directory:boolean}[];
  next:string|null;
}
export interface RecordEntry extends ModelChoice {
  engine?:CollaborationEngine;
  id: number;
  thread: string;
  seq: number;
  author: string;
  kind: 'question' | 'answer' | 'change' | 'stop' | 'failure';
  text: string;
  reference?: LineReference;
}
export type ThreadVisibility = 'project'|'selected'|'private';
export interface ThreadAccess {
  creator:string;
  visibility:ThreadVisibility;
  users:string[];
  version:number;
  restrictedFork:boolean;
}
export interface SharedThread { id:string; number?:number; title:string; parent:string|null; access?:ThreadAccess }
export interface ProjectMember { id:string; name:string; role:MemberRole }
export interface MemberChange { id:number; actor:string; subject:string; action:string; at:number }
export interface ProjectState {
  id:string;
  name:string;
  me:string;
  members:ProjectMember[];
  audit:MemberChange[];
  canSetThreadAccess?:boolean;
  threads:SharedThread[];
  turns:SharedTurn[];
  entries:RecordEntry[];
}

/** Epoch ms, null when written before the server kept times. A record's is when it was recorded, a request's when it was sent. */
type Timed = { at:number|null };
export type TimedEntry = RecordEntry & Timed;
/** `rev` grows with every record or request change of this thread; `updated` is the time of the last one. */
export type SyncThread = SharedThread & Timed & { updated:number|null; rev:number };
export interface SyncProject extends Timed {
  id:string;
  name:string;
  role:MemberRole;
  members:ProjectMember[];
  threads:SyncThread[];
}
/** Only `tag` when nothing the member can see changed since that tag. */
export interface SyncResult { tag:string; me?:string; projects?:SyncProject[] }
export interface ThreadPage { rev:number; turns:(SharedTurn & Timed)[]; entries:TimedEntry[]; more:boolean }

// Only an explicit leading tag in the current user's submission can grant a write turn.
// Never scan a model response, the context, quoted material or a draft.
export function writeRequested(input:string) {
  return /^#write(?:\s|$)/.test(input);
}

export interface CollaborationLink {
  id:string;
  address:string;
  workspace:string;
  fingerprint:string;
  port:number;
  connected:boolean;
  admin:boolean;
  projects:{id:string;name:string}[];
  error?:string;
}

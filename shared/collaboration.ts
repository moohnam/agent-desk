/** Server-assigned identities. No credentials or native model session IDs on the public timeline. */
export type MemberRole = 'Owner' | 'Editor' | 'Viewer';
export type CollaborationEngine = 'codex' | 'claude';
export type RunState = 'queued' | 'confirm' | 'running' | 'stopping' | 'cancelled' | 'done' | 'failed';
export interface LineReference { path: string; line: number; revision: string }
export interface TurnInput {
  key: string;
  thread: string;
  engine: CollaborationEngine;
  text: string;
  reference?: LineReference;
  takeover?: number;
}
export interface SharedTurn {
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
    requests.push({seq:next,author,text:requestText(text),reference});
    next=prior.takeover;
  }
  return requests.reverse();
}

export interface DirectoryPage {
  items:{name:string;directory:boolean}[];
  next:string|null;
}
export interface RecordEntry {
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
  /** Grows each time the reader loses the right to write here, so a remembered choice to write can be dropped. */
  writeEpoch:number;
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

/** What was asked, without the tag that granted writing. */
export function requestText(input:string) {
  return writeRequested(input)?input.slice(6).trimStart():input;
}

export interface SharedPerson { id:string; name:string }
/** What a shared record adds to the payload of a desk event. */
export interface SharedEventInfo {
  /** The request this record belongs to. */
  seq:number;
  /** Its present name is in the task's `members`; someone missing there has left. */
  author:string;
  engine?:CollaborationEngine;
  write?:boolean;
  reference?:LineReference;
  /** Written before the server kept times; `ts` is only a sort position. */
  time_unknown?:boolean;
}
/** `interrupt`, `cancel`: my requests only. `interrupt_other`: an owner, naming whose request it is. */
export type SharedAction='interrupt'|'cancel'|'interrupt_other';
/** What an approval card shows of an edit or command of mine on the shared server. */
export interface SharedApprovalInput {
  /** Set for a command, whole. */
  command?:string;
  /** Set for an edit, with either the change or, when it could not be compared, the whole new content. */
  file_path?:string;
  diff?:string;
  content?:string;
  shared:{seq:number;server:string};
}
/** What a shared thread adds to a desk task. Pages offer only what `actions` lists. */
export interface SharedTaskInfo {
  role:MemberRole;
  /** A remembered choice to write is only good for the epoch it was made in. */
  write_epoch:number;
  me:string;
  members:SharedPerson[];
  access?:{visibility:ThreadVisibility;users:SharedPerson[];creator:SharedPerson};
  /** Requests running or waiting, in the order they run. */
  requests:(Pick<SharedTurn,'seq'|'engine'|'write'|'state'>&{author:SharedPerson})[];
  actions:SharedAction[];
  /** Its records could not be read; they are tried again. */
  failed:boolean;
  time_unknown:boolean;
}
/** The connection behind a shared workspace. */
export interface SharedConnection {
  /** `loading`: not everything is here yet, so nothing missing may be taken as deleted. */
  state:'loading'|'ready'|'outdated'|'denied';
  connected:boolean;
  checked_at:string|null;
  /** What this connection keeps in memory. */
  events:number;
  bytes:number;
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

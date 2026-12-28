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
  /** The project's `writeEpoch` the choice to write was made in. A new request to write is refused once it differs. */
  writeEpoch?: number;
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
    requests.push({seq:next,author,text:requestText(text),reference});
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
  if(!writeRequested(input))return input;
  // Blank lines before indented code go, its indent stays.
  const text=input.slice(6),code=text.replace(/^(?:[^\S\n]*\n){2,}/,'');
  return code===text?text.trimStart():code;
}

export interface SharedPerson { id:string; name:string }
/** What a shared record adds to the payload of a desk event. */
export interface SharedEventInfo extends ModelChoice {
  /** The request this record belongs to. */
  seq:number;
  /** Its present name is in the project's `members`; someone missing there has left. */
  author:string;
  /** It is my own request. */
  mine?:true;
  engine?:CollaborationEngine;
  write?:boolean;
  /** The line a request is about, or where a change was made. */
  reference?:LineReference;
  /** Written before the server kept times; `ts` is only a sort position. */
  time_unknown?:boolean;
}
/** `interrupt`, `cancel`: my requests only. `interrupt_other`: an owner, naming whose request it is. `takeover`: another's running request. `access`: who can read the thread. */
export type SharedAction='interrupt'|'cancel'|'interrupt_other'|'takeover'|'access';
/** What an approval card shows of an edit or command of mine on the shared server. */
export interface SharedApprovalInput {
  /** Set for a command, whole. */
  command?:string;
  /** Set for an edit, with either the change or, when it could not be compared, the whole new content. */
  file_path?:string;
  diff?:string;
  content?:string;
  /** The file does not exist yet; its `diff` says nothing when it starts out empty. */
  created?:true;
  shared:{seq:number;server:string};
}
/** A request to a shared thread. The hub reads `text` with `readSharedRequest`, as the page did to show it. */
export interface SharedMessageInput extends ModelChoice {
  text:string;
  engine:CollaborationEngine;
  /** The choice beside the send button, and the `write_epoch` it was made in. */
  write?:boolean;
  write_epoch?:number;
  /** Another's running request to stop and take over with this one. */
  takeover?:number;
  /** The line of a project file it is about. */
  reference?:LineReference;
}
/** The first request of a new thread in a folder of the server. Its project, made if there is none, is open to its members. */
export interface SharedFolderInput extends Omit<SharedMessageInput,'takeover'|'reference'> {
  /** Below the home of the account that runs the server: `~/…`. */
  path:string;
  /** What this hub calls the project. */
  alias?:string;
}
/** The page then lets the picked line go and shows the file again. */
export const LINE_CHANGED='대상 파일과 줄을 다시 확인하세요';
/** The server has another request with this ID: the earlier one did arrive. */
export const EARLIER_ACCEPTED='앞 요청은 이미 접수됐습니다. 이 글을 새 요청으로 보낼까요?';
/** The first request of a new thread; every member can read it unless `visibility` says otherwise. */
export interface SharedThreadInput extends Omit<SharedMessageInput,'takeover'|'reference'> {
  project_id:string;
  visibility?:ThreadVisibility;
  users?:string[];
}
/** What a shared project adds to a desk project. Members are listed here once, not with every thread. */
export interface SharedProjectInfo {
  role:MemberRole;
  /** A remembered choice to write is only good for the epoch it was made in. */
  write_epoch:number;
  me:string;
  members:ProjectMember[];
}
/** What a shared thread adds to a desk task; people are member IDs of its project. Pages offer only what `actions` lists. */
export interface SharedTaskInfo {
  access?:ThreadAccess;
  /** Requests running or waiting, in the order they run. */
  requests:Pick<SharedTurn,'seq'|'author'|'engine'|'model'|'effort'|'write'|'state'|'reference'>[];
  actions:SharedAction[];
  /**
   * Its records could not be read, or not yet: the thread is listed without them, and they are tried again.
   * When this turns false they are there, though no event announces them: a page reads the thread and its columns again.
   */
  failed:boolean;
  /** Why my last request failed on this computer. Members see only that it failed. */
  problem?:string;
  time_unknown:boolean;
}
/** The connection behind a shared workspace. */
export interface SharedConnection {
  /** `loading`: not everything is here yet, so nothing missing may be taken as deleted. */
  state:'loading'|'ready'|'outdated'|'denied';
  connected:boolean;
  checked_at:string|null;
  /** What this connection keeps in memory, once it is `ready`. */
  events?:number;
  bytes?:number;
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

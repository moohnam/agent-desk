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
export interface RecordEntry {
  id: number;
  thread: string;
  seq: number;
  author: string;
  kind: 'question' | 'answer' | 'change' | 'stop' | 'failure';
  text: string;
  reference?: LineReference;
}
export interface SharedThread { id:string; title:string; parent:string|null }
export interface ProjectMember { id:string; name:string; role:MemberRole }
export interface MemberChange { id:number; actor:string; subject:string; action:string; at:number }
export interface ProjectState {
  id:string;
  name:string;
  me:string;
  members:ProjectMember[];
  audit:MemberChange[];
  threads:SharedThread[];
  turns:SharedTurn[];
  entries:RecordEntry[];
}

// Only an explicit leading tag in the current user's submission can grant a write turn.
// Never scan a model response, the context, quoted material or a draft.
export function writeRequested(input:string) {
  return /^#write(?:\s|$)/.test(input);
}

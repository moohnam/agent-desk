import type {CollaborationEngine,ModelChoice} from './collaboration.ts';
import type {ModelCatalogs} from './model-catalog.ts';

/**
 * One model call for a shared request, made by this computer's own runner. The model gets no local tools.
 * The calls and their results are never stored: a result that cannot be delivered is lost, and the request fails.
 */
export interface SharedModelRun extends ModelChoice {
  action:'run'; engine:CollaborationEngine;
  /** Where the connection keeps its model sessions. */
  folder:string;
  /** The desk account chosen before the request started. null: the CLI's own login. */
  account:string|null;
  /** Who the plan said the account was signed in as. The call is refused if that changed. */
  login?:string;
  native?:string; input:string;
}
export type SharedModelRequest =
  /** Which account a request that starts now would use. */
  | {action:'plan'; engine:CollaborationEngine}
  | SharedModelRun
  /** Stops the run with the same ID. */
  | {action:'cancel'};
/** What the gateway may ask of the local workspace. */
export type SharedModelCall = ({action:'plan'; engine:CollaborationEngine} & ModelChoice) | SharedModelRun | {action:'info'};

export interface SharedModelReport {
  account?:string|null;
  /** Tells apart who the account is signed in as, without naming anyone. Absent when not known. */
  login?:string;
  native?:string; output?:string;
  /** Why this computer could not run it. Only its owner may see this. */
  problem?:string;
  /** The model was certainly not called, so asking again repeats nothing. */
  notStarted?:true;
  /** The connection ended first, so nobody knows whether the model answered. */
  lost?:true;
}
export interface SharedModelReply extends SharedModelReport,ModelChoice {
  /** The runner does not know these calls. */
  unsupported?:true;
}
export interface SharedModelInfo {
  /** Absent while no runner is connected. */
  supported?:boolean;
  /** Which engines the runner reads the lists of. */
  engines?:string[];
  catalogs:ModelCatalogs;
  /** What the desk's settings use for a request that names no model. */
  defaults:Partial<Record<CollaborationEngine,ModelChoice>>;
}

const text=(value:unknown)=>value===undefined||typeof value==='string';
export function validSharedModelRequest(value:unknown):value is SharedModelRequest{
  if(!value||typeof value!=='object')return false;
  const v=value as Record<string,unknown>;
  if(v.action==='cancel')return true;
  if(typeof v.engine!=='string'||![v.native,v.model,v.effort,v.login].every(text))return false;
  return v.action==='plan'||v.action==='run'&&typeof v.folder==='string'&&/^\/[^\0]+$/.test(v.folder)&&!v.folder.split('/').includes('..')
    &&(v.account===null||typeof v.account==='string'&&/^[a-f0-9-]{36}$/.test(v.account))
    &&typeof v.input==='string';
}
export function validSharedModelReport(value:unknown):value is SharedModelReport{
  if(!value||typeof value!=='object')return false;
  const v=value as Record<string,unknown>;
  return [v.native,v.output,v.problem,v.login].every(text)&&(v.account==null||typeof v.account==='string')
    &&[v.notStarted,v.lost].every(flag=>flag===undefined||flag===true);
}

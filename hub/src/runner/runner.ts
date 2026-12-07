import {homedir} from 'node:os';
import {AccountProfiles} from './account-profiles.ts';
import type {ProfileAction} from '../../../shared/account-profiles.ts';
import { signRequest } from '../request-proof.ts';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { runnerModelCatalogs } from './model-catalog.ts';
import type { Capabilities, Engine, EngineAdapter, HubToRunner, LiveSession, RunnerToHub } from '../../../shared/protocol.ts';
import { config } from '../config.ts';
import { requireAdmission } from '../runtime-control.ts';
import { startClaude } from './claude.ts';
import type { StartEngine } from './engine.ts';
import { startPi } from './pi.ts';
import { AgyModeError, startAgy } from './agy.ts';
import { startCodex } from './codex.ts';
import { materializeSkillSnapshot, pruneSkillSnapshots } from './skill-input.ts';
import type { RunnerMcp } from './managed-mcp.ts';
import { checkUsageRequest, type UsageReport, type UsageRequest } from '../../../shared/runner-usage.ts';
import { readRunnerUsage } from '../usage.ts';


const ENGINES: Record<Engine, StartEngine> = { claude: startClaude, codex: startCodex, agy: startAgy, pi: startPi };

interface Entry {
  adapter: EngineAdapter | null;
  live: LiveSession;
  idleTimer: NodeJS.Timeout | null;
  skillsHome?: string;
  snapshotHomes: Set<string>;
  modelChange?: Promise<void>;
  modelError?: string;
  profileClosed?:()=>void;
  engine?:Engine;
  deliveryVersion: number;
  pendingSends: Set<symbol>;
}
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const effectiveBusy = (e: Entry) => e.live.busy || e.pendingSends.size > 0;
const idle = (e: Entry) => !e.profileClosed && !effectiveBusy(e) && !e.modelChange && !e.live.approvals.length && !e.live.background?.length;

/** Runs engine sessions on this machine. Talks to the hub only through protocol messages. */
export class Runner {
  readonly id: string;
  private emit: (m: RunnerToHub) => void;
  // One entry per session; a replaced or closed adapter's later messages are dropped by identity.
  private sessions = new Map<string, Entry>();
  private idleMs: number;
  /** Test override: one start function for every engine. */
  private start: StartEngine | null;
  private mcp?: RunnerMcp;
  private catalogListener?: () => void;
  private catalogSignature = '';
  private piEnabled:boolean;
  private profilesEnabled:boolean;
  private profilesStore?:AccountProfiles;
  private switchingProfiles=new Map<string,{rejectedInput:boolean}>();
  private profileRequests=new Map<string,Promise<void>>();
  private get profiles(){return this.profilesStore ??= new AccountProfiles(this.receiptPath+'.profiles',process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude'));}
  private usage = new Map<Engine, { requestId: string; report?: UsageReport }>();

  constructor(id: string, emit: (m: RunnerToHub) => void, opts: { idleMs?: number; start?: StartEngine; mcp?: RunnerMcp; receiptPath?: string; pi?:boolean; profiles?:AccountProfiles } = {}) {
    this.id = id;
    this.piEnabled=opts.pi!==false;
    this.profilesStore=opts.profiles;
    this.profilesEnabled=!opts.start||!!opts.profiles;
    this.receiptPath = opts.receiptPath ?? join(dirname(config.dbPath),'request-receipts.db');
    this.emit = emit;
    this.idleMs = opts.idleMs ?? config.runner.idleMs;
    this.start = opts.start ?? null;
    this.mcp = opts.mcp;
  }

  private async profileCommand(requestId:string,request:ProfileAction,retainedSessionIds?:string[],existingSession=false){
    try{
      let loginCommand:string|undefined;
      const session='session' in request?request.session:undefined;
      switch(request.action){
        case 'create':this.profiles.create(request.name);break;
        case 'check':await this.profiles.check(request.id);break;
        case 'login':loginCommand=this.profiles.loginCommand(request.id);break;
        case 'remove':
          if(this.switchingProfiles.size)throw new Error('계정 변경 중입니다. 완료 후 다시 제거하세요');
          this.profiles.remove(request.id,retainedSessionIds===undefined?undefined:new Set([...retainedSessionIds,...this.sessions.keys()]));break;
        case 'default':this.profiles.setDefault(request.id||null);break;
        case 'select':{
          if(this.switchingProfiles.has(request.session))throw new Error('이미 계정을 변경하고 있습니다');
          const switching={rejectedInput:false};
          this.switchingProfiles.set(request.session,switching);
          const release=()=>{
            if(this.switchingProfiles.get(request.session)===switching)this.switchingProfiles.delete(request.session);
            if(!switching.rejectedInput)return;
            switching.rejectedInput=false;
            const current=this.sessions.get(request.session);
            this.emit({type:'busy',sessionId:request.session,busy:!!current&&(effectiveBusy(current)||!!current.modelChange)});
          };
          let awaitingClose=false;
          try{
            const id=request.id||null;
            if(id){await this.profiles.check(id);if(this.profiles.view().profiles.find(p=>p.id===id)?.status!=='ready')throw new Error('이 계정의 Claude 로그인을 먼저 완료하세요');}
            const entry=this.sessions.get(request.session);
            if(entry && (entry.engine!=='claude'||!idle(entry)))throw new Error('현재 실행·승인·백그라운드 작업이 끝난 뒤 계정을 변경하세요');
            if(entry){
              awaitingClose=true;
              if(entry.idleTimer)clearTimeout(entry.idleTimer);entry.idleTimer=null;
              try{await new Promise<void>((resolve,reject)=>{
                let expired=false;
                const timer=setTimeout(()=>{expired=true;reject(new Error('세션 종료를 아직 확인하지 못했습니다. 종료 후 다시 선택하세요'));},15000);
                entry.profileClosed=()=>{
                  clearTimeout(timer);
                  try{if(!expired)this.profiles.bind(request.session,id);this.switchingProfiles.delete(request.session);if(expired)queueMicrotask(release);resolve();}
                  catch(error){reject(error);}
                };
                try{entry.adapter?.close();}catch(e){awaitingClose=false;entry.profileClosed=undefined;clearTimeout(timer);reject(e);}
              });}finally{if(!this.sessions.has(request.session))this.switchingProfiles.delete(request.session);}
            }
            awaitingClose=false;
            if(!entry)this.profiles.bind(request.session,id);
            this.emit({type:'event',sessionId:request.session,event:{kind:'status',state:'account_changed',detail:{message:'사용자가 계정을 변경했습니다',profileId:id,profileName:this.profiles.view().profiles.find(p=>p.id===id)?.name??'기존 CLI 로그인'}}});
          }finally{if(!awaitingClose||!this.sessions.has(request.session))release();}
          break;
        }
      }
      this.emit({type:'account_profiles',sessionId:requestId,report:{requestId,view:this.profiles.view(session,existingSession),...(loginCommand&&{loginCommand})}});
    }catch(error){this.emit({type:'account_profiles',sessionId:requestId,report:{requestId,error:errorText(error)}});}
  }

  /** `close`: understands the close command (older runners ignore it). */
  get capabilities(): Capabilities { return { engines: Object.keys(ENGINES).filter(e=>this.piEnabled||e!=='pi'), close: true, skillSnapshot: true, instructions: true, connectorMcp: true, modelCatalogs: Object.fromEntries(Object.entries(runnerModelCatalogs.snapshot()).filter(([e])=>this.piEnabled||e!=='pi')), usage: true, accountProfiles:true }; }

  usageReports() {
    return [...this.usage.values()].flatMap(({ report }) => report ? [report] : []);
  }

  exchangeUsage(sent: UsageReport[], requests: UsageRequest[] | undefined) {
    for (const report of sent) {
      const entry = this.usage.get(report.value.engine);
      if (entry?.report === report) entry.report = undefined;
    }
    if (Array.isArray(requests)) for (const request of requests.slice(0, 3)) this.refreshUsage(request);
  }

  private refreshUsage(request: UsageRequest, deliver?: (report: UsageReport) => void) {
    if (!checkUsageRequest(request) || this.usage.get(request.engine)?.requestId === request.requestId) return;
    const entry: { requestId: string; report?: UsageReport } = { requestId: request.requestId };
    this.usage.set(request.engine, entry);
    void readRunnerUsage(request.engine, request.refresh).then(value => {
      if (this.usage.get(request.engine) !== entry) return;
      const report = { requestId: request.requestId, value };
      if (deliver) deliver(report);
      else entry.report = report;
    });
  }

  /** Production entry points opt in; metadata refresh never touches session adapters. */
  startModelRefresh(changed: () => void = () => {}) {
    this.catalogListener = changed;
    this.refreshModels();
  }
  refreshModels(force=false) {
    for (const engine of this.capabilities.engines as Engine[]) void runnerModelCatalogs.read(engine,force).then(() => {
      const signature = JSON.stringify(runnerModelCatalogs.snapshot());
      if (signature !== this.catalogSignature) { this.catalogSignature = signature; this.catalogListener?.(); }
    });
  }

  /** Sessions still running, so a reconnecting hub can learn what is busy and awaiting approval. */
  snapshot(): LiveSession[] {
    return [...this.sessions.values()].map(entry => ({ ...entry.live, busy:effectiveBusy(entry) || !!entry.modelChange, approvals:[...entry.live.approvals] }));
  }

  /** Stops this process's engines without treating their queued input as user-cancelled. */
  shutdown() {
    this.catalogListener = undefined;
    for (const [sessionId, entry] of this.sessions) {
      this.drop(sessionId, entry);
      let error: string | undefined;
      try { entry.adapter?.close(); } catch (e) { error = errorText(e); }
      this.emit({ type: 'closed', sessionId, busy: entry.live.busy, reason: 'shutdown', ...(error && { error }) });
    }
    this.receipts?.close();
    this.receipts = undefined;
  }

  /**
   * Arms the idle timer when the session has nothing in progress, disarms it otherwise. Work left
   * running in the background (a subagent) counts: closing would end it.
   */
  private schedule(sessionId: string, entry: Entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (!idle(entry)) return;
    entry.idleTimer = setTimeout(() => this.closeIdle(sessionId, entry), this.idleMs);
    entry.idleTimer.unref?.();
  }

  private reportBusy(sessionId: string, entry: Entry) {
    if (this.sessions.get(sessionId) !== entry) return;
    this.emit({type:'busy',sessionId,busy:effectiveBusy(entry)});
    this.schedule(sessionId,entry);
  }

  private closeIdle(sessionId: string, entry: Entry) {
    if (this.sessions.get(sessionId) !== entry || !idle(entry)) return;
    this.drop(sessionId, entry);
    entry.adapter?.close();
    this.emit({ type: 'closed', sessionId, busy: false, reason: 'idle' });
  }

  private drop(sessionId: string, entry: Entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (this.sessions.get(sessionId) === entry) this.sessions.delete(sessionId);
  }

  /** Applies an adapter's message to the session state; false when the message is stale and dropped. */
  private track(entry: Entry, m: RunnerToHub): boolean {
    if (m.type === 'hello') return true;
    if (this.sessions.get(m.sessionId) !== entry) return false;
    const s = entry.live;
    switch (m.type) {
      case 'busy':
        s.busy = m.busy; m.busy = effectiveBusy(entry); this.schedule(m.sessionId, entry); break;
      case 'background': s.background = m.tasks; this.schedule(m.sessionId, entry); break;
      case 'approval_request':
        s.approvals.push({ approvalId: m.approvalId, toolName: m.toolName, input: m.input });
        this.schedule(m.sessionId, entry);
        break;
      case 'approval_cancelled':
        s.approvals = s.approvals.filter((a) => a.approvalId !== m.approvalId);
        this.schedule(m.sessionId, entry);
        break;
      case 'closed':
        this.drop(m.sessionId, entry);
        entry.profileClosed?.();
        // Tell the hub whether the session ended mid-turn.
        m.busy = s.busy;
        break;
    }
    return true;
  }

  /**
   * Runs an adapter call whose failure belongs to that session: reported as a warning on it
   * instead of rejecting unhandled, which would take every session of the daemon down.
   */
  private attempt(sessionId: string, what: string, call: (a: EngineAdapter) => Promise<void>) {
    const adapter = this.sessions.get(sessionId)?.adapter;
    if (!adapter) return;
    const report = (err: unknown) => this.emit({
      type: 'event', sessionId, event: { kind: 'status', state: 'warning', detail: err instanceof AgyModeError ? err.detail : { message: `${what}: ${errorText(err)}` } },
    });
    try { call(adapter).catch(report); } catch (err) { report(err); }
  }

  private receipts?: DatabaseSync;
  private receiptPath: string;
  private receipt(sessionId:string,id:string,phase:'received'|'started'|'missing') {
    this.emit({type:'event',sessionId,event:{kind:'status',state:'request_receipt',detail:{id,phase}}});
  }

  handle(cmd: HubToRunner, mcp = this.mcp) {
    if (cmd.type === 'start' || cmd.type === 'send') requireAdmission();
    if ((cmd.type === 'start' || cmd.type === 'send' || cmd.type === 'request_probe') && cmd.requestInputId) {
      if (!this.receipts) {
        mkdirSync(dirname(this.receiptPath),{recursive:true});
        this.receipts = new DatabaseSync(this.receiptPath);
        this.receipts.exec('CREATE TABLE IF NOT EXISTS receipt(session TEXT,id TEXT,started INTEGER DEFAULT 0,PRIMARY KEY(session,id))');
      }
      const id = cmd.requestInputId;
      if (cmd.type === 'request_probe') {
        const row = this.receipts.prepare('SELECT started FROM receipt WHERE session=? AND id=?').get(cmd.sessionId,id);
        this.receipt(cmd.sessionId,id,row ? (row.started ? 'started':'received') : 'missing');
        return;
      }
      const inserted = this.receipts.prepare('INSERT OR IGNORE INTO receipt(session,id) VALUES (?,?)').run(cmd.sessionId,id);
      const old = this.receipts.prepare('SELECT started FROM receipt WHERE session=? AND id=?').get(cmd.sessionId,id);
      this.receipt(cmd.sessionId,id,old?.started ? 'started':'received');
      if (!inserted.changes) return;
    }
    switch (cmd.type) {
      case 'account_profiles': {
        if(cmd.expiresAt!==undefined&&Date.now()>cmd.expiresAt){this.emit({type:'account_profiles',sessionId:cmd.sessionId,report:{requestId:cmd.sessionId,error:'계정 요청이 만료되어 적용하지 않았습니다. 다시 시도하세요.'}});break;}
        if(!this.profileRequests.has(cmd.sessionId)){
          const work=this.profileCommand(cmd.sessionId,cmd.request,cmd.retainedSessionIds,cmd.existingSession);this.profileRequests.set(cmd.sessionId,work);
          void work.finally(()=>this.profileRequests.delete(cmd.sessionId));
        }
        break;
      }
      case 'refresh_models': this.refreshModels(cmd.force); break;
      case 'refresh_usage': this.refreshUsage(cmd.request, report => this.emit({ type: 'usage', sessionId: cmd.sessionId, report })); break;
      case 'start': {
        if (mcp && cmd.requestCredential) this.emit({type:'event',sessionId:cmd.sessionId,event:{
          kind:'status',state:'request_receipt',detail:{phase:'bound',proof:signRequest(cmd.requestCredential,['bound',cmd.sessionId])},
        }});
        if(this.switchingProfiles.has(cmd.sessionId)){this.switchingProfiles.get(cmd.sessionId)!.rejectedInput=true;this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'error',detail:{message:'계정 변경 중입니다. 완료 후 다시 보내주세요.'}}});break;}
        const old = this.sessions.get(cmd.sessionId);
        if (old) { this.drop(cmd.sessionId, old); old.adapter?.close(); }
        const entry: Entry = { adapter: null, engine:cmd.engine, live: { sessionId: cmd.sessionId, busy: false, approvals: [] }, idleTimer: null, skillsHome: cmd.skillsHome, snapshotHomes: new Set(), deliveryVersion:0, pendingSends:new Set() };
        this.sessions.set(cmd.sessionId, entry);
        // An engine this runner doesn't know (a newer hub talking to an older daemon) must not run as another engine.
        const start = this.start ?? (Object.hasOwn(ENGINES, cmd.engine) ? ENGINES[cmd.engine] : null);
        try {
          if(cmd.engine==='pi'&&!this.piEnabled)throw new Error('Pi · LM Studio는 로컬 러너에서만 지원합니다');
          if (!start) throw new Error(`이 러너는 ${cmd.engine} 엔진을 모릅니다. 러너를 다시 시작하세요`);
          const skillSnapshotHome = cmd.skillSnapshot
            ? materializeSkillSnapshot(cmd.skillsHome ?? config.skillsHome, cmd.skillSnapshot, this.protectedHomes()) : undefined;
          if (skillSnapshotHome) entry.snapshotHomes.add(skillSnapshotHome);
          const managedProfile=cmd.engine==='claude'&&this.profilesEnabled;
          const profileId=managedProfile?this.profiles.selected(cmd.sessionId,!!cmd.resume&&!cmd.fork):null;
          if(managedProfile)this.profiles.bind(cmd.sessionId,profileId);
          entry.adapter = start({
            ...(profileId && {claudeConfigDir:this.profiles.directory(profileId)}),
            sessionId: cmd.sessionId, cwd: cmd.cwd, prompt: cmd.prompt, requestInputId: cmd.requestInputId,
            onRequestStarted: id => {
              if (this.sessions.get(cmd.sessionId) !== entry) return;
              const changed = this.receipts?.prepare('UPDATE receipt SET started=1 WHERE session=? AND id=? AND started=0').run(cmd.sessionId,id).changes;
              if (changed) this.receipt(cmd.sessionId,id,'started');
            }, resume: cmd.resume, fork: cmd.fork, permissionMode: cmd.permissionMode,
            connectorMcp: cmd.connectorMcp, instructions: cmd.instructions, model: cmd.model, effort: cmd.effort, skills: cmd.skills, skillsHome: cmd.skillsHome, skillSnapshotHome, subagents: cmd.subagents, subagentLinks: cmd.subagentLinks, mcp: mcp && cmd.requestCredential ? {...mcp,sessionCredential:cmd.requestCredential} : mcp,
            emit: (m) => { if (this.track(entry, m)) this.emit(m); },
          });
        } catch (err) {
          if (this.sessions.get(cmd.sessionId) === entry) this.drop(cmd.sessionId, entry);
          this.emit({ type: 'closed', sessionId: cmd.sessionId, busy: false, error: errorText(err) });
          break;
        }
        if (this.sessions.get(cmd.sessionId) === entry) this.schedule(cmd.sessionId, entry);
        if (entry.snapshotHomes.size) this.prune(entry.skillsHome ?? config.skillsHome);
        break;
      }
      case 'send': {
        if(this.switchingProfiles.has(cmd.sessionId)){this.switchingProfiles.get(cmd.sessionId)!.rejectedInput=true;this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'error',detail:{message:'계정 변경 중입니다. 완료 후 다시 보내주세요.'}}});break;}
        const entry = this.sessions.get(cmd.sessionId);
        if (!entry?.adapter) break;
        let skillSnapshotHome: string | undefined;
        try {
          skillSnapshotHome = cmd.skillSnapshot
            ? materializeSkillSnapshot(entry.skillsHome ?? config.skillsHome, cmd.skillSnapshot, this.protectedHomes()) : undefined;
        } catch (err) {
          this.emit({ type: 'event', sessionId: cmd.sessionId, event: { kind: 'status', state: 'error', detail: {
            message: `스킬 스냅샷 준비 실패: ${errorText(err)}`,
          } } });
          if (!entry.live.busy) this.emit({ type: 'busy', sessionId: cmd.sessionId, busy: false });
          break;
        }
        if (skillSnapshotHome) entry.snapshotHomes.add(skillSnapshotHome);
        const version = entry.deliveryVersion;
        const deliver = () => {
          if (this.sessions.get(cmd.sessionId) !== entry || !entry.adapter || entry.deliveryVersion !== version) return;
          if (entry.modelError) {
            this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'error',detail:{message:`모델 변경 실패로 입력을 실행하지 않았습니다: ${entry.modelError}. 모델·effort 태그를 다시 지정해 재시도하세요.`}}});
            return;
          }
          entry.adapter.send(cmd.text, cmd.skills, cmd.steer, skillSnapshotHome,cmd.requestInputId,cmd.inputEventId);
        };
        if (entry.modelChange) {
          const token = Symbol(); entry.pendingSends.add(token); this.reportBusy(cmd.sessionId,entry);
          void entry.modelChange.then(deliver).catch(error => {
            if (this.sessions.get(cmd.sessionId) === entry) this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'error',detail:{message:`입력 전달 실패: ${errorText(error)}`}}});
          }).finally(() => { entry.pendingSends.delete(token); this.reportBusy(cmd.sessionId,entry); });
        } else { deliver(); if (entry.modelError) this.reportBusy(cmd.sessionId,entry); }
        if (skillSnapshotHome) this.prune(entry.skillsHome ?? config.skillsHome);
        break;
      }
      case 'set_mode':
        this.attempt(cmd.sessionId, '모드 변경 실패', (a) => a.setMode(cmd.permissionMode));
        break;
      case 'set_model': {
        const entry = this.sessions.get(cmd.sessionId);
        if (!entry?.adapter) break;
        const adapter = entry.adapter;
        const changing = (entry.modelChange ?? Promise.resolve()).then(async () => {
          if (this.sessions.get(cmd.sessionId) !== entry) return;
          await adapter.setModel(cmd.model,cmd.effort);
          entry.modelError = undefined;
        });
        const settled = changing.catch(error => {
          if (this.sessions.get(cmd.sessionId) !== entry) return;
          entry.modelError = errorText(error);
          this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'warning',detail:{message:`모델 변경 실패: ${entry.modelError}`}}});
        }).finally(() => {
          if (entry.modelChange === settled) entry.modelChange = undefined;
          this.schedule(cmd.sessionId,entry);
        });
        entry.modelChange = settled;
        this.schedule(cmd.sessionId,entry);
        break;
      }
      case 'interrupt': {
        const entry = this.sessions.get(cmd.sessionId);
        if (entry) {
          entry.deliveryVersion++;
          const pending = entry.pendingSends.size > 0;
          entry.pendingSends.clear();
          if (pending && !entry.live.busy) this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'interrupted',detail:{subtype:'interrupted'}}});
          if (pending) this.reportBusy(cmd.sessionId,entry);
        }
        this.attempt(cmd.sessionId, '중단 실패', (a) => a.interrupt());
        break;
      }
      case 'close': {
        const entry = this.sessions.get(cmd.sessionId);
        if (!entry) break;
        this.drop(cmd.sessionId, entry);
        entry.adapter?.close();
        this.emit({ type: 'closed', sessionId: cmd.sessionId, busy: entry.live.busy, reason: 'user' });
        break;
      }
      case 'approval_result': {
        const entry = this.sessions.get(cmd.sessionId);
        if (!entry || !entry.live.approvals.some(a=>a.approvalId===cmd.approvalId)) break;
        entry.live.approvals = entry.live.approvals.filter((a) => a.approvalId !== cmd.approvalId);
        entry.adapter?.resolveApproval(cmd.approvalId, cmd.allow, cmd.message, cmd.answers);
        // Legacy hubs accept this receipt envelope and ignore unknown phases.
        this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'request_receipt',
          detail:{phase:'approval_resolved',approvalId:cmd.approvalId}}});
        this.schedule(cmd.sessionId, entry);
        break;
      }
    }
  }

  private prune(skillsHome: string) {
    pruneSkillSnapshots(skillsHome, this.protectedHomes());
  }

  private protectedHomes() { return [...this.sessions.values()].flatMap(entry => [...entry.snapshotHomes]); }
}

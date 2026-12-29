import {CodeCollector} from './code-collector.ts';
import {McpRegistrationStore} from './mcp-registration.ts';
import {PathCompletion} from './path-completion.ts';
import {homedir} from 'node:os';
import {AccountProfiles,profileEnvironment} from './account-profiles.ts';
import {usageIdentities,type ProfileAction} from '../../../shared/account-profiles.ts';
import { signRequest } from '../request-proof.ts';
import type { DatabaseSync } from 'node:sqlite';
import { ReusingDatabase } from '../sqlite.ts';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { runnerModelCatalogs } from './model-catalog.ts';
import type { Capabilities, Engine, EngineAdapter, HubToRunner, LiveSession, RunnerToHub } from '../../../shared/protocol.ts';
import { config } from '../config.ts';
import { maintenanceActive, requireAdmission } from '../runtime-control.ts';
import { checkLogin, claudeLogin, personalModel, UsageLimit, LocalProblem } from '../collaboration/runner.ts';
import type { SharedModelReport, SharedModelRequest } from '../../../shared/shared-model.ts';
import type { ClaudeHandoff } from './claude-handoff.ts';
import { startClaude } from './claude.ts';
import type { StartEngine } from './engine.ts';
import { startPi } from './pi.ts';
import { AgyModeError, startAgy } from './agy.ts';
import { startCodex } from './codex.ts';
import { prepareSkillInput, materializeSkillSnapshot, pruneSkillSnapshots } from './skill-input.ts';
import type { RunnerMcp } from './managed-mcp.ts';
import { checkUsageRequest, usageKey, type UsageReport, type UsageRequest } from '../../../shared/runner-usage.ts';
import { readRunnerUsage, invalidateEngineUsage } from '../usage.ts';


const ENGINES: Record<Engine, StartEngine> = { claude: startClaude, codex: startCodex, agy: startAgy, pi: startPi };

interface Entry {
  commands?: ClaudeHandoff;
  inherited?: ClaudeHandoff;
  foregroundTasks?: LiveSession['background'];
  adapter: EngineAdapter | null;
  codeClosed?: boolean;
  live: LiveSession;
  idleTimer: NodeJS.Timeout | null;
  skillsHome?: string;
  snapshotHomes: Set<string>;
  modelChange?: Promise<void>;
  modelError?: string;
  quotaUntil?: number;
  quotaWake?: NodeJS.Timeout;
  quotaCheck?: Promise<void>;
  quotaRetry?: {kind:'continue'}|{kind:'retry';prompt:string};
  quotaInputs?: {restart?:boolean;input:boolean; deliver:()=>void}[];
  autoHandoff?: { closed?: ()=>void; awaitingContinuation?: boolean; cancelled?: boolean };
  resumeCommand?: Extract<HubToRunner,{type:'start'}>;
  resumeMcp?: RunnerMcp;
  profileClosed?:()=>void;
  engine?:Engine;
  deliveryVersion: number;
  pendingSends: Set<symbol>;
}
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const effectiveBusy = (e: Entry) => e.live.busy || e.pendingSends.size > 0;
const hasQueuedInput = (e:Entry) => e.quotaInputs?.some(item=>item.input);
const quotaPending = (e?:Entry) => !!e && (!!e.autoHandoff || !!e.quotaWake || !!e.quotaInputs?.length || (e.quotaUntil??0)>Date.now());
const quiet = (e: Entry) => !e.profileClosed && !effectiveBusy(e) && !e.modelChange && !e.live.approvals.length;
const idle = (e: Entry) => quiet(e) && !e.live.background?.length && !e.commands?.pendingStart && !e.inherited;
const canDrain = (e:Entry) => quiet(e) && !e.inherited && !!e.commands?.ready && !!e.adapter &&
  !!e.resumeCommand?.resume && !e.resumeCommand.fork && !e.quotaInputs?.some(i=>i.restart) &&
  (!!e.quotaRetry || hasQueuedInput(e));

/** Runs engine sessions on this machine. Talks to the hub only through protocol messages. */
export class Runner {
  private codeCollector?:CodeCollector;
  private codePath:string;
  private get code(){return this.codeCollector??=new CodeCollector(this.codePath);}
  private paths = new PathCompletion();
  readonly id: string;
  private emit: (m: RunnerToHub) => void;
  // One entry per session; a replaced or closed adapter's later messages are dropped by identity.
  private sessions = new Map<string, Entry>();
  private resolvingApprovals=new Set<string>();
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
  private usage = new Map<string, { requestId: string; report?: UsageReport }>();

  constructor(id: string, emit: (m: RunnerToHub) => void, opts: { idleMs?: number; start?: StartEngine; mcp?: RunnerMcp; receiptPath?: string; pi?:boolean; profiles?:AccountProfiles } = {}) {
    this.id = id;
    this.piEnabled=opts.pi!==false;
    this.profilesStore=opts.profiles;
    this.profilesEnabled=!opts.start||!!opts.profiles;
    this.receiptPath = opts.receiptPath ?? join(dirname(config.dbPath),'request-receipts.db');
    this.codePath=this.receiptPath===':memory:'||opts.start&&!opts.receiptPath?':memory:':this.receiptPath+'.code';
    this.emit = emit;
    this.idleMs = opts.idleMs ?? config.runner.idleMs;
    this.start = opts.start ?? null;
    this.mcp = opts.mcp;
  }

  private async profileCommand(requestId:string,request:ProfileAction,retainedSessionIds?:string[],existingSession=false){
    try{
      const before=usageIdentities(this.profiles.view());
      let loginCommand:string|undefined;
      let createdProfileId:string|undefined;
      const session='session' in request?request.session:undefined;
      switch(request.action){
        case 'priority':this.profiles.setPriority(request.id,request.priority);break;
        case 'autoSwitch':
          this.profiles.setAutoSwitch(request.enabled);
          if (!request.enabled) for (const [sessionId,entry] of this.sessions) {
            entry.quotaUntil=undefined;
            clearTimeout(entry.quotaWake);
            entry.quotaWake=undefined;
            if (entry.inherited) entry.inherited.cancelled=true;
            entry.commands?.endCheck();
            entry.commands?.cancelUnread?.();
            entry.quotaRetry=undefined;
            if (entry.autoHandoff) entry.autoHandoff.cancelled=true;
            else if (!this.switchingProfiles.has(sessionId)) this.releaseQuotaInputs(sessionId,entry);
          }
          break;
        case 'create':
          createdProfileId=this.profiles.create(request.name).id;
          loginCommand=this.profiles.loginCommand(createdProfileId);
          break;
        case 'list':if(request.identify&&!session)await this.profiles.identify();break;
        case 'check':await this.profiles.check(request.id,true);break;
        case 'login':loginCommand=this.profiles.loginCommand(request.id);break;
        case 'remove':
          if(this.switchingProfiles.size || [...this.sessions.values()].some(entry=>entry.autoHandoff || entry.inherited))throw new Error('계정 변경 중입니다. 완료 후 다시 제거하세요');
          this.profiles.remove(request.id,retainedSessionIds===undefined?undefined:new Set([...retainedSessionIds,...this.sessions.keys()]));break;
        case 'default':throw new Error('기본 계정은 계정 순위의 1순위입니다. 계정 순위를 변경하세요.');
        case 'select':{
          if(this.switchingProfiles.has(request.session)||quotaPending(this.sessions.get(request.session)))throw new Error('이미 계정을 변경하고 있습니다');
          const switching={rejectedInput:false};
          this.switchingProfiles.set(request.session,switching);
          const release=()=>{
            if(this.switchingProfiles.get(request.session)===switching)this.switchingProfiles.delete(request.session);
            const current=this.sessions.get(request.session);
            if (current && quotaPending(current)) this.schedule(request.session,current);
            if(!switching.rejectedInput)return;
            switching.rejectedInput=false;
            this.emit({type:'busy',sessionId:request.session,busy:!!current&&(effectiveBusy(current)||!!current.modelChange||!!current.autoHandoff)});
          };
          let awaitingClose=false;
          try{
            const id=request.id||null;
            if(id){await this.profiles.check(id);if(this.profiles.view().profiles.find(p=>p.id===id)?.status!=='ready')throw new Error('이 계정의 Claude 로그인을 먼저 완료하세요');}
            const entry=this.sessions.get(request.session);
            // A quota rejection can arrive while a manual selection is checking the CLI login.
            if(quotaPending(entry))throw new Error('사용 한도 전환과 대기 입력을 처리 중입니다. 완료 후 다시 선택하세요');
            if(entry && (entry.engine!=='claude'||!idle(entry)))throw new Error('현재 실행·승인·백그라운드 작업이 끝난 뒤 계정을 변경하세요');
            if(entry?.adapter){
              awaitingClose=true;
              if(entry.idleTimer)clearTimeout(entry.idleTimer);entry.idleTimer=null;
              try{await new Promise<void>((resolve,reject)=>{
                let expired=false;
                const timer=setTimeout(()=>{expired=true;reject(new Error('세션 종료를 아직 확인하지 못했습니다. 종료 후 다시 선택하세요'));},15000);
                entry.profileClosed=()=>{
                  clearTimeout(timer);
                  try{if(!expired)this.profiles.bind(request.session,id,'manual');this.switchingProfiles.delete(request.session);if(expired)queueMicrotask(release);resolve();}
                  catch(error){reject(error);}
                };
                try{entry.adapter?.close();}catch(e){awaitingClose=false;entry.profileClosed=undefined;clearTimeout(timer);reject(e);}
              });}finally{if(!this.sessions.has(request.session))this.switchingProfiles.delete(request.session);}
            }
            awaitingClose=false;
            if(!entry?.adapter)this.profiles.bind(request.session,id,'manual');
            this.emit({type:'event',sessionId:request.session,event:{kind:'status',state:'account_changed',detail:{message:'사용자가 계정을 변경했습니다',profileId:id,profileName:this.profiles.view().profiles.find(p=>p.id===id)?.name??'기존 CLI 로그인'}}});
          }finally{if(!awaitingClose||!this.sessions.has(request.session))release();}
          break;
        }
      }
      if (request.action==='check' || (request.action==='list' && request.identify)) {
        for (const [id,entry] of this.sessions) {
          if (entry.quotaWake && this.profiles.nextProfile(this.profiles.selected(id))) {
            clearTimeout(entry.quotaWake);
            entry.quotaWake=undefined;
            this.schedule(id,entry);
          }
        }
      }
      const view=this.profiles.view(session,existingSession);
      for(const [id,identity] of usageIdentities(view)){
        if(before.get(id)===identity)continue;
        invalidateEngineUsage('claude',id?this.profiles.directory(id):undefined);
        this.usage.delete(usageKey('claude',id||undefined));
      }
      this.emit({type:'account_profiles',sessionId:requestId,report:{requestId,view,...(createdProfileId&&{createdProfileId}),...(loginCommand&&{loginCommand})}});
    }catch(error){this.emit({type:'account_profiles',sessionId:requestId,report:{requestId,error:errorText(error)}});}
  }

  private sharedModels=new Map<string,AbortController>();
  get sharedModelsBusy(){return this.sharedModels.size>0;}
  /** The connection that asked has ended, so nobody can receive these results. */
  cancelSharedModels(){for(const run of this.sharedModels.values())run.abort();}
  /** One model call for a shared request: no session, no local tools and no record of it. */
  private async sharedModel(id:string,request:SharedModelRequest):Promise<SharedModelReport|undefined>{
    if(request.action==='cancel'){this.sharedModels.get(id)?.abort();return;}
    if(maintenanceActive())return {notStarted:true};
    const {engine}=request,managed=engine==='claude'&&this.profilesEnabled;
    try{
      // The same choice as a new thread. Codex and Pi have no desk accounts.
      const login=(account:string|null)=>engine==='claude'?claudeLogin(account?profileEnvironment(this.profiles.directory(account)):process.env):undefined;
      if(request.action==='plan'){
        const account=managed?this.profiles.forStart('shared-request'):null;
        return {account,login:login(account)};
      }
      const {account,folder,native,input,model,effort}=request;
      if(account&&!(managed&&this.profiles.has(account)))throw new LocalProblem('요청을 처리하던 계정이 데스크에서 삭제되어 중단했습니다. 이미 반영된 변경을 확인한 뒤 다시 보내세요.');
      checkLogin(request.login,login(account));
      const controller=new AbortController();
      this.sharedModels.set(id,controller);
      try{
        const run=personalModel(folder,()=>runnerModelCatalogs.snapshot(),account?{id:account,directory:this.profiles.directory(account)}:undefined);
        return await run(engine,native,input,controller.signal,{model,effort});
      }catch(error){
        // The next request starts with another account. This one never changes it.
        if(managed&&error instanceof UsageLimit)
          void this.profiles.recordUsageLimit(account,error.until,error.estimated).catch(()=>{/* The limit is found again by the next call. */});
        throw error;
      }finally{this.sharedModels.delete(id);}
    }catch(error){
      if(request.action==='plan'||error instanceof LocalProblem)return {problem:errorText(error)};
      return {};
    }
  }

  /** `close`: understands the close command (older runners ignore it). */
  /** `agyMcp` reflects runner MCP wiring (`!!this.mcp`), not a startup `agy acp` probe; older `agy` binaries omit `bound` and fail the turn without 403 loops. */
  get capabilities(): Capabilities { return { codeOpeningContext:1, engines: Object.keys(ENGINES).filter(e=>this.piEnabled||e!=='pi'), close: true, agyMcp: !!this.mcp, agySteering:true, agyFork:true, skillSnapshot: true, instructions: true, connectorMcp: true, modelCatalogs: Object.fromEntries(Object.entries(runnerModelCatalogs.snapshot()).filter(([e])=>this.piEnabled||e!=='pi')), usage: true, pathCompletion:true, accountProfiles:true, accountAutoSwitch:true, accountPriority:true }; }

  usageReports() {
    return [...this.usage.values()].flatMap(({ report }) => report ? [report] : []).slice(0, 3);
  }

  exchangeUsage(sent: UsageReport[], requests: UsageRequest[] | undefined) {
    for (const report of sent) {
      const entry = this.usage.get(usageKey(report.value.engine, report.profileId));
      if (entry?.report === report) entry.report = undefined;
    }
    if (Array.isArray(requests)) for (const request of requests.slice(0, 24)) this.refreshUsage(request);
  }

  private refreshUsage(request: UsageRequest, deliver?: (report: UsageReport) => void) {
    if (!checkUsageRequest(request)) return;
    const key = usageKey(request.engine, request.profileId);
    if (this.usage.get(key)?.requestId === request.requestId) return;
    const entry: { requestId: string; report?: UsageReport } = { requestId: request.requestId };
    this.usage.delete(key); this.usage.set(key, entry);
    if (this.usage.size > 64) this.usage.delete(this.usage.keys().next().value!);
    void Promise.resolve().then(() => readRunnerUsage(request.engine, request.refresh,
      request.profileId ? this.profiles.directory(request.profileId) : undefined)).catch(() => ({
        engine: request.engine, fetchedAt: new Date().toISOString(), plan: null, windows: [],
        auth: 'signed-out' as const, error: '계정 사용량을 조회할 수 없습니다. 등록 상태를 확인하세요.',
      })).then(value => {
      if (this.usage.get(key) !== entry) return;
      const report = { requestId: request.requestId, value, ...(request.profileId && {profileId: request.profileId}) };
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
    return [...this.sessions.values()].map(entry => ({ ...entry.live, busy:effectiveBusy(entry) || !!entry.modelChange || !!entry.autoHandoff, approvals:[...entry.live.approvals] }));
  }

  /** Stops this process's engines without treating their queued input as user-cancelled. */
  shutdown() {
    this.cancelSharedModels();
    this.catalogListener = undefined;
    for (const [sessionId, entry] of this.sessions) {
      this.drop(sessionId, entry);
      let error: string | undefined;
      try { entry.adapter?.close(); } catch (e) { error = errorText(e); }
      this.emit({ type: 'closed', sessionId, busy: entry.live.busy, reason: 'shutdown', ...(error && { error }) });
    }
    this.receipts?.close();
    this.codeCollector?.close();
    this.receipts = undefined;
    this.mcpRegistrations=undefined;
  }

  /**
   * Arms the idle timer when the session has nothing in progress, disarms it otherwise. Work left
   * running in the background (a subagent) counts: closing would end it.
   */
  private schedule(sessionId: string, entry: Entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (entry.inherited?.canReport && quiet(entry)) {
      const inherited=entry.inherited;
      const relay=inherited.relay();
      const deliver=inherited.deliver;
      if (inherited.complete) {
        inherited.update=inherited.deliver=inherited.flush=undefined;
        entry.inherited=undefined;
      }
      if (relay && entry.adapter && !entry.quotaUntil && !hasQueuedInput(entry)) {
        try {
          if (deliver) deliver(relay);
          else entry.adapter.send(relay);
          if (inherited.hasMissing) this.warnHandoff(sessionId);
        } catch { this.warnHandoff(sessionId); }
      } else {
        this.warnHandoff(sessionId);
      }
    }
    if (entry.quotaWake) return;
    if (entry.quotaUntil && entry.quotaUntil<=Date.now() && quiet(entry) && entry.adapter && !entry.autoHandoff && !this.switchingProfiles.has(sessionId)) {
      if (entry.quotaInputs?.length && !hasQueuedInput(entry)) {
        this.releaseQuotaInputs(sessionId,entry);
        if (!quiet(entry)) return;
      }
      const retry=entry.quotaRetry;
      entry.quotaUntil=undefined;
      entry.quotaRetry=undefined;
      entry.commands?.endCheck();
      if (retry && !entry.modelError && this.profiles.autoSwitch && !entry.quotaInputs?.length && entry.commands?.retryRecovered) {
        try {
          entry.commands.retryRecovered(retry.kind==='retry' ? retry.prompt : '이어서 진행해주세요.');
        } catch (error) {
          this.emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{message:'한도 회복 후 재개 실패: '+errorText(error)}}});
        }
        return;
      }
      if (hasQueuedInput(entry) && !entry.quotaInputs?.some(i=>i.restart)) {
        this.releaseQuotaInputs(sessionId,entry);
        return;
      }
    }
    if (this.switchingProfiles.has(sessionId) && quotaPending(entry)) return;
    if (!idle(entry) && !(entry.quotaUntil && canDrain(entry))) {
      if (entry.quotaUntil && quiet(entry) && entry.adapter && (entry.quotaRetry || hasQueuedInput(entry))) {
        entry.idleTimer=setTimeout(()=>{
          if (this.sessions.get(sessionId)===entry) this.schedule(sessionId,entry);
        },Math.min(2147483647,Math.max(1,entry.quotaUntil-Date.now())));
        entry.idleTimer.unref?.();
      }
      return;
    }
    this.switchAfterQuota(sessionId,entry);
    if (entry.autoHandoff) return;
    this.releaseQuotaInputs(sessionId,entry);
    if (this.sessions.get(sessionId)!==entry || !idle(entry)) return;
    entry.idleTimer = setTimeout(() => this.closeIdle(sessionId, entry), this.idleMs);
    entry.idleTimer.unref?.();
  }

  private warnHandoff(sessionId:string) {
    this.emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{
      message:'이전 계정의 작업 결과를 자동으로 이어서 처리하지 못했습니다. 실행 기록을 확인하세요.',
    }}});
  }

  private switchAfterQuota(sessionId: string, entry: Entry, retryReturnWhenIdle?:()=>void) {
    const returning = !!retryReturnWhenIdle;
    const until = entry.quotaUntil ?? 0;
    if (entry.autoHandoff || this.switchingProfiles.has(sessionId)) return;
    entry.quotaUntil = undefined;
    if ((!returning && until <= Date.now()) || !this.profiles.autoSwitch) { entry.commands?.endCheck(); entry.quotaRetry=undefined; return; }
    const switching: NonNullable<Entry['autoHandoff']> = {};
    entry.autoHandoff = switching;
    this.emit({type:'busy',sessionId,busy:true});
    const active = () => this.sessions.get(sessionId) === entry && !switching.cancelled && this.profiles.autoSwitch && (returning || until > Date.now());
    const change = async () => {
      const current = this.profiles.selected(sessionId);
      if (!returning) await entry.quotaCheck;
      const attempted = new Set<string>();
      const nextCandidate = () => returning ? this.profiles.preferred(sessionId,attempted) : this.profiles.nextProfile(current,attempted);
      while (active()) {
        const id = nextCandidate();
        if (returning && !id) return;
        if (!id && (hasQueuedInput(entry) || entry.quotaRetry) && active()) {
          const recoveries=this.profiles.view().profiles.filter(p=>p.id!==current && p.status==='ready' && p.recovery);
          entry.quotaUntil=Math.max(until,entry.quotaUntil??0);
          const wake=Math.min(entry.quotaUntil,...recoveries.map(p=>p.recovery!.until));
          entry.quotaWake=setTimeout(()=>{
            entry.quotaWake=undefined;
            if (this.sessions.get(sessionId)===entry) this.schedule(sessionId,entry);
          },Math.min(2147483647,Math.max(1,wake-Date.now())));
          entry.quotaWake.unref?.();
          this.emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{
            message:'지금 전환할 수 있는 계정이 없습니다. 한도 회복 또는 로그인 확인 후 다시 확인합니다.',
          }}});
          return;
        }
        if (!id) throw new Error('전환할 로그인 계정이 없습니다.');
        try { await this.profiles.check(id); } catch { attempted.add(id); continue; }
        if (!active()) return;
        if (nextCandidate() !== id) continue;
        // A background task or approval can appear while the CLI checks the candidate.
        const drain = !returning && canDrain(entry) ? entry.commands : undefined;
        if (!idle(entry) && !drain) {
          if (returning) retryReturnWhenIdle?.();
          else entry.quotaUntil = Math.max(until,entry.quotaUntil??0);
          return;
        }
        if (entry.adapter && !drain) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => this.emit({type:'event',sessionId,event:{kind:'status',state:'warning',
              detail:{message:'계정 자동 전환을 위해 이전 Claude 프로세스의 종료를 기다리고 있습니다.'}}}),15000);
            timer.unref();
            switching.closed = () => { clearTimeout(timer); resolve(); };
            try { entry.adapter!.close(); } catch (error) { clearTimeout(timer); reject(error); }
          });
        }
        if (!active()) return;
        if (nextCandidate() !== id) continue;
        this.profiles.bind(sessionId,id,'auto');
        if (drain) {
          const old=entry.adapter!;
          drain.stop=()=>old.close();
          drain.draining=true;
          entry.adapter=null;
        }
        entry.quotaUntil = undefined;
        const profile = this.profiles.view().profiles.find(p => p.id === id)!;
        const retry=!returning && !hasQueuedInput(entry) && entry.resumeCommand?.resume && !entry.resumeCommand.fork ? entry.quotaRetry : undefined;
        const suffix=retry?.kind==='continue'?' · 기존 대화에서 이어서 진행합니다':retry?' · 거절된 입력을 한 번 재시도합니다':'';
        this.emit({type:'event',sessionId,event:{kind:'status',state:'account_changed',
          detail:{message:returning?'우선순위가 높은 계정으로 복귀했습니다':'사용 한도에 도달해 계정을 자동 전환했습니다'+suffix+(drain?' · 이전 백그라운드 작업은 유지하고 확인된 결과를 전달합니다':''),profileId:id,profileName:profile.name}}});
        if (drain && hasQueuedInput(entry)) {
          entry.autoHandoff=undefined;
          this.releaseQuotaInputs(sessionId,entry);
          return;
        }
        if(retry && active() && entry.quotaRetry===retry && !hasQueuedInput(entry)){
          entry.autoHandoff=undefined;
          this.releaseQuotaInputs(sessionId,entry);
          this.dispatch({...entry.resumeCommand!,prompt:retry.kind==='continue'?(drain?'':entry.commands?.handoffNote()??'')+'이어서 진행해주세요.':retry.prompt},entry.resumeMcp,true,true);
        }
        return;
      }
    };
    void change().catch(error => {
      if (this.sessions.get(sessionId) === entry)
        this.emit({type:'event',sessionId,event:{kind:'status',state:'warning',detail:{message:'계정 자동 전환 실패: '+errorText(error)}}});
    }).finally(() => {
      // A login probe may span the current account's reset time.
      if (!returning && !switching.cancelled && this.profiles.autoSwitch && entry.adapter &&
          !entry.quotaUntil && until<=Date.now() && (entry.quotaRetry || hasQueuedInput(entry))) {
        entry.quotaUntil=until;
      }
      if (!entry.quotaUntil) entry.commands?.endCheck();
      entry.autoHandoff = undefined;
      if(!entry.quotaUntil)entry.quotaRetry=undefined;
      if (this.sessions.get(sessionId) !== entry) return;
      if (switching.cancelled && !entry.quotaUntil && !entry.quotaInputs?.some(i=>i.restart)) {
        this.releaseQuotaInputs(sessionId,entry);
        if (this.sessions.get(sessionId)!==entry) return;
      }
      this.schedule(sessionId,entry);
      if (this.sessions.get(sessionId) === entry && !entry.autoHandoff)
        this.emit({type:'busy',sessionId,busy:effectiveBusy(entry),awaitingContinuation:switching.awaitingContinuation});
    });
  }

  private releaseQuotaInputs(sessionId:string,entry:Entry) {
    const pending=entry.quotaInputs;
    entry.quotaInputs=undefined;
    for (const {deliver} of pending??[]) {
      try { deliver(); } catch (error) {
        this.emit({type:'event',sessionId,event:{kind:'status',state:'error',detail:{message:'대기 입력 전달 실패: '+errorText(error)}}});
      }
    }
  }

  private reportBusy(sessionId: string, entry: Entry) {
    if (this.sessions.get(sessionId) !== entry) return;
    this.schedule(sessionId,entry);
    this.emit({type:'busy',sessionId,busy:effectiveBusy(entry)||!!entry.autoHandoff});
  }

  private closeIdle(sessionId: string, entry: Entry) {
    if (this.sessions.get(sessionId) !== entry || !idle(entry)) return;
    this.drop(sessionId, entry);
    entry.adapter?.close();
    this.emit({ type: 'closed', sessionId, busy: false, reason: 'idle' });
  }

  private finishCode(sessionId:string,entry:Entry){
    if(entry.codeClosed)return;
    entry.codeClosed=true;
    for(const receipt of this.codeCollector?.finishSession(sessionId)??[])this.emit({type:'code_activity',sessionId,receipt});
  }
  private drop(sessionId: string, entry: Entry) {
    clearTimeout(entry.quotaWake);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (this.sessions.get(sessionId) === entry) {this.sessions.delete(sessionId);this.finishCode(sessionId,entry);}
    if (entry.inherited) { entry.inherited.update=undefined; entry.inherited.close(); }
    entry.autoHandoff?.closed?.();
  }

  /** Applies an adapter's message to the session state; false when the message is stale and dropped. */
  private track(entry: Entry, m: RunnerToHub): boolean {
    if (m.type === 'hello') return true;
    if (entry.codeClosed || this.sessions.get(m.sessionId) !== entry) return false;
    const s = entry.live;
    switch (m.type) {
      case 'engine_session':
        if (entry.resumeCommand) {
          entry.resumeCommand.resume = m.engineSessionId;
          entry.resumeCommand.fork = false;
        }
        break;
      case 'busy':
        s.busy = m.busy;
        this.schedule(m.sessionId,entry);
        if (entry.autoHandoff && m.awaitingContinuation) entry.autoHandoff.awaitingContinuation = true;
        m.busy = effectiveBusy(entry) || !!entry.autoHandoff;
        break;
      case 'background':
        entry.foregroundTasks=m.tasks;
        if (entry.inherited) m.tasks=[...entry.inherited.tasks,...m.tasks];
        s.background = m.tasks; this.schedule(m.sessionId, entry); break;
      case 'approval_request':
        s.approvals.push({ approvalId: m.approvalId, toolName: m.toolName, input: m.input, ...(m.permission?{permission:m.permission}:{}) });
        this.schedule(m.sessionId, entry);
        break;
      case 'approval_cancelled':
        s.approvals = s.approvals.filter((a) => a.approvalId !== m.approvalId);
        this.schedule(m.sessionId, entry);
        break;
      case 'closed':
        this.finishCode(m.sessionId,entry);
        if (entry.inherited && !entry.inherited.complete) {
          entry.adapter=null;
          entry.live.busy=false;
          entry.inherited.cancelled=true;
          entry.foregroundTasks=[];
          for (const a of s.approvals) this.emit({type:'approval_cancelled',sessionId:m.sessionId,approvalId:a.approvalId});
          s.approvals=[];
          this.emit({type:'event',sessionId:m.sessionId,event:{kind:'status',state:'warning',detail:{
            message:'새 Claude 연결이 종료됐습니다. 이전 계정의 작업이 끝날 때까지 새 입력을 대기합니다.'+(m.error?' '+m.error:''),
          }}});
          this.emit({type:'busy',sessionId:m.sessionId,busy:false});
          return false;
        }
        if (!entry.profileClosed && quotaPending(entry)) {
          // Keep the logical session addressable: the hub may already have dispatched a follow-up.
          entry.adapter = null;
          s.busy = false;
          for (const approval of s.approvals) this.emit({type:'approval_cancelled',sessionId:m.sessionId,approvalId:approval.approvalId});
          s.approvals = [];
          if (s.background?.length) { s.background=[]; this.emit({type:'background',sessionId:m.sessionId,tasks:[]}); }
          if (entry.autoHandoff) entry.autoHandoff.closed?.();
          else this.schedule(m.sessionId,entry);
          if (m.error) this.emit({type:'event',sessionId:m.sessionId,event:{kind:'status',state:'error',detail:{message:m.error}}});
          return false;
        }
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

  private mcpRegistrations?:McpRegistrationStore;
  private receipts?: DatabaseSync;
  private receiptPath: string;
  private receiptStore() {
      if (!this.receipts) {
        mkdirSync(dirname(this.receiptPath),{recursive:true});
        this.receipts = new ReusingDatabase(this.receiptPath);
        this.receipts.exec('CREATE TABLE IF NOT EXISTS receipt(session TEXT,id TEXT,started INTEGER DEFAULT 0,PRIMARY KEY(session,id))');
      }
      return this.receipts;
  }
  private receipt(sessionId:string,id:string,phase:'received'|'started'|'missing') {
    this.emit({type:'event',sessionId,event:{kind:'status',state:'request_receipt',detail:{id,phase}}});
  }

  handle(cmd: HubToRunner, mcp = this.mcp) {
    this.dispatch(cmd, mcp, false);
  }
  private dispatch(cmd:HubToRunner,mcp:RunnerMcp|undefined,checkedPriority:boolean,quotaRetry=false) {
    if (cmd.type === 'start' || cmd.type === 'send') requireAdmission();
    if (cmd.type === 'start' || cmd.type === 'send' || cmd.type === 'set_mode' || cmd.type === 'set_model') {
      const entry = this.sessions.get(cmd.sessionId);
      const knownInput=()=>{
        if ((cmd.type==='start' || cmd.type==='send') && cmd.requestInputId) {
          const row=this.receiptStore().prepare('SELECT started FROM receipt WHERE session=? AND id=?').get(cmd.sessionId,cmd.requestInputId);
          if (row) {
            this.receipt(cmd.sessionId,cmd.requestInputId,row.started?'started':'received');
            return true;
          }
        }
        return false;
      };
      // If the fork failed, keep the old process and its transcript exclusively owned until
      // its last result arrives. A replacement start must not close it via drop().
      if (entry && !entry.profileClosed && (quotaPending(entry) ||
          (entry.inherited && !entry.inherited.complete && (!entry.adapter || cmd.type==='start')))) {
        if (knownInput()) return;
        (entry.quotaInputs??=[]).push({restart:cmd.type==='start',input:cmd.type==='start'||cmd.type==='send',deliver:()=>this.handle(cmd,mcp)});
        this.schedule(cmd.sessionId,entry);
        return;
      }
      const canReturn=cmd.type==='send' ? entry?.engine==='claude' : cmd.type==='start' && cmd.engine==='claude' && !cmd.fork;
      if(!checkedPriority && canReturn && this.profilesEnabled && (!entry||idle(entry)) &&
          !this.switchingProfiles.has(cmd.sessionId) && this.profiles.preferred(cmd.sessionId)){
        if (knownInput()) return;
        const owner:Entry=entry??{adapter:null,engine:'claude',live:{sessionId:cmd.sessionId,busy:false,approvals:[]},
          idleTimer:null,snapshotHomes:new Set(),deliveryVersion:0,pendingSends:new Set()};
        if(!entry && cmd.type==='start'){
          // Interrupt can discard this input before an adapter exists. Retain its conversation
          // settings so the next send can still resume, without replaying the cancelled content.
          owner.resumeCommand={...cmd,prompt:'',requestInputId:undefined,skills:undefined,skillFiles:undefined,skillSnapshot:undefined};
          owner.resumeMcp=mcp;
          this.sessions.set(cmd.sessionId,owner);
        }
        let retryWhenIdle=false;
        owner.quotaInputs=[{input:true,deliver:()=>this.dispatch(cmd,mcp,!retryWhenIdle)}];
        this.switchAfterQuota(cmd.sessionId,owner,()=>{retryWhenIdle=true;});
        return;
      }
      if (cmd.type === 'send' && entry?.resumeCommand && !entry.adapter) {
        // Resume with exactly this new input, using the SDK conversation id reported by the old process.
        this.dispatch({...entry.resumeCommand,prompt:cmd.text,skills:cmd.skills,skillSnapshot:cmd.skillSnapshot,
          requestInputId:cmd.requestInputId},entry.resumeMcp,true);
        return;
      }
    }
    if ((cmd.type === 'start' || cmd.type === 'send' || cmd.type === 'request_probe') && cmd.requestInputId) {
      const receipts = this.receiptStore();
      const id = cmd.requestInputId;
      if (cmd.type === 'request_probe') {
        const row = receipts.prepare('SELECT started FROM receipt WHERE session=? AND id=?').get(cmd.sessionId,id);
        this.receipt(cmd.sessionId,id,row ? (row.started ? 'started':'received') : 'missing');
        return;
      }
      const inserted = receipts.prepare('INSERT OR IGNORE INTO receipt(session,id) VALUES (?,?)').run(cmd.sessionId,id);
      const old = receipts.prepare('SELECT started FROM receipt WHERE session=? AND id=?').get(cmd.sessionId,id);
      this.receipt(cmd.sessionId,id,old?.started ? 'started':'received');
      if (!inserted.changes) return;
    }
    switch (cmd.type) {
      case 'code_activity_epoch_check': {const response=this.code.confirmEpoch(cmd);if(response)this.emit(response);break;}
      case 'code_activity_sync': this.code.replay(this.emit);break;
      case 'code_activity_ack': for(const receipt of this.code.acknowledge(cmd.sessionId,cmd.epoch,cmd.seq))this.emit({type:'code_activity',sessionId:cmd.sessionId,receipt});break;
      case 'shared_model':
        void this.sharedModel(cmd.sessionId,cmd.request).then(report=>{if(report)this.emit({type:'shared_model',sessionId:cmd.sessionId,report});});
        break;
      case 'path_completion': {
        if(Date.now()>cmd.expiresAt){this.emit({type:'path_completion',sessionId:cmd.sessionId,report:{requestId:cmd.sessionId,error:'경로 요청이 만료되었습니다'}});break;}
        void this.paths.read(cmd.request).then(result=>this.emit({type:'path_completion',sessionId:cmd.sessionId,report:{requestId:cmd.sessionId,...result}}),()=>this.emit({type:'path_completion',sessionId:cmd.sessionId,report:{requestId:cmd.sessionId,error:'폴더를 읽을 수 없습니다. 경로와 접근 권한을 확인하세요.'}}));
        break;
      }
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
        if(this.switchingProfiles.has(cmd.sessionId)){this.switchingProfiles.get(cmd.sessionId)!.rejectedInput=true;this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'error',detail:{message:'계정 변경 중입니다. 완료 후 다시 보내주세요.'}}});break;}
        const old = this.sessions.get(cmd.sessionId);
        const inherited=old?.commands?.draining ? old.commands : undefined;
        if (old) { this.drop(cmd.sessionId, old); old.adapter?.close(); }
        const entry: Entry = { adapter: null, engine:cmd.engine, live: { sessionId: cmd.sessionId, busy: false, approvals: [] }, idleTimer: null, skillsHome: cmd.skillsHome, snapshotHomes: new Set(), deliveryVersion:0, pendingSends:new Set() };
        const emitBound = () => {
          if (this.sessions.get(cmd.sessionId) !== entry) return;
          if (mcp && cmd.requestCredential) this.emit({type:'event',sessionId:cmd.sessionId,event:{
            kind:'status',state:'request_receipt',detail:{phase:'bound',proof:signRequest(cmd.requestCredential,['bound',cmd.sessionId])},
          }});
        };
        if (inherited) {
          entry.resumeCommand=old!.resumeCommand;
          entry.resumeMcp=old!.resumeMcp;
          entry.inherited=inherited;
          entry.live.background=inherited.tasks;
          entry.snapshotHomes=new Set(old!.snapshotHomes);
          inherited.flush=()=>{
            if (this.sessions.get(cmd.sessionId)===entry) this.schedule(cmd.sessionId,entry);
          };
          inherited.progress=info=>{
            if (this.sessions.get(cmd.sessionId)===entry) this.emit({type:'subagent',sessionId:cmd.sessionId,subagent:info});
          };
          inherited.update=result=>{
            if (this.sessions.get(cmd.sessionId)!==entry) return;
            if (result) this.emit({type:'subagent',sessionId:cmd.sessionId,subagent:result});
            const tasks=entry.live.background=[...inherited.tasks,...(entry.foregroundTasks??[])];
            this.emit({type:'background',sessionId:cmd.sessionId,tasks});
            if (inherited.complete && !entry.adapter && !hasQueuedInput(entry)) {
              this.drop(cmd.sessionId,entry);
              this.emit({type:'closed',sessionId:cmd.sessionId,busy:false,error:'계정 전환 후 Claude 연결이 종료됐습니다. 이전 명령의 결과를 확인하세요.'});
            } else this.schedule(cmd.sessionId,entry);
          };
        }
        this.sessions.set(cmd.sessionId, entry);
        if (cmd.engine !== 'agy') emitBound();
        // An engine this runner doesn't know (a newer hub talking to an older daemon) must not run as another engine.
        const start = this.start ?? (Object.hasOwn(ENGINES, cmd.engine) ? ENGINES[cmd.engine] : null);
        try {
          if(cmd.engine==='pi'&&!this.piEnabled)throw new Error('Pi · LM Studio는 로컬 러너에서만 지원합니다');
          if (!start) throw new Error(`이 러너는 ${cmd.engine} 엔진을 모릅니다. 러너를 다시 시작하세요`);
          const skillSnapshotHome = cmd.skillSnapshot
            ? materializeSkillSnapshot(cmd.skillsHome ?? config.skillsHome, cmd.skillSnapshot, this.protectedHomes()) : undefined;
          if (skillSnapshotHome) entry.snapshotHomes.add(skillSnapshotHome);
          const managedProfile=cmd.engine==='claude'&&this.profilesEnabled;
          const profileId=managedProfile?this.profiles.forStart(cmd.sessionId,!!cmd.resume&&!cmd.fork):null;
          if(managedProfile) {
            this.profiles.bind(cmd.sessionId,profileId);
            // Follow-ups supply their own content and skill snapshot.
            entry.resumeCommand={...cmd,prompt:'',requestInputId:undefined,skills:undefined,skillFiles:undefined,skillSnapshot:undefined};
            entry.resumeMcp=mcp;
          }
          const input = prepareSkillInput(cmd.prompt, cmd.skills, skillSnapshotHome, cmd.skillSnapshot);
          entry.adapter = start({
            ...(profileId && {claudeConfigDir:this.profiles.directory(profileId)}),
            sessionId: cmd.sessionId, cwd: cmd.cwd, prompt: input.text, requestInputId: cmd.requestInputId,
            quotaRetry, inheritedCommands:inherited,
            registerCommands:commands=>{
              entry.commands=commands;
              commands.onPendingChange=()=>queueMicrotask(()=>{
                if (this.sessions.get(cmd.sessionId)===entry && !entry.autoHandoff) this.schedule(cmd.sessionId,entry);
              });
            },
            onQuotaRetry: action=>{
              if(this.sessions.get(cmd.sessionId)===entry && entry.quotaUntil && !hasQueuedInput(entry) && this.profiles.autoSwitch)
                entry.quotaRetry=action;
            },
            onUsageLimit: (until,estimated,lateRetry)=>{
              if(this.sessions.get(cmd.sessionId)!==entry || entry.profileClosed || !managedProfile || until<=Date.now())return;
              entry.quotaCheck=this.profiles.recordUsageLimit(profileId,until,estimated).catch(error=>{
                if(this.sessions.get(cmd.sessionId)!==entry)return;
                if(entry.autoHandoff)entry.autoHandoff.cancelled=true;
                entry.quotaUntil=undefined;
                entry.commands?.endCheck();
                this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'warning',detail:{message:'계정 사용 한도 저장 실패: '+errorText(error)}}});
              });
              if(!this.profiles.autoSwitch)return;
              // A task may leave the list between the quota signal and the turn result.
              entry.commands?.beginCheck();
              if(lateRetry && !hasQueuedInput(entry))entry.quotaRetry=lateRetry;
              entry.quotaUntil=Math.max(entry.quotaUntil??0,until);
              this.schedule(cmd.sessionId,entry);
            },
            onRequestStarted: id => {
              if (this.sessions.get(cmd.sessionId) !== entry) return;
              const changed = this.receipts?.prepare('UPDATE receipt SET started=1 WHERE session=? AND id=? AND started=0').run(cmd.sessionId,id).changes;
              if (changed) this.receipt(cmd.sessionId,id,'started');
            }, onMcpBound: cmd.engine === 'agy' ? emitBound : undefined, resume: cmd.resume, fork: inherited ? true : cmd.fork, permissionMode: cmd.permissionMode,
            mcpObserver:(this.mcpRegistrations??=new McpRegistrationStore(this.receiptStore())).session(),
            connectorMcp: cmd.connectorMcp, instructions: cmd.instructions, assistantStreaming: cmd.assistantStreaming, model: cmd.model, effort: cmd.effort, skills: input.skills, skillsHome: cmd.skillsHome, skillSnapshotHome, subagents: cmd.subagents, subagentLinks: cmd.subagentLinks, mcp: mcp && cmd.requestCredential ? {...mcp,sessionCredential:cmd.requestCredential} : mcp,
            emit: (m) => {
              if(!this.track(entry,m))return;
              if(m.type==='event'||m.type==='subagent_event'){
                const receipt=this.code.observe(cmd.sessionId,m.event as import('../../../shared/protocol.ts').RunnerEvent,cmd.cwd,m.type==='subagent_event'?m.subagentId+':':'',m.type==='subagent_event'&&m.event.historical===true);
                if(receipt)this.emit({type:'code_activity',sessionId:cmd.sessionId,receipt});
              }
              this.emit(m);
            },
          });
        } catch (err) {
          if (entry.inherited && !entry.inherited.complete) {
            this.track(entry,{type:'closed',sessionId:cmd.sessionId,error:errorText(err)});
            break;
          }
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
          const input = prepareSkillInput(cmd.text, cmd.skills, skillSnapshotHome, cmd.skillSnapshot);
          entry.adapter.send(input.text, input.skills, cmd.steer, skillSnapshotHome,cmd.requestInputId,cmd.inputEventId);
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
      case 'set_mode': {
        const entry=this.sessions.get(cmd.sessionId);
        if (entry?.resumeCommand) entry.resumeCommand.permissionMode=cmd.permissionMode;
        this.attempt(cmd.sessionId, '모드 변경 실패', (a) => a.setMode(cmd.permissionMode));
        break;
      }
      case 'set_model': {
        const entry = this.sessions.get(cmd.sessionId);
        if (entry?.resumeCommand) {
          if (cmd.model) entry.resumeCommand.model=cmd.model;
          if (cmd.effort) entry.resumeCommand.effort=cmd.effort;
        }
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
          const pending = entry.pendingSends.size > 0 || !!hasQueuedInput(entry);
          entry.quotaInputs=undefined;
          clearTimeout(entry.quotaWake);
          entry.quotaWake=undefined;
          if (entry.inherited) entry.inherited.cancelled=true;
          entry.quotaRetry=undefined;
          entry.deliveryVersion++;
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
        const key=JSON.stringify([cmd.sessionId,cmd.approvalId]);
        if(this.resolvingApprovals.has(key))break;
        this.resolvingApprovals.add(key);
        const accepted=()=>{
          this.resolvingApprovals.delete(key);
          if(this.sessions.get(cmd.sessionId)!==entry)return;
          entry.live.approvals=entry.live.approvals.filter(a=>a.approvalId!==cmd.approvalId);
          // Receipt follows engine revalidation, so a cancellation is visible before delivery is retired.
          this.emit({type:'event',sessionId:cmd.sessionId,event:{kind:'status',state:'request_receipt',detail:{phase:'approval_resolved',approvalId:cmd.approvalId}}});
          this.schedule(cmd.sessionId,entry);
        };
        try{
          const result=entry.adapter?.resolveApproval(cmd.approvalId,cmd.allow,cmd.message,cmd.answers);
          if(result&&typeof result.then==='function')void result.then(accepted,()=>{this.resolvingApprovals.delete(key)});
          else accepted();
        }catch(error){this.resolvingApprovals.delete(key);throw error;}
        break;
      }
    }
  }

  private prune(skillsHome: string) {
    pruneSkillSnapshots(skillsHome, this.protectedHomes());
  }

  private protectedHomes() { return [...this.sessions.values()].flatMap(entry => [...entry.snapshotHomes]); }
}

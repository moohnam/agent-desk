import {StorageSettings} from './StorageSettings.tsx';
import {BackupSettings} from './BackupSettings.tsx';
import { setRememberEditorHeight, useEditorHeight } from './editorHeight.ts';
import { ReadingSettings } from './ReadingSettings.tsx';
import { Select } from './Select.tsx';
import { useConfirm } from './useConfirm.tsx';
import { useDiffWrap, setDiffWrap } from './diffWrap.ts';
import { PromptTemplates } from './PromptTemplates.tsx';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { setTheme, subscribeTheme, themePreference } from './theme.ts';
import { imeKey } from './keys.ts';
import { groups, schemes } from './readingColors.ts';
import { Modal } from './Modal.tsx';
import { ModelDialog } from './ModelDialog.tsx';
import { InstructionsDialog } from './InstructionsDialog.tsx';
import { ChannelsDialog } from './Channels.tsx';
import { openShared } from './collaborationLinks.ts';
import { RunnersDialog } from './Runners.tsx';
import { SessionsPanel } from './Sessions.tsx';
import { ConnectorsPanel } from './Connectors.tsx';
import { WorkspaceDeliveries } from './Workspaces.tsx';
import { SettingsPanelContext, type PanelGuard } from './settingsPanel.tsx';
import { setEditorMode, useEditorMode } from './editorMode.ts';
import { setEnterSends, useEnterSends, useMarkdownAssist, setMarkdownAssist, useThreadAutoScroll, setThreadAutoScroll } from './booleanSetting.ts';
import type { Channel, TaskView } from './types.ts';
import { Updates } from './Updates.tsx';
import type { UpdatesState } from './useUpdates.ts';
import type { RunnerConnectionProblem } from '../../shared/api.ts';
import { FileEditorSetting } from './FileAppPicker.tsx';
import './settings-dialog.css';

const SECTIONS = [
  { group:'환경설정', id:'appearance', label:'화면', description:'스레드 배치와 화면 테마' },
  { group:'환경설정', id:'reading', label:'읽기 스타일', description:'고정창 스타일은 고정한 메시지와 Markdown 파일에 함께 적용됩니다.' },
  { group:'환경설정', id:'input', label:'입력·편집', description:'메시지 전송과 편집 방식' },
  { group:'환경설정', id:'code', label:'코드 뷰', description:'코드 표시와 인용 요청' },
  { group:'에이전트', id:'agent', label:'모델·계정', description:'기본 모델과 러너별 계정 설정' },
  { group:'에이전트', id:'instructions', label:'기본 지침', description:'이 허브에서 시작하는 실행에 전달할 공통 지침' },
  { group:'시스템', id:'connections', label:'외부 연동', description:'외부 서비스와 알림 채널' },
  { group:'시스템', id:'runners', label:'러너·세션', description:'연결 상태와 실행 내역' },
  { group:'시스템', id:'storage', label:'저장 공간', description:'자료별 사용량 및 읽기 전용 백업' },
  { group:'시스템', id:'version', label:'업데이트', description:'설치 버전과 업데이트 관리' },
] as const;
type Section = typeof SECTIONS[number]['id'];
const colorKeywords = [...Object.values(schemes),...Object.keys(groups),...Object.values(groups).flatMap(Object.values)].join(' ');
export const runnerGuidance: Record<RunnerConnectionProblem, string> = {
  unreachable: '로컬 러너에 연결할 수 없습니다. 러너가 실행 중인지 확인하세요.',
  authentication: '로컬 러너의 연결 확인을 받지 못했습니다. 허브와 러너의 연결 토큰 설정 및 러너 로그를 확인하세요.',
  token: '허브가 로컬 러너의 연결 토큰을 읽지 못했습니다. 토큰 파일의 경로와 읽기 권한을 확인하세요.',
  disconnected: '로컬 러너와 연결이 끊겼습니다. 연결이 돌아오지 않으면 러너 실행 상태를 확인하세요.',
};

function SettingSection({title, description, visible, register, children, open, toggle, preload=false}: {
  title:string; description:string; visible:boolean; open:boolean; toggle:()=>void;
  register:(id:string,state:PanelGuard)=>()=>void; children:ReactNode; preload?:boolean;
}) {

  const context=useMemo(()=>({active:visible&&open,register}),[visible,open,register]);
  return <div className="settings-disclosure">
    <button className="settings-row" aria-expanded={open} onClick={toggle}>
      <span><strong>{title}</strong><span className="muted small">{description}</span></span>
      <ChevronDown aria-hidden="true" />
    </button>
    <div className="settings-panel-body" hidden={!open}>
      {(preload||open)&&<SettingsPanelContext.Provider value={context}>{children}</SettingsPanelContext.Provider>}
    </div>
  </div>;
}

/** Editors stay mounted after first expansion so folding or changing sections preserves drafts. */
export function SettingsDialog({ onLibrary, local, onClose, onManagePeers, channels, onOpenChannel, tasks, onOpenSession, floatingThread, onThreadLayoutChange, onChanged, manageChannels=true, updates, updateAvailable, runnerProblem }: {
  onLibrary?:()=>void; local:boolean; onClose:()=>void; channels:Channel[]; onOpenChannel:(channel:Channel)=>void;
  tasks:ReadonlyMap<string,TaskView>; onOpenSession:(taskId:string)=>void;
  floatingThread:boolean; onThreadLayoutChange?:(floating:boolean)=>void;
  onManagePeers:(id:string)=>void; onChanged:()=>Promise<unknown>; manageChannels?:boolean; updates:UpdatesState; updateAvailable:boolean; runnerProblem?:RunnerConnectionProblem;
}) {
  const { confirm, confirmation } = useConfirm();
  const theme=useSyncExternalStore(subscribeTheme,themePreference);
  const diffWrap=useDiffWrap();
  const editorHeight=useEditorHeight();
  const [section,setSection]=useState<typeof SECTIONS[number]['id']>('appearance');
  const [query,setQuery]=useState('');
  const [expanded,setExpanded]=useState<Record<string,boolean>>({});
  const pages=useRef<HTMLDivElement>(null);
  const editorMode = useEditorMode();
  const enterSends = useEnterSends();
  const markdown = useMarkdownAssist();
  const autoScroll = useThreadAutoScroll();
  const [notice,setNotice]=useState('');
  const guards=useRef(new Map<string,PanelGuard>());
  const register=useCallback((id:string,state:PanelGuard)=>{guards.current.set(id,state);return()=>{guards.current.delete(id);};},[]);
  const versionContext=useMemo(()=>({active:section==='version'&&!query.trim(),register}),[section,register,query]);
  const canClose=async()=>{
    if([...guards.current.values()].some(state=>state.busy)){setNotice('처리가 끝난 뒤 닫아 주세요.');return false;}
    return ![...guards.current.values()].some(state=>state.dirty)||await confirm('저장하지 않은 설정이 있습니다. 버리고 닫을까요?');
  };
  const close=async()=>{if(await canClose())onClose();};
  const terms=query.trim().toLowerCase().split(/\s+/);
  const searching=!!query.trim();
  const reservations=[...tasks.values()].flatMap(task=>(task.queued??[]).filter(q=>q.scheduled_at).map(q=>({task,q})));
  const entries: Record<Section, [string,string][]> = {
    appearance: [['스레드 자동 스크롤','새 메시지 최신 대화 따라가기 읽는 위치'],['화면 테마','시스템 다크 라이트 모드'],...(onThreadLayoutChange ? [['스레드 보기','컬럼 오른쪽 나눠 보기'] as [string,string]] : [])],
    reading: [
      ['스레드 대화 스타일','문서형 강조형 카드형 밀집형 기본형'],
      ['고정창 스타일','Markdown 파일 고정 메시지 문서형 강조형 카드형 밀집형 기본형'],
      ['컬럼 목록 스타일','문서형 강조형 카드형 밀집형 기본형'],
      ['읽기 글자 크기','폰트 작게 크게'],['읽기 컬러 스킴','세부 색상 편집 테마 '+colorKeywords],
    ],
    input: [['Markdown 편집 보조','마크다운 목록 서식 코드 인용 체크리스트'],['Enter로 전송','메시지 전송 줄바꿈 Shift Return'],['조절한 입력창 높이 기억','크기 고정'],['대화·메모 편집 키','Vim Emacs']],
    code: [['코드 diff 긴 줄 자동 줄바꿈','비교 wrap'],...(local?[['파일 편집기','앱 열기 우클릭'] as [string,string]]:[]),['프롬프트 템플릿','인용 문구']],
    agent: [['기본 모델·사용량','추론 강도 Claude Codex AGY Pi 한도'],['계정 관리','계정 추가 로그인 자동 전환 우선순위 사용량']],
    instructions: [['기본 지침','공통 지침 편집']],
    connections: [['외부 서비스','Slack Jira Confluence'],...(manageChannels ? [['RSS·Atom / 봇 알림','구독 수신 채널'] as [string,string]] : [])],
    runners: [['예약 메시지','반복 예약 전송 repeat later 일시정지 취소'],['열린 세션','터미널 전송 권한 일정 기간 전송 허용 기간 연장'],['러너 연결 관리','공유 원격 머신 등록 워크스페이스 서버 관리 SSH 프로젝트 추가'],['공유 러너 전달 내역','실패 대기']],
    storage:local?[['사용량','보관 문서 캐시 비우기 첨부 이미지'],['백업','복원 암호 잠금']]:[],
    version: [['업데이트','버전 설치 예약']],
  };
  const results=searching ? SECTIONS.flatMap(({id,label,group})=>entries[id].filter(([title,keywords])=>{
    if (!local && (title==='계정 관리' || title==='러너 연결 관리')) return false;
    const haystack=[label,group,title,keywords].join(' ').toLowerCase();
    return terms.every(term=>haystack.includes(term));
  }).map(([title])=>({id,label,title}))).sort((a,b)=>{
    const rank=(title:string)=>terms.filter(term=>title.toLowerCase().includes(term)).length;
    return rank(b.title)-rank(a.title);
  }) : [];
  const navigate=(id:Section,title?:string)=>{
    setSection(id);setNotice('');setQuery('');
    if(title)setExpanded(prev=>({...prev,[title]:true}));
    if(id==='version')updates.refreshLatest();
    requestAnimationFrame(()=>{
      const view=pages.current;
      if(!view)return;
      view.parentElement?.querySelector('.settings-nav [aria-pressed="true"]')?.scrollIntoView({block:'nearest',inline:'nearest'});
      view.scrollTop=0;
      const active=view.querySelector<HTMLElement>('.settings-content:not([hidden])');
      if (!title || !active) return;
      const row=Array.from(active.querySelectorAll<HTMLElement>('.settings-row')).find(el=>el.querySelector('strong')?.textContent===title);
      const target=row??active;
      target.scrollIntoView({block:'nearest'});
      (target.matches('button')?target:(row ? target.querySelector<HTMLElement>('input,button:not(:disabled),textarea') : null)??view).focus({preventScroll:true});
    });
  };
  const panel=(id:Section,title:string,description:string,children:ReactNode,preload=false)=>
    <SettingSection title={title} description={description} visible={!searching&&section===id} register={register}
      open={!!expanded[title]} preload={preload||title in expanded} toggle={()=>setExpanded(prev=>({...prev,[title]:!prev[title]}))}>{children}</SettingSection>;
  const search=<label className="settings-search"><Search size={16}/><input type="search" placeholder="설정 검색" aria-label="설정 검색" value={query}
    onChange={e=>{setQuery(e.target.value);if(pages.current)pages.current.scrollTop=0;}}
    onKeyDown={e=>{
      if(imeKey(e.nativeEvent))return;
      if(e.key==='Escape'&&query){e.preventDefault();e.stopPropagation();setQuery('');}
      if(e.key==='Enter'&&results.length){e.preventDefault();navigate(results[0].id,results[0].title);}
    }}/></label>;
  const current=SECTIONS.find(entry=>entry.id===section)!;
  return <>{confirmation}<Modal title="설정" wide onClose={close} headerActions={search}>
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="설정 항목">
        {['환경설정','에이전트','시스템'].map(group=><div key={group} role="group" aria-label={group}>
          <div className="settings-group-title">{group}</div>
          {SECTIONS.filter(item=>item.group===group&&(local||item.id!=='storage')).map(({id,label})=>{
            const showUpdate=id==='version'&&updateAvailable;
            return <button key={id} className="btn" data-section={id} aria-pressed={!searching&&section===id} aria-label={showUpdate ? `${label}: 새 버전 있음` : undefined}
              data-update={showUpdate ? '' : undefined} onClick={()=>navigate(id)}>{label}</button>;
          })}
        </div>)}
      </nav>
      <div className="settings-pages" ref={pages} tabIndex={-1}>
        {notice&&<p className="muted small" role="status">{notice}</p>}
        {searching && <div className="settings-results">
          <strong role="status">{results.length?'검색 결과 '+results.length+'개':'일치하는 설정이 없습니다.'}</strong>
          {results.map(({id,label,title})=><button key={id+title} onClick={()=>navigate(id,title)}>{title}<span>{label} ›</span></button>)}
        </div>}
        <div hidden={searching}>
        <div className="settings-heading"><h3>{current.label}</h3><p className="muted small">{current.description}</p></div>
        <section className="settings-content" hidden={section!=='appearance'} aria-label="화면">
          {onThreadLayoutChange && <label className="settings-row">
            <strong>스레드 보기</strong>
            <Select className="input" value={floatingThread ? 'split' : 'column'} onChange={event => onThreadLayoutChange(event.target.value === 'split')}>
              <option value="split">오른쪽에 나눠 보기</option>
              <option value="column">컬럼으로 보기</option>
            </Select>
          </label>}
          <label className="settings-row"><span><strong>스레드 자동 스크롤</strong><span className="muted small">맨 아래에서 새 메시지와 작성 중인 답변을 따라갑니다. 끄면 읽던 위치를 유지합니다.</span></span><input aria-label="스레드 자동 스크롤" type="checkbox" checked={autoScroll} onChange={e=>setThreadAutoScroll(e.target.checked)}/></label>
          <label className="settings-row"><strong>화면 테마</strong>
            <Select className="input" aria-label="화면 테마" value={theme} onChange={e=>setTheme(e.target.value==='dark'?'dark':e.target.value==='light'?'light':'system')}>
              <option value="system">시스템</option><option value="light">라이트</option><option value="dark">다크</option>
            </Select>
          </label>
        </section>
        <section className="settings-content" hidden={section!=='reading'} aria-label="읽기 스타일">
          <ReadingSettings/>
        </section>
        <section className="settings-content" hidden={section!=='input'} aria-label="입력·편집">
          <label className="settings-row"><span><strong>조절한 입력창 높이 기억</strong><span className="muted small">입력창 용도별 높이를 이 기기에 저장해 다시 사용할 때 적용합니다.</span></span><input aria-label="조절한 입력창 높이 기억" type="checkbox" checked={editorHeight.remember} onChange={event=>setRememberEditorHeight(event.target.checked)}/></label>
          <label className="settings-row"><span><strong>Markdown 편집 보조</strong><span className="muted small">대화와 메모에서 선택한 글에 ** 등으로 서식을 적용하고 줄바꿈할 때 목록과 인용을 이어 씁니다.</span></span><input aria-label="Markdown 편집 보조" type="checkbox" checked={markdown} onChange={e=>setMarkdownAssist(e.target.checked)}/></label>
          <label className="settings-row"><span><strong>Enter로 전송</strong><span className="muted small">새 작업과 스레드 입력창에서 Enter로 전송하고 Shift+Enter로 줄을 바꿉니다. ⌘/Ctrl+Enter도 사용할 수 있습니다.</span></span><input aria-label="Enter로 전송" type="checkbox" checked={enterSends} onChange={e=>setEnterSends(e.target.checked)}/></label>
          <label className="settings-row">
            <strong>대화·메모 편집 키</strong>
            <Select className="input" value={editorMode} onChange={event => setEditorMode(event.target.value === 'vim' ? 'vim' : 'emacs')}>
              <option value="emacs">Emacs</option>
              <option value="vim">Vim</option>
            </Select>
          </label>
        </section>
        <section className="settings-content" hidden={section!=='code'} aria-label="코드 뷰">
          <label className="settings-row"><strong>코드 diff 긴 줄 자동 줄바꿈</strong><input aria-label="코드 diff 긴 줄 자동 줄바꿈" type="checkbox" checked={diffWrap} onChange={e=>setDiffWrap(e.target.checked)}/></label>
          {local&&<FileEditorSetting visible={section==='code'}/>}
          {panel('code','프롬프트 템플릿','코드와 함께 보낼 요청 문구 추가·수정·삭제',<PromptTemplates onClose={close}/>)}
        </section>
        <section className="settings-content" hidden={section!=='agent'} aria-label="모델·계정">
          {panel('agent','기본 모델·사용량','새 작업의 기본 모델과 추론 강도, 계정 사용량',<ModelDialog onClose={close} prefetchUsage/>,true)}
          {local?panel('agent','계정 관리','계정 추가, 우선순위와 자동 전환',<RunnersDialog accountsOnly onManagePeers={onManagePeers} onClose={close}/>):<p className="muted small">계정 관리는 허브가 실행 중인 기기에서 할 수 있습니다.</p>}
        </section>
        <section className="settings-content" hidden={section!=='instructions'} aria-label="기본 지침">
          {panel('instructions','기본 지침','공통 지침 보기 및 편집',<InstructionsDialog onClose={close}/>)}
        </section>
        <section className="settings-content" hidden={section!=='connections'} aria-label="외부 연동">
          {panel('connections','외부 서비스','Slack · Jira · Confluence 연결',<ConnectorsPanel local={local}/>)}
          {manageChannels&&panel('connections','RSS·Atom / 봇 알림','구독·수신 채널 관리',<ChannelsDialog channels={channels} onClose={close} onChanged={onChanged} onOpen={async channel=>{if(await canClose())onOpenChannel(channel);}}/>)}
        </section>
        <section className="settings-content" hidden={section!=='runners'} aria-label="러너·세션">
          {runnerProblem && <p className="error small" role="status">{runnerGuidance[runnerProblem]}</p>}
          {panel('runners','예약 메시지','스레드를 열어 편집·일시정지·취소', reservations.length ? <ul className="queued">
            {reservations.map(({task,q})=><li className="repeating" key={q.id}>
              <span className="repeat-rule">{q.repeat ? '↻ '+q.repeat.every+' · ' : ''}{q.repeat?.paused?'일시정지':new Date(q.scheduled_at!).toLocaleString()}</span>
              <button className="link" onClick={async()=>{if(await canClose()){onOpenSession(task.id);onClose();}}}>{task.title}</button>
              <span className="t" title={q.text}>{q.text}</span>
            </li>)}
          </ul> : <p className="muted small">예약한 메시지가 없습니다.</p>)}
          {panel('runners','열린 세션','현재 실행 중인 엔진과 터미널 세션',<SessionsPanel tasks={tasks} onOpen={async id=>{if(await canClose()){onOpenSession(id);onClose();}}}/>)}
          {local?panel('runners','러너 연결 관리','원격 러너와 워크스페이스 서버 연결',<RunnersDialog onManagePeers={onManagePeers} onClose={close}
            onOpenProject={async(link,project)=>{if(await canClose()){onClose();openShared({server:link.id,project});}}}/>):<p className="muted small">러너 등록과 연결 관리는 허브가 실행 중인 기기에서 할 수 있습니다.</p>}
          {panel('runners','공유 러너 전달 내역','연결 대기 또는 처리에 실패한 요청',<WorkspaceDeliveries/>)}
        </section>
        {local&&<section className="settings-content" hidden={section!=='storage'} aria-label="저장 공간">
          {panel('storage','사용량','자료별 크기와 정리 가능한 임시 파일',section==='storage'&&expanded['사용량']&&<StorageSettings
            onLibrary={onLibrary&&(()=>{void canClose().then(ok=>{if(ok){onClose();onLibrary();}});})}
            onOpenThread={id=>{void canClose().then(ok=>{if(ok){onClose();onOpenSession(tasks.has(id)?id:'w:local-authority:'+id);}});}}/>)}
          {panel('storage','백업','개인 대화와 보관 문서를 암호로 보호합니다.',<BackupSettings/>)}
        </section>}
        <section className="settings-content" hidden={section!=='version'} aria-label="업데이트">
          <SettingsPanelContext.Provider value={versionContext}>
            <Updates state={updates} local={local}/>
          </SettingsPanelContext.Provider>
        </section>
        </div>
      </div>
    </div>
  </Modal></>;
}

import { groups, useColors, type Role } from './readingColors.ts';
import { Markdown } from './Markdown.tsx';
import { Select } from './Select.tsx';
import { changeReading, linkedStyles, schemes, sizes, styles, useReading, useReadingClass } from './reading.ts';

export function ReadingSettings() {
  const { prefs, unsaved } = useReading();
  const chat = useReadingClass('chat');
  const doc = useReadingClass('document');
  const column = useReadingClass('column');
  const labels = { chat: '스레드 대화 스타일', document: '고정창 스타일', column: '컬럼 목록 스타일', size: '읽기 글자 크기', scheme: '읽기 컬러 스킴' };
  function picker(field: keyof typeof prefs, choices: Record<string, string>) {
    const label = labels[field];
    return <label className="settings-row">
      <strong>{label}</strong>
      <Select className="input" aria-label={label} value={prefs[field]} notifyReselect={unsaved.includes(field)} onValueChange={value => changeReading(field, value)}>
        {Object.entries(choices).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </Select>
    </label>;
  }
  return <div className="reading-settings">
    {picker('chat', styles)}
    {picker('document', linkedStyles)}
    {picker('column', linkedStyles)}
    {picker('size', sizes)}
    {picker('scheme', schemes)}
    <p className="muted small">스킴을 선택하면 읽기 영역의 색상을 편집할 수 있습니다. 앱 배경과 작업 상태 색상은 유지됩니다.</p>
    <ColorEditor scheme={prefs.scheme} />
    {unsaved.length > 0 && <p className="error small" role="alert">
      설정을 저장할 수 없습니다. 현재 창에만 적용되며 새로고침하면 사라집니다. ({unsaved.map(field => labels[field]).join(', ')})
    </p>}
    <div className="reading-samples">
      <section><span className="muted small">스레드 대화 미리보기</span>
        <div className={'body md ' + chat}><Markdown text={'## 캐시 적용 결과\n\n다시 여는 시간이 **60% 단축**됐습니다. *평균값*은 `96 ms`입니다.\n\n> 첫 열기는 파일을 읽습니다.'}/></div>
      </section>
      <section><span className="muted small">고정창 미리보기</span>
        <div className={'body md ' + doc}><Markdown sections text={'## 응답 시간\n\n| 동작 | 전 | 후 |\n|---|---:|---:|\n| 재열기 | 240 ms | 96 ms |'}/></div>
      </section>
      <section><span className="muted small">컬럼 목록 미리보기</span>
        <div className={'body md ' + column}><Markdown text={'# 점검 결과\n\n- **3개 작업** 완료\n- ~~미확인~~ [상세 보기](#result)\n\n---\n\n### 실행 기록\n\n1. 열기\n2. 재열기\n\n```js\nconst ms = 96;\n```'}/></div>
      </section>
    </div>
  </div>;
}

function ColorEditor({ scheme }: { scheme: keyof typeof schemes }) {
  const palette = useColors(scheme);
  if (!palette) return null;
  const { theme, changes, colors, edit, unsaved } = palette;
  return <details className="reading-editor">
    <summary>세부 색상 편집 · {theme === 'dark' ? '다크' : '라이트'}{Object.keys(changes).length > 0 && ' · 사용자 설정'}</summary>
    <p className="small muted">현재 스킴과 모드에만 저장됩니다. 카드 색상은 카드형에서 확인하세요.</p>
    {unsaved && <p role="alert" className="error">저장하지 못해 현재 창에서만 적용됩니다.</p>}
    {Object.entries(groups).map(([name, fields]) => <fieldset key={name}>
      <legend>{name}</legend>
      <div>{Object.entries(fields).map(([id, label]) => {
        const role = id as Role;
        return <div key={role}>
          <label><input type="color" aria-label={name+' '+label} value={colors[role]}
            onChange={e => edit(role,e.target.value)} />{label}</label>
          {changes[role] && <button type="button" aria-label={name+' '+label+' 초기화'} onClick={() => edit(role)}>↺</button>}
        </div>;
      })}</div>
    </fieldset>)}
    <button type="button" className="btn" disabled={!Object.keys(changes).length && !unsaved} onClick={() => edit()}>현재 모드의 {schemes[scheme]} 색상 초기화</button>
  </details>;
}

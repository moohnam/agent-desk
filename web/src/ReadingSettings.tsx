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
    <p className="muted small">제목과 강조색만 바뀝니다. 앱 배경과 작업 상태 색상은 유지됩니다.</p>
    {unsaved.length > 0 && <p className="error small" role="alert">
      설정을 저장할 수 없습니다. 현재 창에만 적용되며 새로고침하면 사라집니다. ({unsaved.map(field => labels[field]).join(', ')})
    </p>}
    <div className="reading-samples">
      <section><span className="muted small">스레드 대화 미리보기</span>
        <div className={'body md ' + chat}><Markdown text={'## 캐시 적용 결과\n\n다시 여는 시간이 **60% 단축**됐습니다.\n\n> 첫 열기는 파일을 읽습니다.'}/></div>
      </section>
      <section><span className="muted small">고정창 미리보기</span>
        <div className={'body md ' + doc}><Markdown sections text={'## 응답 시간\n\n| 동작 | 전 | 후 |\n|---|---:|---:|\n| 재열기 | 240 ms | 96 ms |'}/></div>
      </section>
      <section><span className="muted small">컬럼 목록 미리보기</span>
        <div className={'body md ' + column}><Markdown text={'## 점검 결과\n\n**3개 작업**을 마쳤습니다.'}/></div>
      </section>
    </div>
  </div>;
}

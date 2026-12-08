/** Reads fields as strings so identifiers, empty cells and quoted line breaks survive. */
export function delimitedRows(source: string, separator: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], value = '', quoted = false, closed = false;
  let fields = 0;
  const finishCell = () => {
    if (++fields > 200_000 || row.length >= 1024) throw new Error('표 미리보기 범위(20만 셀 또는 1,024열)를 초과했습니다.');
    row.push(value); value = ''; closed = false;
  };
  const start = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (source[i + 1] === '"') { value += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === separator) {
      finishCell();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      finishCell(); rows.push(row); row = [];
    } else if (ch === '"' && !value && !closed) quoted = true;
    else if (closed || ch === '"') throw new Error('따옴표 위치를 확인해 주세요.');
    else value += ch;
  }
  if (quoted) throw new Error('닫히지 않은 따옴표가 있습니다.');
  if (row.length || value || closed) { finishCell(); rows.push(row); }
  return rows;
}

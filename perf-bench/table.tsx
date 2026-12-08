import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TablePreview } from '../web/src/TablePreview.tsx';
import '../web/src/styles.css';

const count = Number(new URLSearchParams(location.search).get('count'));
const text = ['행,수량,비용,지역', ...Array.from({length:count}, (_, i) => [i + 1, i % 97, i * 3, '서울'].join(','))].join('\n');

function Fixture() {
  const [open, setOpen] = useState(false);
  return <><button id="toggle" onClick={() => setOpen(!open)}>{open ? '닫기' : '열기'}</button>
    {open && <TablePreview text={text} separator=","/>}</>;
}
createRoot(document.getElementById('root')!).render(<Fixture/>);

import { interactionData } from './interaction-data.mjs';

export function threadFixture(count, text, total) {
  const base = interactionData(count, text, 'unique', 1);
  const reply = url => {
    if (url.pathname === '/api/tasks/t0/events') return { events: base.data[0], more: false };
    if (url.pathname === '/api/tasks/t0/subagents') return [];
    return base(url);
  };
  reply.sent = [];
  reply.next = () => {
    if (!reply.running || reply.sent.length >= total) return [];
    const messages = base.next();
    const {event} = messages[0];
    event.kind = reply.sent.length % 2 ? 'assistant' : 'user';
    messages[1].task.status = event.kind === 'user' ? 'running' : 'done';
    messages[1].task.last_event = {...event, payload:null};
    reply.sent.push({id:event.id, kind:event.kind, sent:Date.now()});
    return messages;
  };
  return reply;
}

// 실제 EventSource에 리스너만 추가한다. 앱의 SSE 처리·배치·렌더 경로를 유지한다.
export function observeThread() {
  window.arrivals = new Map();
  window.EventSource = class extends EventSource {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', e => {
        const message = JSON.parse(e.data).message;
        if (message?.type === 'event' && message.event.task_id === 't0')
          window.arrivals.set(message.event.id, {received:Date.now()});
      });
    }
  };
}

export async function measureThread(page, mock, count, total) {
  await page.click('section[data-col="c0"] [data-post]');
  await page.waitForSelector('.thread-content > article[data-post="'+count+'"]');
  await page.waitForFunction(n => document.querySelectorAll('.thread-content > article[data-post]').length === n, {timeout:90000}, count);
  await page.evaluate(() => {
    const list = document.querySelector('.thread-content');
    const feed = list.closest('.thread-feed');
    if (feed) feed.scrollTop = feed.scrollHeight;
    const visible = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.intersectionRect.height <= 0 || entry.intersectionRect.width <= 0) continue;
        const row = window.arrivals.get(Number(entry.target.dataset.post));
        row.visible = Date.now();
        visible.unobserve(entry.target);
      }
    });
    const observer = new MutationObserver(() => {
      for (const [id, row] of window.arrivals) {
        if (row.dom) continue;
        const card = list.querySelector('article[data-post="'+id+'"]');
        if (!card?.textContent.includes('실시간 고유 본문 '+id)) continue;
        row.dom = Date.now();
        visible.observe(card);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          row.frame = Date.now();
          if (!card.isConnected || !card.getClientRects().length || !card.textContent.includes('실시간 고유 본문 '+id))
            row.lost = true;
        }));
      }
    });
    observer.observe(list, {childList:true, subtree:true, characterData:true});
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  mock.running = true;
  await page.waitForFunction(n => window.arrivals.size === n && [...window.arrivals.values()].every(r=>r.frame),
    {timeout:20000, polling:100}, total).catch(async () => {
      throw Error('스레드 표시 누락 '+JSON.stringify(await page.evaluate(()=>[...window.arrivals].filter(([,r])=>!r.frame).slice(0,5)))+' 발행 '+mock.sent.length);
    });
  const rows = await page.evaluate(()=>Object.fromEntries(window.arrivals));
  if (Object.values(rows).some(row=>row.lost)) throw Error('화면 갱신 전에 스레드 본문이 사라졌습니다.');
  const last = mock.sent.at(-1);
  if (!last || !rows[last.id]?.visible) throw Error('최신 메시지가 스레드 화면에 나타나지 않았습니다.');
  return mock.sent.map(({id,kind,sent})=>{
    const {received,dom,frame,visible}=rows[id];
    return {id,kind,visibleMs:visible ? visible-sent : null,transportMs:received-sent,renderMs:dom-received,domMs:dom-sent,frameMs:frame-sent};
  });
}

export function threadSummary(rows) {
  const p95 = values => values.toSorted((a,b)=>a-b)[Math.ceil(values.length*.95)-1];
  const times = rows.map(r=>r.frameMs);
  const visible = rows.flatMap(r=>r.visibleMs == null ? [] : [r.visibleMs]);
  return {samples:rows.length, visibleSamples:visible.length, p95VisibleMs:p95(visible), p95TransportMs:p95(rows.map(r=>r.transportMs)), p95RenderMs:p95(rows.map(r=>r.renderMs)),
    p95DomMs:p95(rows.map(r=>r.domMs)), p95FrameMs:p95(times), maxFrameMs:Math.max(...times),
    userMs:p95(rows.filter(r=>r.kind==='user').map(r=>r.frameMs)),
    assistantMs:p95(rows.filter(r=>r.kind==='assistant').map(r=>r.frameMs))};
}

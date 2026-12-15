import { rendererMemory } from './memory.mjs';

// 실제 컴포넌트의 DOM이 기대한 내용으로 바뀐 뒤 두 번째 프레임까지 잰다.
export async function measureTable(page, cdp, url, count) {
  await page.goto(url);
  await page.waitForSelector('#toggle');
  const sample = await page.evaluate(async count => {
    async function measure(selector, ready) {
      const button = document.querySelector(selector);
      if (!button || button.disabled) throw new Error('조작할 버튼이 없습니다: ' + selector);
      const start = performance.now();
      button.click();
      await new Promise((resolve, reject) => {
        function check() {
          if (ready()) requestAnimationFrame(resolve);
          else if (performance.now() - start > 10000) reject(new Error('표시 확인 시간 초과: ' + selector));
          else requestAnimationFrame(check);
        }
        requestAnimationFrame(check);
      });
      return performance.now() - start;
    }
    const firstCell = () => document.querySelector('tbody td')?.textContent;
    const openMs = await measure('#toggle', () => firstCell() === '1' && document.querySelectorAll('tbody tr').length === 100);
    const pageMs = await measure('nav button:last-child', () => firstCell() === '101');
    document.querySelector('thead th').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}));
    await new Promise(resolve=>requestAnimationFrame(resolve));
    if(!document.querySelector('thead th:first-child .chart-header-x-badge') || document.querySelector('thead .chart-header-selected'))throw new Error('X축 단독 선택 실패');
    const graphMs = await measure('thead th:nth-child(2) button', () => document.querySelectorAll('svg[role="img"] rect').length === Math.min(count, 500));
    return {openMs, pageMs, graphMs};
  }, count);
  // 타이밍 측정 후 별도 주기로 수집한다. GC가 입력 지연 표본을 바꾸지 않는다.
  const memory = {};
  for (const phase of ['graph', 'closed', 'reopened']) {
    if (phase !== 'graph') {
      await page.click('#toggle');
      await page.waitForFunction(open => open ? document.querySelector('tbody td')?.textContent === '1' : !document.querySelector('section'), {}, phase === 'reopened');
    }
    memory[phase] = await rendererMemory(cdp);
  }
  return {sample, memory};
}

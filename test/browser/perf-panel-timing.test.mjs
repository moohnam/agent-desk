import assert from 'node:assert/strict';
import {test} from 'node:test';
import puppeteer from 'puppeteer-core';
import {componentFixture,measurePanelStep} from '../../perf-bench/component-panels.mjs';

test('an optimistic rule edit alone cannot satisfy the save benchmark',()=>{
  const fixture=componentFixture('permission-rules',()=>({}));
  assert.throws(()=>fixture.verifySave(),assert.AssertionError);
});

test('panel search finishes after the final input and retains its browser timestamp',async()=>{
  const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN ??
    (process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome'),
    headless:true,pipe:true,args:process.platform==='linux'?['--no-sandbox']:[]});
  try {
    const page=await browser.newPage();
    await page.setContent('<input aria-label="비교 대상 검색"><div class="code-source-results"><button data-source="commit" data-value="target">대상</button></div>');
    const duration=await measurePanelStep(page,'search',async()=>{
      await page.type('input','commit:');
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      assert.equal(await page.evaluate(()=>window.panelTiming),undefined);
      await page.type('input',' 2222');
      await page.waitForFunction(()=>!!window.panelTiming);
      // 드라이버가 늦게 돌아와도 이미 화면에 찍은 종료 시각이 유지되어야 한다.
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    },{query:'commit: 2222',kind:'commit',value:'target'});
    const timing=await page.evaluate(()=>({...window.panelTiming,now:performance.now()}));
    assert.equal(duration,timing.end-timing.start);
    assert.ok(timing.now>timing.end);
  } finally {await browser.close();}
});

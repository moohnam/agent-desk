import assert from 'node:assert/strict';
import {test} from 'node:test';
import puppeteer from 'puppeteer-core';
import {componentFixture,measureSearch} from '../../perf-bench/component-panels.mjs';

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
    await page.evaluate(()=>{
      const input=document.querySelector('input');
      const button=document.querySelector('button');
      button.dataset.value='wrong';
      const nativeFrame=window.requestAnimationFrame.bind(window);
      // Schedule rendering after the final input, then replace the result for one frame.
      input.addEventListener('input',()=>{
        if(input.value!=='commit: 2222')return;
        nativeFrame(()=>{button.dataset.value='target';
          nativeFrame(()=>{button.dataset.value='wrong';
            nativeFrame(()=>{window.restoredAt=performance.now();button.dataset.value='target';});
          });
        });
      });
      input.addEventListener('input',e=>{if(input.value==='commit: 2222')window.finalInput=e.timeStamp;});
    });
    const result=await measureSearch(page,'commit: 2222','commit','target','대상');
    const restoredMs=await page.evaluate(()=>window.restoredAt-window.finalInput);
    assert.ok(restoredMs>0);
    assert.ok(result.domMs>=restoredMs,'temporary match was discarded');
    assert.ok(result.frameMs>=result.domMs);

    for(const scenario of ['remount','late-frame','wrong-label','hidden']) {
      await page.setContent('<input aria-label="비교 대상 검색"><div class="code-source-results"><button data-source="commit" data-value="target">대상</button></div>');
      await page.evaluate(scenario=>{
        document.querySelector('input').addEventListener('input',event=>{
          if(event.target.value!=='done')return;
          const list=document.querySelector('.code-source-results');
          function invalidate() {
            const replacement=list.cloneNode(true);
            replacement.firstChild.dataset.value='wrong';
            if(scenario==='remount')list.replaceWith(replacement);
            else if(scenario==='wrong-label')list.firstChild.textContent='다른 커밋';
            else if(scenario==='hidden')list.hidden=true;
            else list.firstChild.dataset.value='wrong';
            requestAnimationFrame(()=>requestAnimationFrame(()=>{
              window.correctedMs=performance.now()-event.timeStamp;
              const current=document.querySelector('.code-source-results');
              current.hidden=false;
              current.firstChild.dataset.value='target';
              current.firstChild.textContent='대상';
            }));
          }
          if(scenario!=='late-frame')invalidate();
          else requestAnimationFrame(()=>requestAnimationFrame(invalidate));
        });
      },scenario);
      const measurement=await measureSearch(page,'done','commit','target','대상');
      const corrected=await page.evaluate(()=>window.correctedMs);
      assert.ok((scenario==='hidden'?measurement.frameMs:measurement.domMs)>=corrected,scenario);
    }
    await page.setContent('<input aria-label="비교 대상 검색"><div class="code-source-results" hidden><button data-source="commit" data-value="wrong">다른 제목</button></div>');
    await assert.rejects(measureSearch(page,'commit: missing','commit','target','기대 제목'),error=>{
      for(const detail of ['commit: missing','target','기대 제목','wrong','다른 제목','"visible":false'])
        assert.ok(error.message.includes(detail),error.message);
      return error.cause?.name==='TimeoutError';
    });
  } finally {await browser.close();}
});

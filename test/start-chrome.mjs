// Starts Chrome and draws a page, twice, so that the files it needs are in memory before the browser tests are timed.
// The two times show in the CI log how slow the first start was on that machine.
import puppeteer from 'puppeteer-core';

const executablePath=process.env.CHROME_BIN??(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome');
for(const name of ['첫 번째','두 번째']){
  const start=performance.now(),seconds=()=>((performance.now()-start)/1000).toFixed(1);
  // No limit here: the CI step has its own.
  const browser=await puppeteer.launch({executablePath,headless:true,pipe:true,timeout:0});
  const launched=seconds();
  try{
    const page=await browser.newPage();
    await page.setContent('<p>글꼴 Aa 123</p><pre>const value = 1;</pre>');
    await page.screenshot();
  }finally{await browser.close();}
  console.log(`${name} Chrome: 시작 ${launched}초, 화면을 그리고 닫기까지 ${seconds()}초`);
}

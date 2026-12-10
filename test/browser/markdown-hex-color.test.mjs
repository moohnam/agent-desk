import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import puppeteer from 'puppeteer-core';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { rehypeHexColor } from '../../web/src/markdownHexColor.ts';

// Like rehypeMentions, the attacher function itself is passed; unified calls it with the processor as `this`.
const html = (source) => renderToStaticMarkup(React.createElement(Markdown, { rehypePlugins: [rehypeHexColor], children: source }));

test('hex color codes render in their own color; low-contrast ones get a chip per theme', { timeout: 60000 }, async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'),
    headless: true, pipe: true, args: process.platform === 'linux' ? ['--no-sandbox'] : [],
  });
  try {
    const page = await browser.newPage();
    // The written text is kept as-is, including its case.
    assert.equal(html('배경 #FFFFFF 글자'), '<p>배경 <span class="hex-color" style="--hex:#FFFFFF" data-bright="">#FFFFFF</span> 글자</p>');
    // Verify the actual text, background and trailing swatch under both themes.
    await page.setContent(`<div>${html('#FFFFFF 와 #4f46e5 와 #0b0d11 #AAAAAA #555555 #767676 #777777 #808080')}</div>`);
    await page.addStyleTag({ content: await readFile(new URL('../../web/src/styles.css', import.meta.url), 'utf8') });
    const read = () => page.$$eval('.hex-color', els => els.map(el => {
      const style = getComputedStyle(el);
      const swatch = getComputedStyle(el, '::after');
      return { color: style.color, background: style.backgroundColor, swatch: swatch.backgroundColor,
        visible: swatch.content==='""' && parseFloat(swatch.width)>0 && parseFloat(swatch.height)>0 };
    }));
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    const white='rgb(255, 255, 255)', black='rgb(0, 0, 0)', blue='rgb(79, 70, 229)', dark='rgb(11, 13, 17)', clear='rgba(0, 0, 0, 0)';
    const gray=(v)=>`rgb(${v}, ${v}, ${v})`;
    const expected=(color,background)=>({color,background,swatch:color,visible:true});
    assert.deepEqual(await read(), [expected(white,black),expected(blue,clear),expected(dark,clear),expected(gray(170),black),expected(gray(85),clear),expected(gray(118),clear),expected(gray(119),black),expected(gray(128),black)]);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    assert.deepEqual(await read(), [expected(white,clear),expected(blue,white),expected(dark,white),expected(gray(170),clear),expected(gray(85),white),expected(gray(118),white),expected(gray(119),black),expected(gray(128),black)]);
    const card = await page.$('div');
    await card.evaluate(el=>el.classList.add('post'));
    await card.hover();
    assert.equal((await read())[3].background,'rgb(31, 29, 46)');
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    assert.equal((await read())[5].background,white);
    assert.equal(await page.$eval('p', el=>el.textContent),'#FFFFFF 와 #4f46e5 와 #0b0d11 #AAAAAA #555555 #767676 #777777 #808080');
  } finally { await browser.close(); }
});

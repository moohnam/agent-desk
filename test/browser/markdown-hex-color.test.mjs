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
    // Codes glued to a word character (Korean included) stay plain; spaced ones are rendered.
    await page.setContent(`<div>${html('#FFFFFF 와 #4f46e5 와 #0b0d11')}</div>`);
    await page.addStyleTag({ content: await readFile(new URL('../../web/src/styles.css', import.meta.url), 'utf8') });
    const read = () => page.$$eval('.hex-color', els => els.map(el => {
      const style = getComputedStyle(el);
      return { color: style.color, background: style.backgroundColor };
    }));
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    let spans = await read();
    // White becomes a chip with dark readable ink; mid tone and near-black stay plain text.
    assert.deepEqual(spans[0], { color: 'rgb(21, 23, 28)', background: 'rgb(255, 255, 255)' });
    assert.deepEqual(spans[1], { color: 'rgb(79, 70, 229)', background: 'rgba(0, 0, 0, 0)' });
    assert.deepEqual(spans[2], { color: 'rgb(11, 13, 17)', background: 'rgba(0, 0, 0, 0)' });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    spans = await read();
    // Near-black becomes a chip with light readable ink; white and mid tone stay plain text.
    assert.deepEqual(spans[2], { color: 'rgb(230, 232, 236)', background: 'rgb(11, 13, 17)' });
    assert.deepEqual(spans[0], { color: 'rgb(255, 255, 255)', background: 'rgba(0, 0, 0, 0)' });
    assert.deepEqual(spans[1], { color: 'rgb(79, 70, 229)', background: 'rgba(0, 0, 0, 0)' });
  } finally { await browser.close(); }
});

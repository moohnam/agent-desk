import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import puppeteer from 'puppeteer-core';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { MARKDOWN_REMARK_PLUGINS, MARKDOWN_REHYPE_PLUGINS } from '../../web/src/markdownMath.ts';

test('desktop Backspace preserves editing; emphasis matches both approved palettes', { timeout: 60000 }, async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_BIN ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'),
    headless: true, pipe: true, args: process.platform === 'linux' ? ['--no-sandbox'] : [],
  });
  try {
    const page = await browser.newPage();
    const markdown = ['***둘 다***', '**굵게와 *기울임***', '*기울임과 **굵게***', '*바깥 **굵게와 _안쪽 기울임_***'].map((source, i) =>
      `<div class="md combined" id="combined${i}" style="font-size:14px">${renderToStaticMarkup(React.createElement(Markdown, { remarkPlugins: MARKDOWN_REMARK_PLUGINS, rehypePlugins: MARKDOWN_REHYPE_PLUGINS, children: source }))}</div>`).join('');
    await page.setContent(`<div id="plain" tabindex="0">plain</div><input id="input" value="abc"><textarea>abc</textarea>
      <div contenteditable="true">abc</div><input id="readonly" readonly value="abc"><input id="date" type="date" value="2026-12-07">
      <div class="md" style="font-size:14px"><strong id="bold">bold</strong><em id="italic">italic</em><strong><em id="nested">both</em></strong></div>${markdown}`);
    await page.addStyleTag({ content: await readFile(new URL('../../web/src/styles.css', import.meta.url), 'utf8') });
    await page.addScriptTag({ content: await readFile(new URL('../../desktop/src-tauri/src/navigation.js', import.meta.url), 'utf8') });
    for (const selector of ['#plain', '#readonly']) {
      await page.focus(selector);
      assert.equal(await page.evaluate(() => !document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))), true);
    }
    for (const selector of ['#input', 'textarea', '[contenteditable]']) {
      await page.focus(selector);
      await page.keyboard.press('End');
      await page.keyboard.press('Backspace');
      assert.equal(await page.$eval(selector, e => e.value ?? e.textContent), 'ab');
    }
    await page.focus('#date');
    assert.equal(await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))), true);
    await page.focus('#input');
    assert.equal(await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', isComposing: true, bubbles: true, cancelable: true }))), true);
    for (const [theme, bold, italic] of [
      ['light', 'rgb(198, 106, 0)', 'rgb(113, 140, 0)'],
      ['dark', 'rgb(165, 180, 252)', 'rgb(94, 234, 212)'],
    ]) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme === 'dark' ? 'light' : 'dark' }]);
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      const styles = await page.evaluate(() => ['bold', 'italic', 'nested'].map(id => {
        const s = getComputedStyle(document.getElementById(id)); return { color: s.color, size: parseFloat(s.fontSize) };
      }));
      const combined = await page.$$eval('.combined', blocks => blocks.map(block => {
        const strong = block.querySelector('strong');
        return [strong, ...strong.querySelectorAll('em, strong')].map(e => ({ color: getComputedStyle(e).color, size: parseFloat(getComputedStyle(e).fontSize) }));
      }));
      for (const block of combined) {
        assert.ok(block.length > 0);
        for (const style of block) {
          assert.equal(style.color, bold);
          assert.ok(Math.abs(style.size - 14.56) < 0.001, JSON.stringify(style));
        }
      }
      assert.deepEqual(styles, [{ color: bold, size: 14.56 }, { color: italic, size: 14.28 }, { color: bold, size: 14.56 }]);
    }
  } finally { await browser.close(); }
});

// 고정 Git 응답으로 실제 코드 뷰를 열고 파일 전환·크기 조절·템플릿 열기를 측정한다.
const files = Array.from({ length: 40 }, (_, i) => ({
  path: `src/file${String(i).padStart(2, '0')}.ts`, status: 'modified', additions: 100, deletions: 0,
}));
const templates = { revision: 'bench', items: [{ id: 'review', name: '리뷰', text: '변경을 검토해주세요.' }] };

export async function codePanelResponse(req, url, thread) {
  if (req.method === 'GET') {
    if (url.pathname === '/api/tasks/t0/events') return { events: thread, more: false };
    if (url.pathname === '/api/tasks/t0/subagents') return [];
    if (url.pathname === '/api/prompt-templates') return templates;
  }
  if (req.method !== 'POST' || url.pathname !== '/api/code-view') return;
  let body = '';
  for await (const chunk of req) body += chunk;
  const { task_id, path, firstPreview, browseFiles, directory } = JSON.parse(body);
  if (task_id !== 't0' || (path !== undefined && !files.some(f => f.path === path))) return;
  if (browseFiles) {
    const root = '/benchmark';
    if (path) return { root, head: null, files: [], path, source: 'export default ' + JSON.stringify(path) };
    return directory === 'src'
      ? { root, head: null, files: files.map(({path}) => ({path, status: 'unchanged'})), folder: {path: 'src', directories: []} }
      : { root, head: null, files: [], folder: {path: '', directories: ['src']} };
  }
  const result = { root: '/benchmark', files, head: '1'.repeat(40) };
  if (!path && firstPreview !== true) return result;
  const previewPath = path ?? files[0].path;
  const lines = Array.from({ length: 100 }, (_, i) => `+const line${i} = "${previewPath}";`);
  const diff = ['@@ -0,0 +1,100 @@', ...lines].join('\n');
  if (path) return { ...result, path, diff };
  return { ...result, firstPreview: { path: previewPath, kind: 'tracked', diff, binary: false } };
}

export async function measureCodePanel(page, expectedThreadIds) {
  // 작은 스레드는 피드 캐시만으로 모든 글이 먼저 보일 수도 있어 기록 응답도 기다린다.
  const history = expectedThreadIds && page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/tasks/t0/events' && response.ok());
  await Promise.all([history, page.click('section[data-col="c0"] [data-post]')]);
  if (expectedThreadIds) {
    await page.waitForFunction(ids => {
      const posts = document.querySelectorAll('.thread-content > article[data-post]');
      return posts.length === ids.length && ids.every((id, index) => posts[index].dataset.post === String(id));
    }, { timeout: 60000 }, expectedThreadIds).catch(error => {
      throw new Error(`스레드 글 ${expectedThreadIds.length}개의 표시를 확인하지 못했습니다`, { cause: error });
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  }
  // 시작은 브라우저의 실제 입력 이벤트, 끝은 기대 DOM이 그려진 뒤 두 번째 rAF.
  async function measure(operation, action, expected) {
    await page.evaluate(({ operation, expected }) => {
      delete window.benchPanelTime;
      function ready() {
        if (operation === 'open')
          return !!document.querySelector('nav[aria-label="작업 폴더 파일"] [title="src"]');
        if (operation === 'resize') {
          const size = document.querySelector('.code-files').getBoundingClientRect()[expected.axis];
          return Math.abs(size - expected.size) < 2;
        }
        if (operation === 'templates')
          return document.querySelector('[aria-label="관리할 템플릿"] option[value="review"]')?.textContent === '리뷰';
        return document.querySelectorAll('.code-file').length === 40
          && document.querySelector('.code-file[aria-pressed=true]')?.title === expected
          && document.querySelectorAll('.code-line.add').length === 100
          && document.querySelector('[data-diff-row="100"]')?.textContent.includes(expected)
          && !!document.querySelector('.code-line.add .hljs-keyword');
      }
      function start(event) {
        function frame() {
          if (ready()) requestAnimationFrame(() => { window.benchPanelTime = performance.now() - event.timeStamp; });
          else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      }
      document.addEventListener(operation === 'resize' ? 'pointerdown' : 'click', start, { once: true, capture: true });
    }, { operation, expected });
    await action();
    await page.waitForFunction(() => Number.isFinite(window.benchPanelTime), { timeout: 10000 })
      .catch(error => { throw new Error(`코드 뷰 ${operation} 표시를 확인하지 못했습니다`, { cause: error }); });
    return page.evaluate(() => window.benchPanelTime);
  }
  const openMs = await measure('open', () => page.click('[aria-label="코드뷰"]'), files[0].path);
  await page.click('[aria-label="변경 기준"]');
  await page.locator('[data-source="working"]').click();
  await page.waitForSelector('.code-line.add .hljs-keyword');
  const fileMs = await measure('file', () => page.click(`.code-file[title="${files[1].path}"]`), files[1].path);
  const handle = await page.$('.code-file-divider');
  const { x, y, width, height } = await handle.boundingBox();
  const horizontal = await handle.evaluate(e => getComputedStyle(e).cursor === 'col-resize');
  const axis = horizontal ? 'width' : 'height';
  const before = await page.$eval('.code-files', (e, k) => e.getBoundingClientRect()[k], axis);
  await page.mouse.move(x + width / 2, y + height / 2);
  const resizeMs = await measure('resize', async () => {
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + (horizontal ? 40 : 0), y + height / 2 + (horizontal ? 0 : 40));
    await page.mouse.up();
  }, { axis, size: before + 40 });
  await page.click('.code-line.add .code-sign');
  await page.locator('[aria-label="코드 프롬프트 템플릿"]').click();
  await page.waitForSelector('[aria-label="템플릿 관리"]');
  const templatesMs = await measure('templates', () => page.click('[aria-label="템플릿 관리"]'));
  return { openMs, fileMs, resizeMs, templatesMs };
}

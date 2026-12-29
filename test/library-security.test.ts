import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-expect-error a plain script without types
import * as script from '../scripts/check-library-security.mjs';

const { check, npmPackages, report, rustPackages } = script;
const lib = (name: string, ecosystem = 'npm') => ({ ecosystem, name, version: '1.0.0', dev: false });
const detail = (id: string, name: string, more: object = {}, affected: object = {}, ecosystem = 'npm') =>
  ({ id, summary: `${id} summary`, affected: [{ package: { name, ecosystem }, ranges: [{ events: [{ introduced: '0' }, { fixed: '1.0.1' }] }], ...affected }], ...more });
/** Answers like the database: `results` for the batch, `details` by id. */
function fake(results: unknown, details: { id: string }[] = []) {
  const sent: any[] = [];
  const request = async (url: string, init: RequestInit) => {
    if (url.endsWith('/querybatch')) { sent.push(JSON.parse(String(init.body))); return Response.json({ results }); }
    const found = details.find(d => url.endsWith('/' + d.id));
    return found ? Response.json(found) : new Response('', { status: 404 });
  };
  return { sent, request };
}

test('the lock files give names and versions, and nothing else is sent', async () => {
  const npm = npmPackages(JSON.stringify({ packages: {
    '': { version: '9.9.9' }, web: { version: '0.0.0' }, 'node_modules/@agent-desk/web': { link: true, resolved: 'web' },
    'node_modules/a': { version: '1.0.0', resolved: 'https://example.invalid/a.tgz' }, 'node_modules/b/node_modules/@s/a': { version: '2.0.0', dev: true },
  } }));
  assert.deepEqual(npm.map((p: any) => [p.name, p.version, p.dev]), [['a', '1.0.0', false], ['@s/a', '2.0.0', true]]);
  const rust = rustPackages('[[package]]\nname = "own"\nversion = "0.1.0"\ndependencies = []\n\n[[package]]\nname = "url"\nversion = "2.5.8"\nsource = "registry+https://example.invalid"\n');
  assert.deepEqual(rust.map((p: any) => [p.name, p.version]), [['url', '2.5.8']]);
  const { sent, request } = fake([{}, {}, {}]);
  assert.deepEqual(await check([...npm, ...rust, npm[0]], request), { checked: 3, problems: [] });
  assert.deepEqual(sent, [{ queries: [
    { package: { ecosystem: 'npm', name: 'a' }, version: '1.0.0' }, { package: { ecosystem: 'npm', name: '@s/a' }, version: '2.0.0' },
    { package: { ecosystem: 'crates.io', name: 'url' }, version: '2.5.8' },
  ] }]);
});

test('one problem under two names is told once, and notices apart from vulnerabilities', async () => {
  const { request } = fake([{ vulns: [{ id: 'RUSTSEC-1' }, { id: 'GHSA-1' }] }, { vulns: [{ id: 'RUSTSEC-2' }] }, { vulns: [{ id: 'RUSTSEC-3' }, { id: 'GHSA-4' }] }], [
    detail('RUSTSEC-1', 'url', { aliases: ['CVE-1'] }, {}, 'crates.io'), detail('GHSA-1', 'url', { aliases: ['CVE-1'], database_specific: { severity: 'HIGH' } }, {}, 'crates.io'),
    detail('RUSTSEC-2', 'old', {}, { ranges: [], database_specific: { informational: 'unmaintained' } }, 'crates.io'),
    detail('RUSTSEC-3', 'glib', {}, { database_specific: { informational: 'unsound' } }, 'crates.io'), detail('GHSA-4', 'glib', { withdrawn: '2026-01-01T00:00:00Z' }, {}, 'crates.io'),
  ]);
  const result = await check([lib('url', 'crates.io'), lib('old', 'crates.io'), lib('glib', 'crates.io')], request);
  assert.deepEqual(result.problems.map((p: any) => [p.name, p.ids, p.notice, p.severity, p.fixed]), [
    ['glib', ['RUSTSEC-3'], false, 'unsound', ['1.0.1']], ['old', ['RUSTSEC-2'], true, 'unmaintained', []], ['url', ['RUSTSEC-1', 'GHSA-1'], false, 'HIGH', ['1.0.1']]]);
  assert.match(report(result), /취약점 2건\n- crates\.io glib[^]*\n\n관리 중단 등 알림 1건\n- crates\.io old/);
});

test('an incomplete answer fails instead of reading as nothing found', async () => {
  const one = [lib('a')];
  await assert.rejects(check(one, fake([]).request), /답이 0개/);
  await assert.rejects(check(one, fake(undefined).request), /답이 0개/);
  await assert.rejects(check(one, fake([null]).request), /읽을 수 없습니다/);
  await assert.rejects(check(one, fake([{ next_page_token: 'more' }]).request), /여러 쪽/);
  await assert.rejects(check(one, fake([{ vulns: [{ id: 'GHSA-1' }] }]).request), /404/);
  await assert.rejects(check(one, async () => new Response('', { status: 503 })), /503/);
  await assert.rejects(check(one, (_url: string, init: RequestInit) => new Promise((_done, fail) => init.signal!.addEventListener('abort', () => fail(init.signal!.reason))), 20), /timeout|timed out/i);
});

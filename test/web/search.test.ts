import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLibrarySearch, parseSearch, suggestSearch, taskSearchQuery } from '../../web/src/search.ts';
import { parseSearchQuery } from '../../shared/search-query.ts';
import type { Project, TaskView } from '../../web/src/types.ts';

const projects: Project[] = [{ id: 'p1', name: 'web', root_path: '/w', created_at: '' }, { id: 'p2', name: 'Hub', root_path: '/h', created_at: '' }];
const tasks = [{ id: 't1', project_id: 'p1', seq: 2 }] as TaskView[];

test('filters by #key:value (names case-blind, Korean labels too), the rest is the phrase', () => {
  assert.deepEqual(parseSearch('#project:hub #status:실행중 #kind:질문 빌드 실패', projects, tasks), {
    filter: { projectIds: ['p2'], statuses: ['running'], kinds: ['question'], query: '빌드 실패' }, unknown: [],
  });
  assert.deepEqual(parseSearch('#task:web#2', projects, tasks).filter, { taskIds: ['t1'] });
});

test('a filter naming nothing known is reported, not applied', () => {
  assert.deepEqual(parseSearch('#project:nope #status:x', projects, tasks), { filter: {}, unknown: ['#project:nope', '#status:x'] });
});

test('choosing a project recommendation resolves that exact project when names collide', () => {
  const sameNamed = [
    { id: 'local', name: 'demo', root_path: '/local/demo', created_at: '' },
    { id: 'remote', name: 'Demo', root_path: 'worker:~/my  repo', created_at: '' },
  ];
  const query = '#project:demo';
  const suggestions = suggestSearch(query, query.length, sameNamed, [])!.items;
  const remote = suggestions.find(item => item.key === 'remote')!;
  assert.equal(remote.workdir, sameNamed[1].root_path);
  assert.deepEqual(parseSearch(remote.insert, sameNamed, []), { filter: { projectIds: ['remote'] }, unknown: [] });

  sameNamed[0].root_path = sameNamed[1].root_path;
  const other = suggestSearch(query, query.length, sameNamed, [])!.items.find(item => item.key === 'remote')!;
  assert.deepEqual(parseSearch(other.insert, sameNamed, []).filter, { projectIds: ['remote'] });
  const overlapsId = { id: 'third', name: 'remote', root_path: '/third', created_at: '' };
  const all = [...sameNamed, overlapsId];
  assert.deepEqual(parseSearch('#project:remote', all, []).filter, { projectIds: ['third'] });
  assert.deepEqual(parseSearch(other.insert, all, []).filter, { projectIds: ['remote'] });
});

test('a thread search scopes a phrase to exactly its task, including quoted project names', () => {
  for (const name of ['web', 'my app', 'app "quoted"', 'app\\folder', 'app "quoted"\\folder']) {
    const project = { ...projects[0], name };
    const task = { id: 'target', project_id: project.id, project_name: name, seq: 7 } as TaskView;
    const others = [{ ...task, id: 'another', seq: 8 }, { ...task, id: 'other-project', project_id: 'p2' }];
    assert.deepEqual(parseSearch(taskSearchQuery(task) + '오래된 내용', [project, projects[1]], [task, ...others]), {
      filter: { taskIds: ['target'], query: '오래된 내용' }, unknown: [],
    });
  }
});

test('plain search text keeps literal backslashes while quoted values accept escaped quotes', () => {
  assert.equal(parseSearch('\\\\server\\folder', projects, tasks).filter.query, '\\\\server\\folder');
  // The quoted phrase reaches the text query whole, where it is one exact term.
  const quoted = parseSearch('"say \\"hello\\""', projects, tasks).filter.query!;
  assert.equal(quoted, '"say \\"hello\\""');
  assert.deepEqual(parseSearchQuery(quoted), [[{ mode: 'exact', text: 'say "hello"', negate: false }]]);
  // A negated phrase also stays whole: its spaces and a `#key:` inside it are text, not filters.
  const negated = parseSearch('!"a  b" !"x #status:done"', projects, tasks);
  assert.deepEqual(negated.unknown, []);
  assert.deepEqual(parseSearchQuery(negated.filter.query!), [
    [{ mode: 'exact', text: 'a  b', negate: true }], [{ mode: 'exact', text: 'x #status:done', negate: true }]]);
  // So does an anchored one.
  assert.deepEqual(parseSearchQuery(parseSearch('^"a  b"$ #kind:user', projects, tasks).filter.query!),
    [[{ mode: 'line', text: 'a  b', negate: false }]]);
});

test('archive filters use saved labels, OR within keys and AND across keys', () => {
  const saved = { project: 'Old App', projectId: 'deleted', seq: 3, title: '기록' };
  const { query, matches } = parseLibrarySearch('#프로젝트:"OLD APP" #p:다른 #작업:"old app#03" #t:기타#1 ^제목 !제외');
  assert.equal(query, '^제목 !제외');
  assert.ok(matches(saved));
  assert.ok(!matches({...saved, seq: 4}));
  assert.ok(!matches({...saved, project:'다른'}));
  assert.ok(!matches({...saved, project:'기타', seq:1}));
  assert.ok(parseLibrarySearch('#project-id:deleted').matches(saved));
  assert.ok(!parseLibrarySearch('#project:deleted').matches(saved));
  assert.ok(!parseLibrarySearch('#task:"Old App"').matches(saved));
  const literal = 'a#task:demo#3 "#project:x" !#p:s #kind:문서';
  assert.equal(parseLibrarySearch(literal).query, literal);
});

test('archive completions suggest only project and task, round-trip quoted labels without live tasks', () => {
  const saved = {project:'deleted "App" \\path', projectId:'x', seq: 3, title:'이전 작업'};
  const suggest = (word:string) => suggestSearch(word,word.length,[],[],[saved,saved]);
  assert.deepEqual(suggest('#')?.items.map(item=>item.key),['project','task']);
  assert.equal(suggest('#종류:'),null);
  assert.equal(suggest('#status:'),null);
  for(const key of ['#p:', '#프로젝트:', '#t:', '#작업:이전']) {
    const options=suggest(key)!.items;
    assert.equal(options.length,1);
    const parsed=parseLibrarySearch(options[0].insert);
    assert.equal(parsed.query,'');
    assert.ok(parsed.matches(saved));
    assert.ok(!parsed.matches({...saved,projectId:'other'}));
    assert.ok(parsed.matches({...saved,project:'renamed'}));
  }
});

test('동명 프로젝트의 보관 자료는 작업 번호까지 같아도 각각 선택한다', () => {
  const [a,b] = ['A','B'].map(projectId=>({projectId,project:'My App',seq:1,title:'작업 '+projectId}));
  const saved=[a,a,b];
  for(const word of ['#project:', '#task:', '#t:작업']) {
    const filtered='needle '+word;
    const onlyA=suggestSearch(filtered,filtered.length,[],[],[a])!.items[0];
    assert.deepEqual([a,b].filter(parseLibrarySearch(onlyA.insert).matches),[a]);
    const options=suggestSearch(word,word.length,[],[],saved)!.items;
    assert.equal(options.length,2);
    for(const [i,item] of options.entries()){
      const parsed=parseLibrarySearch(item.insert);
      assert.equal(parsed.query,'');
      assert.deepEqual([a,b].filter(parsed.matches),[[a,b][i]]);
    }
  }
  const one=suggestSearch('#t:B',4,[],[],saved)!.items[0];
  assert.deepEqual(saved.filter(parseLibrarySearch(one.insert).matches),[b]);
  assert.ok(!parseLibrarySearch(one.insert).matches({...b,seq:2}));
  assert.ok(parseLibrarySearch(one.insert+' #task:other#1').matches({...a,project:'other'}));
});

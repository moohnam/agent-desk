import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesSearch, parseSearchQuery } from '../../shared/search-query.ts';

const match = (query: string, text: string) => matchesSearch(parseSearchQuery(query), text);

test('terms follow fzf extended syntax with --exact: plain words as written, \' for fuzzy', () => {
  assert.deepEqual(parseSearchQuery("abc 'fuzzy ^pre suf$ ^line$ !not !'nf !^np !ns$ \"a phrase\"").map(group => group[0]), [
    { mode: 'exact', text: 'abc', negate: false },
    { mode: 'fuzzy', text: 'fuzzy', negate: false },
    { mode: 'prefix', text: 'pre', negate: false },
    { mode: 'suffix', text: 'suf', negate: false },
    { mode: 'line', text: 'line', negate: false },
    { mode: 'exact', text: 'not', negate: true },
    { mode: 'fuzzy', text: 'nf', negate: true },
    { mode: 'prefix', text: 'np', negate: true },
    { mode: 'suffix', text: 'ns', negate: true },
    { mode: 'exact', text: 'a phrase', negate: false },
  ]);
});

test('spaces and "&&" require every term; "|" and "||" bind their neighbours as alternatives, as in fzf', () => {
  assert.deepEqual(parseSearchQuery('a b | c || d && e').map(group => group.map(t => t.text)), [['a'], ['b', 'c', 'd'], ['e']]);
  assert.ok(match('build fail', 'the build did fail'));
  assert.ok(!match('build deploy', 'the build did fail'));
  assert.ok(match('deploy | fail', 'the build did fail'));
  assert.ok(match('deploy || fail', 'the build did fail'));
  assert.ok(match('build && fail', 'the build did fail'));
  assert.ok(!match('deploy or fail', 'the build did fail'), 'words are words: "or" is searched for');
  assert.ok(match('this or that', 'this or that'));
  // fzf's own example: starts with core and ends with go or rb.
  assert.ok(match('^core go$ | rb$', 'core/main.rb'));
  assert.ok(!match('^core go$ | rb$', 'foo.rb'));
});

test('quoted phrases stay whole after ! and empty quotes add nothing', () => {
  assert.deepEqual(parseSearchQuery('!"a b" ""'), [[{ mode: 'exact', text: 'a b', negate: true }]]);
  assert.ok(!match('!"build did"', 'the build did fail'));
  assert.ok(match('!"build fail"', 'the build did fail'));
  assert.ok(!match('"" zz', 'the build did fail'), 'an empty phrase does not make every post match');
  for (const skipped of ['""', '!', '^', "'", '^$'])
    assert.deepEqual(parseSearchQuery(`a | ${skipped} b`).map(group => group.map(t => t.text)), [['a', 'b']], `a | ${skipped} b, as in fzf`);
  assert.deepEqual(parseSearchQuery("'ab$ !'x$"), [[{ mode: 'fuzzy', text: 'ab', negate: false }], [{ mode: 'fuzzy', text: 'x', negate: true }]],
    "as in fzf, ' drops an end anchor");
  for (const typing of ['"', '!"', '^"', '""', '!', "'", '^', '!^', "!'", '^$', '!^$', "'$"])
    assert.deepEqual(parseSearchQuery(typing), [], `${typing} while typing adds nothing, as in fzf`);
  assert.deepEqual(parseSearchQuery('$ !$'), [[{ mode: 'exact', text: '$', negate: false }], [{ mode: 'exact', text: '$', negate: true }]],
    'a lone $ is text in fzf too');
});

test('a quoted phrase takes line anchors', () => {
  assert.deepEqual(parseSearchQuery('^"배포 실패"$ ^"a b" "a b"$ !^"x y"').map(group => group[0]), [
    { mode: 'line', text: '배포 실패', negate: false },
    { mode: 'prefix', text: 'a b', negate: false },
    { mode: 'suffix', text: 'a b', negate: false },
    { mode: 'prefix', text: 'x y', negate: true },
  ]);
  assert.ok(match('^"배포 실패"$', '요약\n  배포 실패 '));
  assert.ok(!match('^"배포 실패"$', '배포 실패했습니다'));
  assert.ok(match('^"배포 실패"', '배포 실패했습니다'));
  assert.ok(match('"a$"', 'cost a$ b'), 'a $ inside the quotes is text');
  assert.ok(match('^" a"', 'x\n a b'), 'a leading space in the term keeps the line\'s own');
  assert.ok(!match('^" a"', 'x\na b'));
  assert.ok(match('"a "$', 'xa '), 'so does a trailing one');
  assert.ok(match('^"a b "$', 'a b '));
  assert.ok(match('"a\\"$', 'say a"$ here'), 'an escaped quote does not close the phrase: this finds a"$ anywhere');
});

test('a plain word is found as written; fuzzy letters stay in order within one line, ignoring case', () => {
  assert.ok(!match('bdf', 'Build Did Fail'), 'no fuzzy without \'');
  assert.ok(match('DID', 'Build Did Fail'));
  assert.ok(match("'bdf", 'Build Did Fail'));
  assert.ok(!match("'fdb", 'build did fail'));
  assert.ok(!match("'bf", 'build\nfail'), 'letters split across lines do not match');
  assert.ok(!match("!'bdf", 'Build Did Fail'), "as in fzf, !' excludes a fuzzy match");
  assert.ok(match("!'bdf", 'build\ndid fail'));
  assert.ok(match("'배실", '배포가 실패했습니다'));
});

test('anchors apply per line, negation excludes, quotes are literal', () => {
  const text = '요약\n배포가 실패했습니다  \n- 원인: 권한';
  assert.ok(match('^배포', text));
  assert.ok(match('실패했습니다$', text), 'trailing spaces do not hide a suffix');
  assert.ok(match('^요약$', text));
  assert.ok(!match('^원인', text), 'a line prefix is not a word inside the line');
  assert.ok(!match('!권한', text));
  assert.ok(match('!롤백', text));
  assert.ok(match('"^요약"', '문서 ^요약 기호'), 'a quoted phrase has no anchors');
  assert.ok(match("'^요약", '문서 ^요약 기호'), "after ' the rest is fuzzy letters, ^ included");
  assert.ok(match('^원인', '요약\n  원인: 권한'), 'indentation does not hide a line prefix, as in fzf');
  assert.ok(match('^원인:$', '요약\n  원인:  '), 'nor a whole line');
});

test('lone operators and symbols search for what was typed', () => {
  assert.ok(match('||', 'a || b'));
  assert.ok(!match('&&', 'a and b'));
  assert.ok(match('"^"', 'a ^ b') && !match('"^"', 'a b'), 'a quoted operator is text');
  assert.ok(match('100\\$', 'cost 100$ total'), 'an escaped dollar is not an anchor');
  assert.ok(match('', 'anything'));
});

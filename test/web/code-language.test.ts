import {test} from 'node:test';
import assert from 'node:assert/strict';
import {language} from '../../web/src/codeLanguage.ts';

test('C++ 헤더와 소스의 확장자는 모두 C++로 강조한다',()=>{
  for(const name of ['a.cpp','a.hpp','a.cc','a.hh','a.cxx','a.hxx'])assert.equal(language(name),'cpp',name);
  assert.equal(language('a.h'),'c');
  assert.equal(language('a.constructor'),undefined);
});

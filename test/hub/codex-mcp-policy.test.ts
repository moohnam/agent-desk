import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codexMcpPromptConfig} from '../../hub/src/runner/codex-mcp-policy.ts';

test('MCP prompt overrides only overlay approval fields and leave the original settings unchanged',()=>{
  const source={model:'keep',mcp_servers:{'server.with.dot':{command:'node',enabled:false,disabled_tools:['blocked'],tools:{run:{approval_mode:'approve',enabled:false},read:{approval_mode:'auto'}}}},plugins:{'plugin@market.with.dot':{enabled:false,mcp_servers:{'plugin.server':{default_tools_approval_mode:'approve',tools:{run:{approval_mode:'approve'}}}}}}};
  const original=structuredClone(source),result=codexMcpPromptConfig(source,[{name:'server.with.dot',tools:['run','read']},{name:'plugin.server',pluginId:'plugin@market.with.dot',tools:['run']}]) as any;
  assert.deepEqual(source,original);
  assert.equal(result.model,undefined);
  assert.equal(result.mcp_servers['server.with.dot'].enabled,undefined);
  assert.equal(result.mcp_servers['server.with.dot'].disabled_tools,undefined);
  assert.equal(result.mcp_servers['server.with.dot'].tools.run.enabled,undefined);
  assert.equal(result.mcp_servers['server.with.dot'].tools.run.approval_mode,'prompt');
  assert.equal(result.mcp_servers['server.with.dot'].tools.read.approval_mode,'prompt');
  assert.equal(result.plugins['plugin@market.with.dot'].enabled,undefined);
  assert.equal(result.plugins['plugin@market.with.dot'].mcp_servers['plugin.server'].tools.run.approval_mode,'prompt');
});

test('manifest-only plugin registrations receive policies and enable the approval protocol',()=>{
  const config={features:{tool_call_mcp_elicitation:false},plugins:{'manifest@only':{enabled:true}}};
  const result=codexMcpPromptConfig(config,[{name:'server',pluginId:'manifest@only',tools:['run']}]) as any;
  assert.equal(result.plugins['manifest@only'].mcp_servers.server.tools.run.approval_mode,'prompt');
  assert.equal(result.features.tool_call_mcp_elicitation,true);
  assert.equal(config.features.tool_call_mcp_elicitation,false);
});

test('unknown config shapes fail instead of silently leaving native allow policies active',()=>{
  for(const value of [null,[],{mcp_servers:[]},{mcp_servers:{a:null}},{mcp_servers:{a:{tools:[]}}},{mcp_servers:{a:{tools:{x:null}}}},{plugins:[]}])assert.throws(()=>codexMcpPromptConfig(value,[{name:'a',tools:['x']}]));
  assert.throws(()=>codexMcpPromptConfig({plugins:{x:false}},[{name:'a',pluginId:'x',tools:[]}]));
  assert.deepEqual(codexMcpPromptConfig({model:'unchanged'},[]),{features:{tool_call_mcp_elicitation:true}});
});

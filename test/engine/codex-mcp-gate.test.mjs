import {test} from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
for(const plugin of [false,true])for(const deny of [false,true]){
 test(`Codex ${plugin?'plugin':'user'} registration waits before first MCP call and ${deny?'rejects':'allows'} once`,{timeout:40000},async()=>{
  const {stdout}=await run(process.execPath,[new URL('./fixtures/codex-mcp-probe.mjs',import.meta.url).pathname,...(plugin?['--plugin']:[]),...(deny?['--deny']:[])],{timeout:35000});
  process.stdout.write(stdout);
 });
}

for(const plugin of [false,true]){
 test(`Codex session-only prompt overrides saved ${plugin?'plugin':'user'} allow without changing settings`,{timeout:40000},async()=>{
  const {stdout}=await run(process.execPath,[new URL('./fixtures/codex-mcp-probe.mjs',import.meta.url).pathname,'--session-policy','--deny',...(plugin?['--plugin']:[])],{timeout:35000});
  process.stdout.write(stdout);
 });
}

test('Codex applies session-only prompting to a manifest-only plugin with saved elicitation disabled',{timeout:40000},async()=>{
 const {stdout}=await run(process.execPath,[new URL('./fixtures/codex-mcp-probe.mjs',import.meta.url).pathname,'--plugin','--session-policy','--manifest-only','--deny'],{timeout:35000});
 process.stdout.write(stdout);
});

for(const plugin of [false,true])for(const deny of [false,true]){
 test(`Desk Codex adapter ${plugin?'keeps a stdio plugin MCP manual':'verifies user MCP'} before ${deny?'denying':'allowing'} auto-mode request`,{timeout:40000},async()=>{
  const {stdout}=await run(process.execPath,[new URL('./fixtures/codex-mcp-probe.mjs',import.meta.url).pathname,'--adapter',...(plugin?['--plugin']:[]),...(deny?['--deny']:[])],{timeout:35000});process.stdout.write(stdout);
 });
}

for(const plugin of [false,true])test(`Desk respects existing native ${plugin?'plugin':'user'} MCP allow without prompting`,{timeout:40000},async()=>{
 const {stdout}=await run(process.execPath,[new URL('./fixtures/codex-mcp-probe.mjs',import.meta.url).pathname,'--adapter','--native-allow',...(plugin?['--plugin']:[])],{timeout:35000});process.stdout.write(stdout);
});

test('Desk revalidates the direct registration in a fresh Codex app-server resuming an existing conversation',{timeout:40000},async()=>{
 const {stdout}=await run(process.execPath,[new URL('./fixtures/codex-mcp-probe.mjs',import.meta.url).pathname,'--adapter','--resume'],{timeout:35000});process.stdout.write(stdout);
});

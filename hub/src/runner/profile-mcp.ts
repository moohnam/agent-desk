import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import type {McpServerConfig} from '@anthropic-ai/claude-agent-sdk';
import {parse,type ParseError} from 'jsonc-parser';

const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
function read(path:string):Record<string,unknown> {
  try {
    const errors:ParseError[]=[];
    const value:unknown=parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''),errors,{allowTrailingComma:true});
    if(errors.length||!object(value))throw Error('invalid');
    return value;
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {};
    throw Error('공유 MCP 설정을 읽지 못했습니다. Claude 설정 파일 형식을 확인해 주세요');
  }
}

/** Inherit user registrations in memory; the profile's login/config files remain untouched. */
export function profileMcpServers(profile:string,cwd:string,env:NodeJS.ProcessEnv=process.env,home=homedir()):Record<string,McpServerConfig> {
  const original=env.CLAUDE_CONFIG_DIR?join(env.CLAUDE_CONFIG_DIR,'.claude.json'):join(home,'.claude.json');
  if(resolve(original)===resolve(profile,'.claude.json'))return {};
  const shared=read(original), own=read(join(profile,'.claude.json'));
  const servers=shared.mcpServers;
  if(servers===undefined)return {};
  if(!object(servers))throw Error('공유 MCP 연결 목록 형식을 확인해 주세요');
  const reserved=new Set(['agent-desk-runtime','agent-desk-connections']);
  const exclude=(config:Record<string,unknown>,definitions=false)=>{
    if(definitions&&object(config.mcpServers))for(const name of Object.keys(config.mcpServers))reserved.add(name);
    for(const key of ['disabledMcpServers','disabledMcpjsonServers'])
      if(Array.isArray(config[key]))for(const name of config[key])if(typeof name==='string')reserved.add(name);
  };
  exclude(shared);exclude(own,true);
  exclude(read(join(env.CLAUDE_CONFIG_DIR||join(home,'.claude'),'settings.json')));
  exclude(read(join(profile,'settings.json')));
  for(const config of [shared,own]){
    const projects=config.projects;
    const local=object(projects)?projects[resolve(cwd)]:undefined;
    if(object(local))exclude(local,true);
  }
  exclude(read(join(cwd,'.claude','settings.json')));
  exclude(read(join(cwd,'.claude','settings.local.json')));
  // Do not promote project/local definitions into SDK overrides: native trust and precedence apply.
  for(let dir=resolve(cwd);;dir=dirname(dir)){
    exclude(read(join(dir,'.mcp.json')),true);
    if(dirname(dir)===dir)break;
  }
  return Object.fromEntries(Object.entries(servers).filter(([name])=>!reserved.has(name)).map(([name,config])=>{
    if(!object(config)||!((config.type===undefined||config.type==='stdio')&&typeof config.command==='string'||
      (config.type==='http'||config.type==='sse')&&typeof config.url==='string'))
      throw Error('공유 MCP 연결 형식을 확인해 주세요');
    return [name,config as McpServerConfig];
  }));
}

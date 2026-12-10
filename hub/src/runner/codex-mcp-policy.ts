type Settings=Record<string,unknown>;
const object=(value:unknown):value is Settings=>!!value&&typeof value==='object'&&!Array.isArray(value);
export interface CodexMcpPolicyRegistration {name:string;pluginId?:string|null;tools:string[]}

/** Policy-only thread/start, resume and fork overrides; never persist user settings.
 * Supply the verified registration inventory for this same config/engine instance.
 * Plugin manifests may register servers with no policy table in config/read.
 * New registrations/reloads require a new inventory before model execution. */
export function codexMcpPromptConfig(config:unknown,registered:CodexMcpPolicyRegistration[]):Settings {
  if(!object(config)||!Array.isArray(registered))throw Error('Codex 실행 설정을 확인하지 못했습니다');
  const table=(value:unknown):Settings=>{
    if(value===undefined)return {};
    if(!object(value))throw Error('Codex MCP 설정 형식을 확인하지 못했습니다');
    return value;
  };
  const originalServers=table(config.mcp_servers),originalPlugins=table(config.plugins);
  const servers:Settings=Object.create(null),plugins:Settings=Object.create(null);
  for(const entry of registered){
    if(!entry||typeof entry.name!=='string'||!entry.name||!Array.isArray(entry.tools)||entry.tools.some(t=>typeof t!=='string'||!t)||entry.pluginId!=null&&(typeof entry.pluginId!=='string'||!entry.pluginId))throw Error('Codex MCP 등록 목록을 확인하지 못했습니다');
    const plugin=entry.pluginId?table(originalPlugins[entry.pluginId]):undefined;
    const server=table((plugin?table(plugin.mcp_servers):originalServers)[entry.name]);
    const originalTools=table(server.tools),tools:Settings=Object.create(null);
    for(const name of new Set([...Object.keys(originalTools),...entry.tools])){
      table(originalTools[name]);
      tools[name]={approval_mode:'prompt'};
    }
    // Deep-merged tables preserve disabled tools and transport settings. Never
    // round-trip config/read nulls or credentials through TOML overrides.
    const policy={default_tools_approval_mode:'prompt',tools};
    if(entry.pluginId){
      const target=(plugins[entry.pluginId]??={mcp_servers:Object.create(null)}) as {mcp_servers:Settings};
      target.mcp_servers[entry.name]=policy;
    }else servers[entry.name]=policy;
  }
  return {features:{tool_call_mcp_elicitation:true},...(Object.keys(servers).length?{mcp_servers:servers}:{}),...(Object.keys(plugins).length?{plugins}:{})};
}

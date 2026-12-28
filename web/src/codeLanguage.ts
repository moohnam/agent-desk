const languages: Record<string,string> = {ts:'typescript',tsx:'typescript',js:'javascript',jsx:'javascript',py:'python',rb:'ruby',rs:'rust',go:'go',sh:'bash',yml:'yaml',yaml:'yaml',json:'json',css:'css',html:'xml',md:'markdown',sql:'sql',c:'c',h:'c',cpp:'cpp',hpp:'cpp',cc:'cpp',hh:'cpp',cxx:'cpp',hxx:'cpp',java:'java'};
/** The highlight.js language of a file, by its extension. */
export function language(path: string) {
  const extension = path.split('.').at(-1) ?? '';
  return Object.hasOwn(languages, extension) ? languages[extension] : undefined;
}

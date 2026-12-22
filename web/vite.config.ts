import { fileURLToPath } from 'node:url';
import { configuredPort, deskPortDefaults } from '../hub/src/ports.ts';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

// PDF.js auxiliary data and license notices stay local in dev and production.
// Requests are exact lookups in this inventory, never arbitrary filesystem paths.
const pdfRoot=dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const pdfAssets=new Map<string,Buffer>();
for(const directory of ['cmaps','standard_fonts','wasm'])
  for(const name of readdirSync(join(pdfRoot,directory)))pdfAssets.set(`pdfjs/${directory}/${name}`,readFileSync(join(pdfRoot,directory,name)));
for(const name of ['LICENSE','NOTICE'])if(existsSync(join(pdfRoot,name)))pdfAssets.set(`pdfjs/${name}`,readFileSync(join(pdfRoot,name)));
const pdfAssetsPlugin=()=>({
  name:'desk-pdf-assets',
  buildStart(this:{emitFile:(asset:{type:'asset';fileName:string;source:Buffer})=>unknown}){
    for(const [fileName,source] of pdfAssets)this.emitFile({type:'asset',fileName,source});
  },
  configureServer(server:import('vite').ViteDevServer){server.middlewares.use((req,res,next)=>{
    const path=req.url?.split('?')[0].replace(/^\//,''),body=path&&pdfAssets.get(path);
    if(!body)return next();
    res.setHeader('content-type',path.endsWith('.wasm')?'application/wasm':'application/octet-stream');res.end(body);
  });},
});

const localDb = process.env.AGENT_DESK_DB ?? fileURLToPath(new URL('../data/agent-desk.db', import.meta.url));
const hubPort = configuredPort(process.env.PORT, deskPortDefaults(localDb, process.env, fileURLToPath(new URL('../hub/', import.meta.url))).hub);

export default defineConfig({
  plugins: [react(),pdfAssetsPlugin()],
  build: { rolldownOptions: { input: { app: 'index.html', collaboration: 'collaboration.html', mermaid: 'mermaid-renderer.html' } } },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/api': `http://127.0.0.1:${hubPort}`, '/_preview': `http://127.0.0.1:${hubPort}` },
  },
});

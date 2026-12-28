#!/usr/bin/env node
// Runs `node --test` away from this machine's own Agent Desk: node test/run.mjs [--engines] <files and options>
//
// A session started by Agent Desk inherits the paths, ports and logins of the desk in use, and a test would read or
// write them. So the tests get a new environment with only the names below, an empty home and data folder, and a PATH
// without the installed engines, as in CI. `--engines` keeps the PATH for the tests that run a real CLI.
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join} from 'node:path';

const KEEP=/^(CI|USER|LOGNAME|SHELL|LANG|LC_\w+|TERM|TZ|TMPDIR|NO_COLOR|FORCE_COLOR|CHROME_BIN|DESK_WORKSPACE_IMAGE|DESK_CONFIRM_NATIVE|SHARED_(SHOTS|SEED|FUZZ)|\w+_SCREENSHOTS?)$/;
const args=process.argv.slice(2),engines=args[0]==='--engines';
if(engines)args.shift();
if(!args.length){console.error('사용법: node test/run.mjs [--engines] <시험 파일이나 패턴>');process.exit(2);}

const root=mkdtempSync(join(tmpdir(),'desk-test-')),home=join(root,'home'),data=join(root,'data'),bin=join(root,'bin');
for(const path of [home,data,bin])mkdirSync(path);
symlinkSync(process.execPath,join(bin,'node'));
for(const name of ['npm','npx']){const path=join(dirname(process.execPath),name);if(existsSync(path))symlinkSync(path,join(bin,name));}
// The macOS keychain belongs to the user, not to HOME: 44 is "no such item".
if(process.platform==='darwin')writeFileSync(join(bin,'security'),'#!/bin/sh\nexit 44\n',{mode:0o755});

const env={
  ...Object.fromEntries(Object.entries(process.env).filter(([name])=>KEEP.test(name))),
  PATH:[bin,...engines?[process.env.PATH]:['/usr/bin','/bin','/usr/sbin','/sbin']].join(delimiter),
  HOME:home,AGENT_DESK_DB:join(data,'agent-desk.db'),
  // Starting a hub or a runner asks the Claude bundled with the SDK for its models. It has no login here.
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
};
// Node ignores an option after the first file, which is where `npm run test:browser -- --test-shard=1/2` puts it.
const option=arg=>/^--[\w-]+=/.test(arg);
const child=spawn(process.execPath,['--test',...args.filter(option),...args.filter(arg=>!option(arg))],{env,stdio:'inherit'});
for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>child.kill(signal));
child.on('error',error=>{console.error(error);process.exitCode=1;});
child.on('close',code=>{
  process.exitCode=code??1;
  try{rmSync(root,{recursive:true,force:true,maxRetries:3});}catch(error){console.error(`시험 폴더를 지우지 못했습니다: ${root} (${error.code})`);}
});

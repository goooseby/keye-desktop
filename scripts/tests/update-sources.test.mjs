import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const js = ts.transpileModule(fs.readFileSync('src/desktop.ts','utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;

function setup({offline=false, failDownload=false, backup='1.0.0'}={}) {
  const events=[];
  class Update {
    constructor(data){ Object.assign(this,data); }
    async download(){
      events.push('download '+this.github);
      if(!this.github && failDownload) throw Error('offline');
    }
    async close(){ events.push('close '+this.github); }
    async install(){ events.push('install '+this.github); }
  }
  async function invoke(command,{github}){
    if(command==='request') return true;
    assert.equal(command,'check_release');
    events.push('check '+github);
    if(!github && offline) throw Error('offline');
    return {version:github?backup:'1.0.0',rawJson:{}};
  }
  const api={};
  new Function('exports','require',js)(api,()=>({invoke,Update}));
  return {run:api.desktopCommand,events};
}

test('website handles check and download without GitHub',async()=>{
  const {run,events}=setup();
  await run('checkUpdate'); await run('downloadUpdate');
  assert.deepEqual(events,['check false','download false']);
});
test('website check failure switches to GitHub',async()=>{
  const {run,events}=setup({offline:true});
  await run('checkUpdate'); await run('downloadUpdate');
  assert.deepEqual(events,['check false','check true','download true']);
});
test('website download failure installs only the same release from GitHub',async()=>{
  const {run,events}=setup({failDownload:true});
  await run('checkUpdate'); await run('downloadUpdate'); await run('installUpdate');
  assert.deepEqual(events,['check false','download false','check true','download true','close false','install true']);
});
test('different GitHub version cannot replace the selected version',async()=>{
  const {run,events}=setup({failDownload:true,backup:'1.1.0'});
  await run('checkUpdate');
  await assert.rejects(run('downloadUpdate'));
  await assert.rejects(run('installUpdate'));
  assert.deepEqual(events,['check false','download false','check true','close true']);
});

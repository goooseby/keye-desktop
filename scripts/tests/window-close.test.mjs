import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Run the actual Tauri entry with a window double, including its async listener.
async function fixture() {
  let listener,prepare=async()=>true,starts=0;
  const errors=[];
  const appWindow={onCloseRequested:async callback=>{listener=callback;}};
  const window={prepareWorkbenchClose:()=>prepare(),startWorkbench:async()=>{starts++;}};
  const source=fs.readFileSync(new URL('../../src/workbench.ts',import.meta.url),'utf8');
  const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const modules={
    '@tauri-apps/api/core':{isTauri:()=>true},
    '@tauri-apps/api/event':{listen(){}},
    '@tauri-apps/api/window':{getCurrentWindow:()=>appWindow},
    './desktop':{desktopCommand(){}},
  };
  await vm.runInNewContext(`(async()=>{${compiled}\n})()`,{
    exports:{},require:name=>{assert.ok(name in modules,name);return modules[name];},window,
    console:{error:(...args)=>errors.push(args)},
  });
  assert.equal(starts,1);
  const request=async()=>{
    const event={prevented:false,preventDefault(){this.prevented=true;}};
    await listener(event);return event.prevented;
  };
  return {request,errors,prepare:callback=>{prepare=callback;}};
}

test('a saved workspace hands close back to Tauri without preventing it',async()=>{
  const f=await fixture();assert.equal(await f.request(),false);
});

test('unsaved work blocks close and a later request can succeed',async()=>{
  const f=await fixture();f.prepare(async()=>false);assert.equal(await f.request(),true);
  f.prepare(async()=>true);assert.equal(await f.request(),false);
});

test('repeated close requests do not start concurrent save checks',async()=>{
  const f=await fixture();let resolve,calls=0;
  f.prepare(()=>{calls++;return new Promise(done=>{resolve=done;});});
  const first=f.request();assert.equal(await f.request(),true);assert.equal(calls,1);
  resolve(true);assert.equal(await first,false);
  f.prepare(async()=>true);assert.equal(await f.request(),false);
});

test('a failed save check keeps the window open and releases the close guard',async()=>{
  const f=await fixture();f.prepare(async()=>{throw Error('save failed');});
  assert.equal(await f.request(),true);assert.equal(f.errors.length,1);
  f.prepare(async()=>true);assert.equal(await f.request(),false);
});

test('the main window can request close and complete native destruction',()=>{
  const capability=JSON.parse(fs.readFileSync(new URL('../../src-tauri/capabilities/default.json',import.meta.url),'utf8'));
  assert.ok(capability.windows.includes('main'));
  for(const permission of ['core:window:allow-close','core:window:allow-destroy'])assert.ok(capability.permissions.includes(permission),permission);
});

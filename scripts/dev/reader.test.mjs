// Run against a new workbench-fixture.py library on WebView2 port 9224.
import fs from 'node:fs';
import assert from 'node:assert/strict';
process.env.KEYE_DEBUG_PORT='9224';
const {evaluate,screenshot}=await import('./cdp.mjs');
const target=(await(await fetch('http://127.0.0.1:9224/json/list')).json()).find(t=>t.type==='page');
const ws=new WebSocket(target.webSocketDebuggerUrl);
await new Promise(resolve=>ws.onopen=resolve);
let sequence=0;const pending=new Map(),errors=[],checks=[];
ws.onmessage=event=>{const m=JSON.parse(event.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}};
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,m=>m.error?reject(Error(JSON.stringify(m.error))):resolve(m.result));ws.send(JSON.stringify({id,method,params}));});
const run=code=>evaluate(`(async()=>{${code}})()`);
const read=code=>evaluate(`(async()=>JSON.stringify(${code}))()`);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function check(name,code){assert.equal(await read(`!!(${code})`),true,name);checks.push(name);}
async function click(selector){const box=await read(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);await send('Input.dispatchMouseEvent',{type:'mousePressed',...box,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',...box,button:'left',clickCount:1});}
async function draw(x,y,x2,y2){
  const box=await read(`(()=>{const r=document.querySelector('.reader-annotations').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height}})()`);
  const point=(a,b)=>({x:box.x+a*box.w,y:box.y+b*box.h});
  await send('Input.dispatchMouseEvent',{type:'mousePressed',...point(x,y),button:'left',buttons:1,clickCount:1});
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point(x2,y2),button:'left',buttons:1});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',...point(x2,y2),button:'left',clickCount:1});
}
async function key(key,modifiers=0){await send('Input.dispatchKeyEvent',{type:'keyDown',key,modifiers});await send('Input.dispatchKeyEvent',{type:'keyUp',key,modifiers});}
try{
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1100,height:740,deviceScaleFactor:1,mobile:false});
  await check('isolated QA library',`WorkbenchBusiness.snapshot.settings.libraryDir.includes('workbench-qa-')`);
  await run(`Reader.finishText();await Reader.flush();const snapshot=await window.__TAURI_INTERNALS__.invoke('request',{command:'snapshot',data:{}});for(const f of snapshot.materials)for(const [page,value] of Object.entries(f.annotations||{}))await window.__TAURI_INTERNALS__.invoke('request',{command:'pageAnnotations',data:{id:f.id,page:Number(page),revision:value.revision,items:[]}});return JSON.stringify(true)`);
  await send('Page.reload');await wait(700);
  await run(`closeViewer();openFile(files.find(f=>!f.deleted).id);selectPage(1);showViewer();return JSON.stringify(true)`);await wait(400);
  await check('reading title uses a narrow strip and tools remain compact',`document.querySelector('.reader-title').textContent===currentFile().title&&document.querySelector('.reader-titlebar').getBoundingClientRect().height===24&&document.querySelector('.reader-toolbar').clientHeight<=38&&[...document.querySelectorAll('.reader-toolbar button')].every(b=>b.getBoundingClientRect().height<=26)`);
  await check('reading surface follows the workbench light theme',`getComputedStyle(document.querySelector('.reader-stage')).backgroundColor===getComputedStyle(document.documentElement).backgroundColor`);
  await check('clean contextual tools',`document.querySelector('.reader-options').hidden`);
  await check('annotation and page tools stay below the fitted page',`(()=>{const dock=document.querySelector('.reader-toolbar').getBoundingClientRect(),page=document.querySelector('.reader-stage .page-surface').getBoundingClientRect(),paging=document.querySelector('.reader-paging').getBoundingClientRect();return dock.width<490&&dock.top>=page.bottom&&Math.abs(dock.x+dock.width/2-paging.x-paging.width/2)<2})()`);
  await run(`notify('检查阅读提示位置','success');return JSON.stringify(true)`);
  await check('notifications do not cover annotation tools',`(()=>{const n=document.querySelector('#notification').getBoundingClientRect(),dock=document.querySelector('.reader-toolbar').getBoundingClientRect();return n.bottom<dock.top})()`);
  await click('[data-reader="shapes"]');
  await check('shape settings only on demand',`!document.querySelector('.reader-options').hidden&&!!document.querySelector('[data-reader-style="width"]')&&!document.querySelector('[data-reader-style="font"]')`);
  await check('shape properties are one compact row',`document.querySelector('.reader-options').getBoundingClientRect().height<=38&&document.querySelector('.reader-options').getBoundingClientRect().width<=270&&[...document.querySelectorAll('.reader-shape-choices button')].every(b=>b.getBoundingClientRect().height<=24)`);
  await click('[data-reader="shape-arrow"]');await draw(.15,.27,.38,.4);
  await check('properties dismiss when drawing starts',`document.querySelector('.reader-options').hidden`);
  await click('[data-reader="shapes"]');await click('[data-reader="shape-rect"]');await draw(.45,.3,.73,.55);
  await click('[data-reader="shapes"]');await click('[data-reader="shape-ellipse"]');await draw(.28,.62,.5,.84);
  await check('three drag-drawn shapes',`document.querySelectorAll('[data-annotation]').length===3`);
  await click('[data-reader="undo"]');await check('undo annotation',`document.querySelectorAll('[data-annotation]').length===2`);
  await click('[data-reader="redo"]');await check('redo annotation',`document.querySelectorAll('[data-annotation]').length===3`);
  await click('[data-reader="text"]');
  await check('text options replace shape options',`!!document.querySelector('[data-reader-style="font"]')&&!document.querySelector('[data-reader-style="width"]')&&!document.querySelector('.reader-shape-choices')`);
  await draw(.56,.68,.56,.68);
  await send('Input.insertText',{text:'这一页的核心结论\n需要联系前一页理解'});
  await key('Enter',2);await wait(200);
  await check('multiline Chinese text',`[...document.querySelectorAll('.reader-annotations text')].some(t=>t.textContent.includes('核心结论')&&t.querySelectorAll('tspan').length===2)`);
  await click('[data-reader="select"]');await draw(.6,.7,.65,.75);
  await check('selection supports moving',`document.querySelector('.reader-annotations g.selected')!==null`);
  await click('[data-reader="text"]');
  await run(`const c=document.querySelector('[data-reader-style="color"]');c.value='#315fba';c.dispatchEvent(new Event('change',{bubbles:true}));const f=document.querySelector('[data-reader-style="font"]');f.value='32';f.dispatchEvent(new Event('change',{bubbles:true}));return JSON.stringify(true)`);
  await check('selected text style updated',`document.querySelector('.reader-annotations g.selected text')?.getAttribute('font-size')==='32'&&document.querySelector('.reader-annotations g.selected text')?.getAttribute('fill')==='#315fba'`);
  await click('[data-reader="dismiss"]');
  await screenshot('.build/workbench-review/reader-1100.png');
  await run(`await Reader.flush();return JSON.stringify(true)`);
  await check('annotations persisted to actual library',`(await window.__TAURI_INTERNALS__.invoke('request',{command:'snapshot',data:{}})).materials.find(f=>f.id===ui.openFile).annotations['1'].items.length===4`);
  await click('[data-reader="visibility"]');await check('annotations can be hidden',`document.querySelector('.reader-annotations').classList.contains('annotations-hidden')`);await click('[data-reader="visibility"]');
  await click('[data-reader="zoom-in"]');await check('zoom changes reading surface',`document.querySelector('.reader-zoom-value').textContent==='125%'`);await click('[data-reader="fit"]');
  await click('[data-reader-page="2"]');await check('page annotations are independent',`ui.current===2&&document.querySelectorAll('[data-annotation]').length===0`);
  await click('[data-reader="text"]');await draw(.3,.3,.3,.3);await send('Input.insertText',{text:'翻页自动提交的文字'});
  await click('[data-reader-page="1"]');
  await check('original page annotations restored',`document.querySelectorAll('[data-annotation]').length===4`);
  await click('[data-reader-page="2"]');await check('pending text committed on page change',`document.querySelector('.reader-annotations text')?.textContent==='翻页自动提交的文字'`);
  await click('[data-reader="text"]');await draw(.6,.6,.6,.6);await send('Input.insertText',{text:'取消的文字'});await key('Escape');
  await check('cancel text without changing stored annotations',`!document.querySelector('.reader-text-editor')&&document.querySelectorAll('[data-annotation]').length===1`);
  await run(`selectPage(1);await Reader.flush();return JSON.stringify(true)`);
  // Crop is still non-destructive and keeps annotation coordinates in the original page space.
  await click('[data-reader="crop"]');
  await check('crop mode still available',`!!ui.crop&&!!document.querySelector('#crop-overlay')`);
  await run(`ui.crop={x:.1,y:.1,w:.8,h:.8};await applyCropToPages([ui.current],true);return JSON.stringify(true)`);await wait(300);
  await check('annotations aligned to crop viewport',`document.querySelectorAll('[data-annotation]').length===4&&document.querySelector('.reader-annotations').viewBox.baseVal.x===100`);
  await run(`await resetCrop();return JSON.stringify(true)`);await wait(200);
  for(const width of [900,620]){
    await send('Emulation.setDeviceMetricsOverride',{width,height:700,deviceScaleFactor:1,mobile:false});await wait(150);
    await click('[data-reader="shapes"]');
    await check(`toolbar and options fit ${width}px`,`(()=>{const v=document.querySelector('#viewer'),p=document.querySelector('.reader-options'),b=p.getBoundingClientRect();return v.scrollWidth<=v.clientWidth+1&&b.right<=innerWidth&&b.left>=0&&document.querySelector('.reader-stage').clientHeight>300})()`);
    await wait(180);await screenshot(`.build/workbench-review/reader-${width}.png`);await click('[data-reader="dismiss"]');
  }
  await send('Emulation.setDeviceMetricsOverride',{width:1100,height:740,deviceScaleFactor:1,mobile:false});
  await run(`await Reader.flush();return JSON.stringify(ui.openFile)`);
  await send('Page.reload');await wait(800);
  await run(`openFile(files.find(f=>!f.deleted).id);selectPage(1);showViewer();return JSON.stringify(true)`);await wait(300);
  await check('annotations survive reload',`document.querySelectorAll('[data-annotation]').length===4`);
  await click('[data-reader="select"]');await draw(.58,.43,.64,.48);await key('Delete');
  await check('selected annotation deleted',`document.querySelectorAll('[data-annotation]').length===3`);
  await click('[data-reader="undo"]');await run(`await Reader.flush();return JSON.stringify(true)`);
  await screenshot('.build/workbench-review/reader-final.png');
  const togglePage=async()=>{
    await click('[data-reader="exclude"]');
    for(let i=0;i<60&&await read('WorkbenchBusiness.busy');i++)await wait(50);
    await check('page change saved','!WorkbenchBusiness.busy');
  };
  await click('[data-reader-page="2"]');
  await togglePage();
  await check('excluded page is recoverable',`currentFile().excluded.has(2)&&document.querySelector('[data-reader="exclude"]').textContent==='恢复此页'`);
  await click('[data-reader="kept"]');
  await check('filter moves off excluded page',`ui.onlyKept&&ui.current===3&&!document.querySelector('[data-reader-page="2"]')`);
  await key('PageUp');
  await check('previous skips excluded page','ui.current===1');
  await key('ArrowRight');
  await check('next skips excluded page','ui.current===3');
  await togglePage();
  await check('excluding moves to next kept page','ui.current===4&&currentFile().excluded.has(3)');
  await togglePage();
  await check('excluding last page falls back to earlier page','ui.current===1&&currentFile().excluded.has(4)');
  await togglePage();
  await check('empty filter returns to all pages',`!ui.onlyKept&&document.querySelectorAll('.reader-thumb').length===4&&document.querySelector('[data-reader="kept"]').disabled`);
  for(const page of [1,2,3,4]){
    await click(`[data-reader-page="${page}"]`);
    await togglePage();
  }
  await check('restoring keeps annotations',`!currentFile().excluded.size&&document.querySelectorAll('.reader-thumb.excluded').length===0`);
  assert.deepEqual(errors,[],'no runtime exceptions');
  fs.writeFileSync('.build/workbench-review/reader-report.json',JSON.stringify({checks,errors},null,2));
  console.log(JSON.stringify({checks,errors},null,2));
}finally{ws.close();}

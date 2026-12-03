// Exercise actual native close events using only the isolated QA window on 9223.
import assert from 'node:assert/strict';
import fs from 'node:fs';
process.env.KEYE_DEBUG_PORT='9223';
const {evaluate}=await import('./cdp.mjs');
const target=(await(await fetch('http://127.0.0.1:9223/json/list')).json()).find(t=>t.url.includes('5173'));
assert.ok(target,'The isolated native workbench is available');
const socket=new WebSocket(target.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
let sequence=0;const pending=new Map(),errors=[],checks=[];
socket.onmessage=event=>{const m=JSON.parse(event.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);const job=pending.get(m.id);if(job){clearTimeout(job.timer);pending.delete(m.id);m.error?job.reject(Error(JSON.stringify(m.error))):job.resolve(m.result);}};
socket.onclose=()=>{for(const job of pending.values()){clearTimeout(job.timer);job.reject(Error('Native window disconnected'));}pending.clear();};
const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method));},5000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));});
const run=body=>evaluate('JSON.stringify((()=>{'+body+'})())');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(body,message){
  for(let i=0;i<50;i++){if(await run(body))return;await pause(50);}
  assert.fail(message);
}
// Trusted mouse input also exercises hit testing and titlebar drag interception.
async function clickClose({corner=false,exiting=false}={}){
  const point=await run(`const button=document.querySelector('[data-action="window-close"]');
    const r=button.getBoundingClientRect(),x=${corner?'r.right-4':'r.x+r.width/2'},y=${corner?'r.top+4':'r.y+r.height/2'};
    return {x,y,hit:document.elementFromPoint(x,y)?.closest('[data-action="window-close"]')===button};`);
  assert.equal(point.hit,true,'The close button is visible and receives pointer input');
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:point.x,y:point.y});
  await send('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',clickCount:1});
  try{await send('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x,y:point.y,button:'left',clickCount:1});}
  catch(error){if(!exiting||socket.readyState===WebSocket.OPEN)throw error;}
}
try {
  await send('Runtime.enable');
  let ready=false;
  for(let i=0;i<100;i++){if(await run('return typeof WorkbenchBusiness!=="undefined"&&!!WorkbenchBusiness.snapshot;')){ready=true;break;}await pause(100);}
  assert.equal(ready,true,'The isolated workbench finishes starting before native close checks');
  assert.ok(await run('return WorkbenchBusiness.snapshot.settings.libraryDir.includes("workbench-qa-");'));
  await run('window.originalCloseCheck=window.prepareWorkbenchClose;window.closeChecks=0;window.trustedCloseClicks=0;document.addEventListener("click",event=>{if(event.isTrusted&&event.target.closest("[data-action=window-close]"))trustedCloseClicks++;},true);window.prepareWorkbenchClose=async()=>{closeChecks++;return false;};return true;');
  await clickClose();await until('return closeChecks===1;','Pointer click reaches the native close guard');
  assert.equal(await run('return closeChecks;'),1);checks.push('native close preserves the window when saving blocks it');
  await run('window.prepareWorkbenchClose=()=>{closeChecks++;return new Promise(resolve=>{window.resolveCloseCheck=resolve;});};return true;');
  await clickClose({corner:true});await until('return closeChecks===2;','Corner click reaches the close guard');
  await clickClose();await pause(150);
  assert.equal(await run('return closeChecks;'),2);checks.push('repeated close requests share one pending save check');
  await run('resolveCloseCheck(false);return true;');await pause(150);
  assert.equal(await run('return !!document.querySelector("[data-action=window-close]");'),true);checks.push('declining an asynchronous close leaves the window usable');
  await run('window.prepareWorkbenchClose=async()=>{closeChecks++;throw Error("isolated close-check failure");};return true;');
  await clickClose();await until('return closeChecks===3;','A failing save check was exercised');
  assert.equal(await run('return !!document.querySelector("[data-action=window-close]");'),true);checks.push('save-check failures keep the window open and allow a later retry');
  assert.equal(await run('return trustedCloseClicks;'),4,'All close attempts use real pointer input');
  await run('navigate("settings");window.prepareWorkbenchClose=window.originalCloseCheck;return true;');
  await clickClose({exiting:true});
  let gone=false;
  for(let i=0;i<80;i++){
    await pause(100);
    try {const targets=await(await fetch('http://127.0.0.1:9223/json/list',{signal:AbortSignal.timeout(500)})).json();if(!targets.some(t=>t.id===target.id)){gone=true;break;}}
    catch {gone=true;break;}
  }
  assert.equal(gone,true,'The actual native window exits after the save check');
  assert.deepEqual(errors,[],'Closing must not fail with missing destroy permissions');
  checks.push('actual titlebar close destroys the native window without permission errors');
  fs.writeFileSync('.build/workbench-review/close-report.json',JSON.stringify({checks,errors},null,2));console.log(JSON.stringify({checks,errors},null,2));
} finally {socket.close();}

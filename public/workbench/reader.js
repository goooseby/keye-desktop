'use strict';

// Coordinates belong to the original page. Cropping only changes the viewport.
const Reader = (() => {
  const state={tool:'select',shape:'arrow',color:'#d94d48',width:3,font:24,zoom:1,nav:true,popup:null,selected:null,visible:true};
  const pages=new Map();
  let active=null,gesture=null,editor=null,observer=null,thumbObserver=null;
  const clone=value=>JSON.parse(JSON.stringify(value));
  const el=selector=>document.querySelector('#viewer '+selector);
  const esc=value=>escapeHtml(String(value));
  const shapes={arrow:'箭头',rect:'方框',ellipse:'圆形'};
  const glyphs={select:'M5 3l13 10-7 1-3 7z',arrow:'M4 20L20 4M9 4h11v11',rect:'M4 5h16v14H4z',ellipse:'M21 12a9 7 0 1 1-18 0 9 7 0 1 1 18 0',text:'M5 4h14M12 4v16M8 20h8',nav:'M3 4h18v16H3zM9 4v16',crop:'M6 3v15h15M3 6h15v15',undo:'M9 5L4 10l5 5M4 10h9a6 6 0 0 1 6 6',redo:'M15 5l5 5-5 5M20 10h-9a6 6 0 0 0-6 6',trash:'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 10v7M14 10v7',eye:'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',fit:'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5'};
  const pict=name=>`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${glyphs[name]||glyphs.rect}"/></svg>`;
  const btn=(name,label,glyph,extra='')=>`<button type="button" data-reader="${name}" title="${label}" aria-label="${label}" ${extra}>${glyph?pict(glyph):''}<span>${label}</span></button>`;
  function pageState(file=currentFile(),page=ui.current){
    const key=(WorkbenchBusiness.snapshot?.settings.libraryDir||'demo')+':'+file.id+':'+page;
    if(!pages.has(key)){
      const saved=file.raw?.annotations?.[page];
      pages.set(key,{key,id:file.id,page,revision:saved?.revision||0,items:clone(saved?.items||[]),undo:[],redo:[],dirty:false,saving:false,error:null,version:0,promise:null});
    }
    return pages.get(key);
  }
  function save(p){
    p.dirty=true;p.error=null;status();
    if(p.saving)return;
    p.saving=true;
    p.promise=(async()=>{
      try{
        while(p.dirty){
          const version=p.version,items=clone(p.items);
          const result=WorkbenchBusiness.enabled?await WorkbenchBusiness.saveAnnotations({id:p.id,page:p.page,revision:p.revision,items}):{revision:p.revision+1,items};
          p.revision=result.revision;
          const file=files.find(file=>file.id===p.id);
          if(file?.raw){file.raw.annotations??={};file.raw.annotations[p.page]=result;}
          p.dirty=p.version!==version;
        }
      }catch(error){p.error=String(error?.message||error);notify('标注保存失败，草稿仍保留。可点击“重试保存”。','warning');}
      finally{p.saving=false;status();}
    })();
  }
  async function flush(){
    finishText();
    for(const p of pages.values()){
      if(p.dirty&&!p.saving)save(p);
      await p.promise;
      if(p.dirty||p.error)throw new Error(p.error||'标注尚未保存，请稍后重试。');
    }
  }
  function change(action){
    const p=active;if(!p)return;
    const before=clone(p.items);action(p.items);
    if(p.items.length>500){p.items=before;notify('每页最多添加 500 个标注。','warning');return;}
    if(JSON.stringify(before)===JSON.stringify(p.items))return;
    p.undo.push(before);if(p.undo.length>80)p.undo.shift();p.redo=[];p.version++;save(p);paint();status();
  }
  function undo(redo=false){
    finishText();cancelGesture();
    const from=redo?active.redo:active.undo,to=redo?active.undo:active.redo;
    if(!from.length)return;
    to.push(clone(active.items));active.items=from.pop();active.version++;state.selected=null;save(active);paint();status();
  }
  function status(){
    if(!active)return;
    const saveNode=el('.reader-save'),related=[...pages.values()].filter(p=>p.id===active.id),failed=related.some(p=>p.error),dirty=related.some(p=>p.dirty);
    if(saveNode){saveNode.textContent=failed?'重试保存':dirty?'正在保存…':'已保存';saveNode.classList.toggle('failed',failed);saveNode.tabIndex=failed?0:-1;}
    for(const [name,disabled] of [['undo',!active.undo.length],['redo',!active.redo.length],['delete',!state.selected]]){const b=el(`[data-reader="${name}"]`);if(b)b.disabled=disabled;}
    const count=el('.reader-count');if(count){count.textContent=`${active.items.length} 个标注`;count.title='标注保存在本地阅读记录中；当前 PDF 导出不包含标注。';}
    const hint=el('.reader-tool-hint');if(hint)hint.textContent=state.tool==='shape'?`拖动绘制${shapes[state.shape]} · Esc 返回选择`:state.tool==='text'?'点击添加文字 · 双击文字编辑':state.selected?'拖动移动 · Delete 删除':'选择标注后可拖动或修改样式';
  }
  function render(){
    finishText();cancelGesture();
    const file=currentFile(),viewer=document.querySelector('#viewer'),next=pageState();
    if(active!==next){active=next;state.selected=null;state.popup=null;}
    viewer.classList.remove('reader-cropping');viewer.classList.add('reader-dialog');viewer.dataset.cropping='false';
    if(!el('.reader-body')){
      canvasObserver?.disconnect();
      viewer.innerHTML=`<header class="reader-titlebar">${btn('nav','页面导航','nav','class="reader-nav-toggle"')}<h2 class="reader-title"></h2><button class="reader-exit" data-action="close-viewer" title="退出阅读" aria-label="退出阅读">${icon('close')}</button></header><div class="reader-toolbar" role="toolbar" aria-label="阅读与标注工具">
          <div class="reader-tool-group">${btn('select','选择','select')}${btn('shapes','图形','rect','aria-haspopup="true" aria-expanded="false"')}${btn('text','文字','text','aria-haspopup="true" aria-expanded="false"')}<div class="reader-options" hidden></div></div>
          <div class="reader-toolbar-start">${btn('undo','撤销','undo','class="reader-icon"')}${btn('redo','重做','redo','class="reader-icon"')}</div>
          <div class="reader-toolbar-end">${btn('delete','删除标注','trash','class="reader-icon"')}${btn('visibility','显示标注','eye','class="reader-icon"')}${btn('crop','裁剪','crop','class="reader-icon"')}</div>
          <div class="reader-page-tools">
            <button data-reader="kept" type="button">${icon('check')}仅保留页</button>
            <button data-reader="exclude" type="button" aria-keyshortcuts="E"></button>
          </div>
        </div>
        <div class="reader-body"><aside class="reader-nav" aria-label="页面导航"><div class="reader-nav-heading"><strong>页面</strong><span></span></div><div class="reader-thumbnails"></div></aside><div class="viewer-stage reader-stage" tabindex="-1" aria-label="课件页面"><div class="page-surface"></div></div></div>
        <footer class="reader-footer"><div class="reader-document-state"><button class="reader-save" data-reader="retry" aria-live="polite"></button><span class="reader-page-state"></span><span class="reader-count"></span></div><div class="reader-paging">${button('','previous','left','icon-button','aria-label="上一页"')}<label><input class="reader-page-input" type="number" min="1" aria-label="跳转页码"><span></span></label>${button('','next','right','icon-button','aria-label="下一页"')}</div><span class="reader-tool-hint"></span><div class="reader-zoom">${btn('zoom-out','缩小',null)}<button data-reader="fit" class="reader-zoom-value" title="点击适应窗口">适应</button>${btn('zoom-in','放大',null)}${btn('fit','适应窗口','fit','class="reader-icon"')}</div></footer>`;
      el('[data-reader="zoom-out"]').innerHTML='−';el('[data-reader="zoom-in"]').innerHTML='+';
      el('.reader-stage').addEventListener('wheel',event=>{if(event.ctrlKey||event.metaKey){event.preventDefault();zoom(event.deltaY<0?.2:-.2);}},{passive:false});
      el('.reader-stage').addEventListener('contextmenu',event=>{
        if(event.target.closest('.page-surface')&&!event.target.closest('textarea'))event.preventDefault();
      });
      const input=el('.reader-page-input');
      input.addEventListener('change',()=>{
        const requested=Number(input.value)||ui.current;
        selectPage(requested);
        if(ui.onlyKept&&currentFile().excluded.has(requested))notify(`第 ${requested} 页已排除，已跳至第 ${ui.current} 页。`);
      });
      input.addEventListener('keydown',event=>{
        if(event.key==='Escape')input.value=ui.current;
        if(['Enter','Escape'].includes(event.key)){event.preventDefault();el('.reader-stage').focus();}
      });
      observer?.disconnect();observer=new ResizeObserver(()=>fit());observer.observe(el('.reader-stage'));
    }
    el('.reader-title').textContent=file.title;el('.reader-title').title=file.title;
    el('.reader-page-input').value=ui.current;el('.reader-page-input').max=file.pages;
    el('.reader-paging label span').textContent='/ '+file.pages+(ui.onlyKept?` · 保留 ${file.pages-file.excluded.size} 页`:'');
    el('.reader-page-input').title='跳转到原始页码';
    const filter=el('[data-reader="kept"]'),toggle=el('[data-reader="exclude"]');
    filter.setAttribute('aria-pressed',String(ui.onlyKept));
    filter.disabled=!reviewPagesAvailable();
    filter.title=filter.disabled?'没有保留页，请先恢复页面':ui.onlyKept?'显示全部页面':'跳过已排除的页面';
    const excluded=file.excluded.has(ui.current);
    toggle.disabled=WorkbenchBusiness.enabled&&WorkbenchBusiness.missing(file,ui.current);
    toggle.innerHTML=icon(excluded?'refresh':'minus')+(excluded?'恢复此页':'排除此页');
    toggle.title=toggle.disabled?'原始页面缺失':excluded?'恢复到 PDF（E）':'从 PDF 排除，保留原页（E）';
    toggle.classList.toggle('restore',excluded);
    el('[data-action="previous"]').disabled=stepTarget(-1)===null;el('[data-action="next"]').disabled=stepTarget(1)===null;
    el('.reader-page-state').textContent=file.excluded.has(ui.current)?'已排除':file.crops.has(ui.current)?'已裁剪 · 保留页':'保留页';
    const surface=el('.page-surface'),key=JSON.stringify([file.id,ui.current,file.crops.get(ui.current),WorkbenchBusiness.snapshot?.settings.libraryDir]);
    if(surface.dataset.readerKey!==key){
      surface.dataset.readerKey=key;surface.querySelector('.reader-annotations')?.remove();
      if(WorkbenchBusiness.enabled)ReviewMedia.viewer(surface,file,ui.current,false);else surface.innerHTML=slideSvg(file,ui.current);
      el('.reader-stage').scrollTo(0,0);
    }
    navigation(file);syncTools();fit();paint();status();
    requestAnimationFrame(()=>{fit();el('.reader-thumb.current')?.scrollIntoView({block:'nearest'});});
  }
  function navigation(file){
    el('.reader-nav').hidden=!state.nav;
    document.querySelector('#viewer').classList.toggle('reader-nav-hidden',!state.nav);
    const list=el('.reader-thumbnails'),signature=file.id+':'+ui.onlyKept+':'+file.pages+':'+JSON.stringify([...file.excluded])+':'+JSON.stringify([...file.crops]);
    if(list.dataset.key!==signature){
      thumbObserver?.disconnect();
      list.dataset.key=signature;
      list.innerHTML=reviewPages().map(page=>`<button class="reader-thumb${file.excluded.has(page)?' excluded':''}" data-reader-page="${page}" aria-label="第 ${page} 页${file.excluded.has(page)?'，已排除':''}"><div class="reader-thumb-art">${WorkbenchBusiness.enabled?ReviewMedia.canvas():slideSvg(file,page)}</div><span>${String(page).padStart(2,'0')}<small>${file.excluded.has(page)?'已排除':file.crops.has(page)?'已裁剪':''}</small></span></button>`).join('');
      if(WorkbenchBusiness.enabled){
        thumbObserver=new IntersectionObserver(entries=>entries.forEach(entry=>{if(entry.isIntersecting){thumbObserver.unobserve(entry.target);ReviewMedia.thumbnail(entry.target.querySelector('.reader-thumb-art'),file,Number(entry.target.dataset.readerPage));}}),{root:list,rootMargin:'100px'});
        list.querySelectorAll('.reader-thumb').forEach(thumb=>thumbObserver.observe(thumb));
      }
    }
    el('.reader-nav-heading strong').textContent=ui.onlyKept?'保留页':'页面';
    el('.reader-nav-heading span').textContent=(ui.onlyKept?file.pages-file.excluded.size:file.pages)+' 页';
    list.querySelectorAll('.reader-thumb').forEach(thumb=>{const current=Number(thumb.dataset.readerPage)===ui.current;thumb.classList.toggle('current',current);thumb.setAttribute('aria-current',String(current));});
  }
  function geometry(){
    const bitmap=el('.page-surface canvas.slide'),svg=el('.page-surface > svg:not(.reader-annotations)');
    const crop=currentFile().crops.get(ui.current)||{x:0,y:0,w:1,h:1};
    const width=bitmap?.width||svg?.viewBox.baseVal.width||1600,height=bitmap?.height||svg?.viewBox.baseVal.height||900;
    return {crop,height:1000*(height/crop.h)/(width/crop.w),ratio:width/height};
  }
  function fit(){
    const stage=el('.reader-stage'),surface=stage?.querySelector('.page-surface');if(!stage||!surface)return;
    const padding=getComputedStyle(stage),{ratio}=geometry(),w=Math.max(100,stage.clientWidth-parseFloat(padding.paddingLeft)-parseFloat(padding.paddingRight)),h=Math.max(100,stage.clientHeight-parseFloat(padding.paddingTop)-parseFloat(padding.paddingBottom));
    const fitWidth=Math.min(w,h*ratio);
    surface.style.width=fitWidth*state.zoom+'px';surface.style.height=fitWidth*state.zoom/ratio+'px';
    stage.classList.toggle('zoomed',state.zoom>1.01);
    const readout=el('.reader-zoom-value');if(readout)readout.textContent=state.zoom===1?'适应':Math.round(state.zoom*100)+'%';
    if(!gesture)paint();
  }
  function zoom(delta){finishText();state.zoom=delta===0?1:Math.max(.5,Math.min(4,state.zoom+delta));fit();}
  function paint(){
    const surface=el('.reader-stage .page-surface');if(!surface||!active)return;
    let layer=surface.querySelector('.reader-annotations');
    if(!layer){layer=document.createElementNS('http://www.w3.org/2000/svg','svg');layer.classList.add('reader-annotations');surface.append(layer);layer.addEventListener('pointerdown',pointerDown);layer.addEventListener('pointermove',pointerMove);layer.addEventListener('pointerup',pointerUp);layer.addEventListener('pointercancel',()=>cancelGesture());layer.addEventListener('lostpointercapture',()=>{if(gesture)cancelGesture();});layer.addEventListener('dblclick',event=>{const item=active.items.find(item=>item.id===event.target.closest('[data-annotation]')?.dataset.annotation);if(item?.kind==='text'){event.preventDefault();startText(item);}});}
    const {crop,height}=geometry();
    layer.setAttribute('viewBox',`${crop.x*1000} ${crop.y*height} ${crop.w*1000} ${crop.h*height}`);
    layer.dataset.tool=state.tool;layer.classList.toggle('annotations-hidden',!state.visible);
    const items=gesture?.draft?[...active.items,gesture.draft]:active.items;
    layer.innerHTML=items.map(item=>{
      const x=item.x*1000,y=item.y*height,x2=item.x2*1000,y2=item.y2*height;
      const selected=item.id===state.selected,color=esc(item.color),width=item.width;
      let artwork='';
      if(item.kind==='rect')artwork=`<rect x="${Math.min(x,x2)}" y="${Math.min(y,y2)}" width="${Math.abs(x2-x)}" height="${Math.abs(y2-y)}"/>`;
      if(item.kind==='ellipse')artwork=`<ellipse cx="${(x+x2)/2}" cy="${(y+y2)/2}" rx="${Math.abs(x2-x)/2}" ry="${Math.abs(y2-y)/2}"/>`;
      if(item.kind==='arrow'){
        const angle=Math.atan2(y2-y,x2-x),size=10+width*2,ax=x2-size*Math.cos(angle-.45),ay=y2-size*Math.sin(angle-.45),bx=x2-size*Math.cos(angle+.45),by=y2-size*Math.sin(angle+.45);
        artwork=`<path d="M${x} ${y}L${x2} ${y2}M${ax} ${ay}L${x2} ${y2}L${bx} ${by}"/>`;
      }
      if(item.kind==='text')artwork=`<text x="${x}" y="${y}" dominant-baseline="hanging" fill="${color}" stroke="none" font-size="${item.font}" font-family="Microsoft YaHei, sans-serif">${item.text.split('\n').map((line,index)=>`<tspan x="${x}" dy="${index?item.font*1.4:0}">${esc(line)||'&#160;'}</tspan>`).join('')}</text>`;
      return `<g data-annotation="${esc(item.id)}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" fill="none" class="${selected?'selected':''}" ${editor?.id===item.id?'visibility="hidden"':''}>${artwork}</g>`;
    }).join('');
  }
  function position(event){
    const box=el('.reader-annotations').getBoundingClientRect(),{crop}=geometry();
    const clamp=v=>Math.max(0,Math.min(1,v));
    return {x:clamp(crop.x+(event.clientX-box.left)/box.width*crop.w),y:clamp(crop.y+(event.clientY-box.top)/box.height*crop.h)};
  }
  function pointerDown(event){
    if(event.button!==0||!state.visible||WorkbenchBusiness.missing(currentFile(),ui.current))return;
    finishText();const point=position(event),id=event.target.closest('[data-annotation]')?.dataset.annotation;
    if(state.popup){state.popup=null;syncTools();}
    if(state.tool==='text'){event.preventDefault();startText({...point,x2:point.x,y2:point.y,id:crypto.randomUUID(),kind:'text',text:'',color:state.color,font:state.font,width:state.width},true);return;}
    if(state.tool==='select'){
      state.selected=id||null;state.popup=null;
      if(id){const item=active.items.find(item=>item.id===id);state.color=item.color;state.width=item.width;state.font=item.font;if(item.kind!=='text')state.shape=item.kind;gesture={mode:'move',point,origin:clone(item),before:clone(active.items),pointer:event.pointerId};}
      syncTools();paint();status();
    }else gesture={mode:'draw',point,pointer:event.pointerId,draft:{...point,x2:point.x,y2:point.y,id:crypto.randomUUID(),kind:state.shape,text:'',color:state.color,width:state.width,font:state.font}};
    if(gesture){event.currentTarget.setPointerCapture(event.pointerId);event.preventDefault();}
  }
  function pointerMove(event){
    if(!gesture||gesture.pointer!==event.pointerId)return;
    const point=position(event);
    if(gesture.mode==='draw'){gesture.draft.x2=point.x;gesture.draft.y2=point.y;}
    else{
      const item=active.items.find(item=>item.id===gesture.origin.id),o=gesture.origin;
      const dx=Math.max(-Math.min(o.x,o.x2),Math.min(1-Math.max(o.x,o.x2),point.x-gesture.point.x));
      const dy=Math.max(-Math.min(o.y,o.y2),Math.min(1-Math.max(o.y,o.y2),point.y-gesture.point.y));
      Object.assign(item,{x:o.x+dx,x2:o.x2+dx,y:o.y+dy,y2:o.y2+dy});
    }
    paint();
  }
  function pointerUp(event){
    if(!gesture||gesture.pointer!==event.pointerId)return;
    pointerMove(event);const completed=gesture;gesture=null;
    if(completed.mode==='draw'){
      const item=completed.draft;
      if(Math.hypot(item.x2-item.x,item.y2-item.y)>.008){change(items=>items.push(item));state.selected=item.id;}
    }else{
      const after=clone(active.items);active.items=completed.before;change(()=>{active.items=after;});
    }
    paint();status();
  }
  function cancelGesture(){if(gesture?.before&&active)active.items=gesture.before;gesture=null;paint();}
  function startText(item,isNew=false){
    finishText();state.selected=item.id;
    const input=document.createElement('textarea'),{crop,height}=geometry(),surface=el('.reader-stage .page-surface');
    input.className='reader-text-editor';input.value=item.text;input.placeholder='输入批注…';input.maxLength=4000;input.setAttribute('aria-label','批注文字，Ctrl+Enter 完成，Esc 取消');
    const left=(item.x-crop.x)/crop.w,top=(item.y-crop.y)/crop.h;
    Object.assign(input.style,{left:left*100+'%',top:top*100+'%',width:Math.min(.5,1-left)*100+'%',maxHeight:Math.max(32,(1-top)*surface.clientHeight)+'px',fontSize:item.font*surface.clientWidth/(1000*crop.w)+'px',color:item.color});
    editor={input,item:clone(item),id:item.id,isNew,page:active};surface.append(input);
    input.addEventListener('blur',()=>finishText());
    input.addEventListener('keydown',event=>{event.stopPropagation();if(event.key==='Escape'){event.preventDefault();finishText(true);}else if((event.ctrlKey||event.metaKey)&&event.key==='Enter'&&!event.isComposing){event.preventDefault();finishText();}});
    input.addEventListener('input',()=>{input.style.height='auto';input.style.height=Math.max(48,input.scrollHeight)+'px';});
    paint();status();input.focus();
  }
  function finishText(cancel=false){
    if(!editor)return;
    const previous=editor;editor=null;const text=previous.input.value.trim();previous.input.remove();
    if(!cancel&&active===previous.page){
      if(previous.isNew){if(text)change(items=>items.push({...previous.item,text}));else state.selected=null;}
      else change(items=>{const index=items.findIndex(item=>item.id===previous.id);if(index>=0){if(text)items[index].text=text;else items.splice(index,1);}});
    }else if(previous.isNew)state.selected=null;
    paint();status();
  }
  function syncTools(){
    if(!el('.reader-toolbar'))return;
    const shapeTool=el('[data-reader="shapes"]');
    shapeTool.querySelector('svg path').setAttribute('d',glyphs[state.shape]);
    shapeTool.title=`图形 · ${shapes[state.shape]}`;shapeTool.setAttribute('aria-label',`图形，当前${shapes[state.shape]}`);
    for(const name of ['select','shapes','text','nav','visibility']){
      const button=el(`[data-reader="${name}"]`),on=name==='nav'?state.nav:name==='visibility'?state.visible:name==='shapes'?state.tool==='shape':state.tool===name;
      button.classList.toggle('active',on);button.setAttribute('aria-pressed',String(on));
      if(name==='shapes'||name==='text')button.setAttribute('aria-expanded',String(state.popup===name));
    }
    const options=el('.reader-options');options.hidden=!state.popup;
    if(!state.popup)return;
    const selected=active.items.find(item=>item.id===state.selected),text=state.popup==='text';
    const color=selected?.color||state.color,width=selected?.width||state.width,font=selected?.font||state.font;
    options.setAttribute('role','group');options.setAttribute('aria-label',text?'文字样式':'图形样式');
    options.innerHTML=`${text?'':`<div class="reader-shape-choices">${Object.entries(shapes).map(([key,name])=>btn('shape-'+key,name,key,`class="reader-icon ${state.shape===key?'active':''}"`)).join('')}</div><i></i>`}<input type="color" data-reader-style="color" value="${esc(color)}" title="${text?'文字':'图形'}颜色" aria-label="${text?'文字':'图形'}颜色">${text?`<label>字号<select data-reader-style="font" aria-label="文字字号">${[12,16,20,24,32,40,48,60,72].map(n=>`<option ${font===n?'selected':''}>${n}</option>`).join('')}</select></label>`:`<label>粗细<select data-reader-style="width" aria-label="图形粗细">${[1,2,3,4,6,8,10].map(n=>`<option value="${n}" ${width===n?'selected':''}>${n}</option>`).join('')}</select></label>`}<button data-reader="dismiss" class="reader-options-close" title="收起选项" aria-label="收起选项">×</button>`;
    options.classList.toggle('text-options',text);
    options.style.left=el(`[data-reader="${text?'text':'shapes'}"]`).offsetLeft+'px';
  }
  function action(name){
    finishText();
    if(name==='kept'||name==='exclude'){
      state.popup=null;cancelGesture();syncTools();
      if(name==='kept')setPageFilter(!ui.onlyKept);
      else setExcluded(!currentFile().excluded.has(ui.current));
      return;
    }
    if(name==='nav'){state.nav=!state.nav;navigation(currentFile());fit();}
    if(['select','shapes','text'].includes(name)){
      cancelGesture();state.tool=name==='shapes'?'shape':name;state.visible=true;
      const selected=active.items.find(item=>item.id===state.selected);
      if(name==='select'||!selected||(name==='text')!==(selected.kind==='text'))state.selected=null;
      state.popup=name==='select'?null:state.popup===name?null:name;
    }
    if(name.startsWith('shape-')){state.shape=name.slice(6);state.tool='shape';state.selected=null;}
    if(name==='dismiss')state.popup=null;
    if(name==='undo')undo();if(name==='redo')undo(true);
    if(name==='delete'){change(items=>{const index=items.findIndex(item=>item.id===state.selected);if(index>=0)items.splice(index,1);});state.selected=null;}
    if(name==='visibility'){state.visible=!state.visible;state.selected=null;state.popup=null;state.tool='select';}
    if(name==='zoom-in')zoom(.25);if(name==='zoom-out')zoom(-.25);if(name==='fit')zoom(0);
    if(name==='crop'){state.popup=null;state.tool='select';cropAction();return;}
    if(name==='retry'){for(const p of pages.values())if(p.dirty&&!p.saving)save(p);}
    if(name==='edit-style'){change(items=>{const item=items.find(item=>item.id===state.selected);if(item)Object.assign(item,{color:state.color,...(item.kind==='text'?{font:state.font}:{width:state.width})});});}
    syncTools();paint();status();
  }
  function key(event){
    if(ui.crop)return false;
    if(event.key==='Escape'){
      if(gesture){cancelGesture();event.preventDefault();return true;}
      if(state.popup||state.selected||state.tool!=='select'){state.popup=null;state.selected=null;state.tool='select';syncTools();paint();status();event.preventDefault();return true;}
    }
    if((event.ctrlKey||event.metaKey)&&['z','y'].includes(event.key.toLowerCase())){event.preventDefault();undo(event.key.toLowerCase()==='y'||event.shiftKey);return true;}
    if(event.key==='Delete'||event.key==='Backspace'){if(state.selected){event.preventDefault();action('delete');}return true;}
    if(!event.ctrlKey&&!event.altKey&&!event.metaKey){
      if(event.key.toLowerCase()==='v'){event.preventDefault();action('select');return true;}
      if(event.key.toLowerCase()==='t'){event.preventDefault();action('text');return true;}
    }
    return false;
  }
  document.addEventListener('click',event=>{
    const button=event.target.closest('#viewer [data-reader]');if(button){event.preventDefault();action(button.dataset.reader);}
    const page=event.target.closest('#viewer [data-reader-page]');if(page)selectPage(Number(page.dataset.readerPage));
  });
  document.addEventListener('change',event=>{
    const key=event.target.dataset.readerStyle;if(!key)return;
    state[key]=key==='color'?event.target.value:Number(event.target.value);
    const selected=active.items.find(item=>item.id===state.selected);
    if(selected)change(items=>{const item=items.find(item=>item.id===state.selected);item[key]=state[key];});
    paint();
  });
  document.addEventListener('keydown',event=>{if(!viewerOpen()||ui.crop||!event.target.closest('#viewer input'))return;if(event.key==='Enter'){event.preventDefault();event.target.blur();el('.reader-stage')?.focus();}});
  function reset(){finishText();cancelGesture();pages.clear();active=null;state.selected=null;state.popup=null;state.tool='select';state.zoom=1;}
  return {render,fit,key,flush,finishText,cancelGesture,reset};
})();

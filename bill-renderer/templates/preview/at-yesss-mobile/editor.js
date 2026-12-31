/* Local three-page editor. Website gateway owns all billing, watermark and export-kind authorization. */
'use strict';
const atFields = [...document.querySelectorAll('.page .editable')];
const atPages = [...document.querySelectorAll('.page')];
let atBusy=false;
function setStatus(text){document.getElementById('status').textContent=text;}
function cleanDraft(html){
  const doc=new DOMParser().parseFromString('<body>'+html+'</body>','text/html');
  doc.body.querySelectorAll('script,style,iframe,object,embed,img,svg,link,input,button,textarea').forEach(n=>n.remove());
  doc.body.querySelectorAll('*').forEach(n=>{if(!['B','BR','STRONG','I','EM','SPAN'].includes(n.tagName)){n.replaceWith(...n.childNodes);return;}[...n.attributes].forEach(a=>n.removeAttribute(a.name));});
  return doc.body.innerHTML;
}
function saveDraft(){
  try{localStorage.setItem(STORAGE_KEY,JSON.stringify({v:1,fields:atFields.map(n=>cleanDraft(n.innerHTML))}));setStatus('已保存当前模板草稿；恢复上传版内容请点“恢复原模板”');}
  catch(e){setStatus('草稿未保存，请检查浏览器存储空间');throw e;}
}
try{
  const saved=JSON.parse(localStorage.getItem(STORAGE_KEY)||'null');
  if(saved?.v===1&&Array.isArray(saved.fields)&&saved.fields.length===atFields.length){
    atFields.forEach((n,i)=>{if(typeof saved.fields[i]==='string'&&saved.fields[i].length<50000)n.innerHTML=cleanDraft(saved.fields[i]);});
    setStatus('已载入已有草稿；需要上传版原始内容请点“恢复原模板”，不会自动覆盖您的草稿');
  }
}catch(_){}
atFields.forEach(n=>{n.contentEditable='true';n.spellcheck=false;n.addEventListener('input',()=>{
  const key=n.dataset.field;
  if(key)atFields.filter(other=>other!==n&&other.dataset.field===key).forEach(other=>{other.textContent=n.textContent;});
  saveDraft();
});});
function fitPages(){
  const scale=Math.min(1,Math.max(0.1,(innerWidth-20)/794));
  const wrap=document.querySelector('.page-wrap'),viewport=document.getElementById('atViewport');
  wrap.style.transform='scale('+scale+')';viewport.style.width=(794*scale)+'px';viewport.style.height=(wrap.offsetHeight*scale)+'px';
}
addEventListener('resize',fitPages);addEventListener('load',fitPages);fitPages();
function resetAll(){if(confirm('恢复上传版原模板的全部文字及图片？仅清除此模板草稿，您已编辑的内容将被替换。')){localStorage.removeItem(STORAGE_KEY);location.reload();}}
function saveBlob(blob,name){
  if(!blob||!blob.size)throw Error('生成文件为空，请重试');
  const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
async function renderPage(id){
  if(typeof html2canvas!=='function')throw Error('图片导出组件未加载，请刷新重试');
  await document.fonts.ready;
  const page=document.getElementById(id),scale=Number(document.getElementById('resolution').value)||3;
  // Reset transforms only in the disposable capture clone, never move the live document.
  return html2canvas(page,{scale,backgroundColor:'#fff',useCORS:true,logging:false,onclone(doc){
    doc.querySelector('.page-wrap').style.transform='none';
    doc.getElementById('atViewport').style.overflow='visible';
    doc.querySelectorAll('.editable').forEach(n=>{n.style.outline='none';n.style.background='transparent';});
  }});
}
function pngBlob(canvas){return new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('PNG生成失败')),'image/png'));}
function imagePdf(canvases){
  if(!window.jspdf?.jsPDF)throw Error('PDF组件未加载，请刷新重试');
  const pdf=new window.jspdf.jsPDF({unit:'mm',format:'a4',orientation:'portrait'});
  canvases.forEach((c,i)=>{if(i)pdf.addPage();pdf.addImage(c.toDataURL('image/jpeg',0.94),'JPEG',0,0,210,297);});return pdf.output('blob');
}
async function runExport(task){
  if(atBusy)return;atBusy=true;
  const buttons=[...document.querySelectorAll('.toolbar button,.toolbar select')];buttons.forEach(b=>b.disabled=true);
  try{await task();setStatus('文件已生成');}catch(e){setStatus('导出失败：'+(e.message||'请刷新后重试'));}
  finally{atBusy=false;buttons.forEach(b=>b.disabled=false);}
}
async function captureAll(){const canvases=[];for(let i=0;i<atPages.length;i++){setStatus('正在生成第 '+(i+1)+'/3 页…');canvases.push(await renderPage(atPages[i].id));}return canvases;}
function exportAllPNG(){return runExport(async()=>{const cs=await captureAll();for(let i=0;i<cs.length;i++)saveBlob(await pngBlob(cs[i]),'yesss-mobile-p'+(i+1)+'.png');});}
function exportPDF(){return runExport(async()=>saveBlob(imagePdf(await captureAll()),'yesss-mobile-contract.pdf'));}
function downloadZIP(){return runExport(async()=>{
  if(typeof JSZip!=='function')throw Error('ZIP组件未加载，请刷新重试');
  const cs=await captureAll(),pdf=imagePdf(cs),zip=new JSZip();
  for(let i=0;i<cs.length;i++)zip.file('yesss-mobile-p'+(i+1)+'.png',await (await pngBlob(cs[i])).arrayBuffer());
  zip.file('yesss-mobile-contract.pdf',await pdf.arrayBuffer());
  saveBlob(await zip.generateAsync({type:'blob'}),'yesss-mobile-contract.zip');
});}

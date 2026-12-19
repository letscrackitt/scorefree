import * as pdfjsLib from "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs";
const $=id=>document.getElementById(id);
let questions=[],answers=[],marked=[],current=0,seconds=0,tick=null,pdfPages=[];
const show=(id)=>$(id).classList.remove("pdf-hide"),hide=(id)=>$(id).classList.add("pdf-hide");
$("pdfFile").addEventListener("change",()=>{$("convertBtn").disabled=!$("pdfFile").files.length;$("status").textContent="";});
function setStatus(s,p){$("status").textContent=s;if(p!==undefined)$("progressBar").style.width=p+"%";}
function clean(s){return s.replace(/[ \t]+/g," ").replace(/\n{3,}/g,"\n\n").trim();}
function splitQuestions(text){
 const lines=text.split(/\n/).map(x=>x.trim()).filter(Boolean), out=[];let currentQ=null, preamble=[], activeContext="", pending="";
 const qRe=/^(?:Q(?:uestion)?\s*)?(\d{1,3})[.)]\s+(.+)/i;
 const optRe=/^\(?([A-E])\)?[.)]\s*(.*)$/i;
 for(const line of lines){
  const qm=line.match(qRe),om=line.match(optRe);
  if(qm){if(currentQ)out.push(currentQ);else if(preamble.length)activeContext=preamble.join("\n");
   currentQ={number:Number(qm[1]),text:qm[2],options:[],context:activeContext,sourcePage:null,answer:null};pending="";continue;}
  if(om&&currentQ){currentQ.options.push({key:om[1].toUpperCase(),text:om[2]});continue;}
  if(currentQ){if(/^(?:directions?|instructions?|read the following|study the following|based on the following|for questions?\s*\d)/i.test(line)&&currentQ.options.length===0){currentQ.context+=(currentQ.context?"\n":"")+line;}else if(currentQ.options.length<5&&currentQ.text.length<1600){currentQ.text+="\n"+line;}else if(currentQ.options.length){const last=currentQ.options[currentQ.options.length-1];last.text+=" "+line;} }
  else preamble.push(line);
 }
 if(currentQ)out.push(currentQ);
 return out;
}
function parsePageQuestions(pages){
 const out=[];let sharedPages=[],sharedText="";
 const option=/^\s*\(?\s*([A-E])\s*\)?\s*[.)]?\s+(.+)$/gim;
 for(const page of pages){
  const raw=clean(page.text||"");if(!raw)continue;
  const opts=[...raw.matchAll(option)];
  if(opts.length>=3){
   const first=opts[0].index;
   let qtext=raw.slice(0,first).replace(/(?:SOLUTION|YES OFFICER Subscription)/gi,"").trim();
   qtext=qtext.replace(/IBPS Clerk Mains\s*\d{4}/gi,"").trim();
   const choices=opts.slice(0,5).map(m=>({key:m[1].toUpperCase(),text:m[2].trim()}));
   out.push({number:out.length+1,text:qtext,options:choices,context:sharedText,contextPages:sharedPages.slice(),sourcePages:[page],sourcePageNo:page.page,answer:null});
  }else if(raw.length>35){
   if(/IBPS Clerk Mains\s*\d{4}/i.test(raw)||/following|ratio|graph|table|chart|arrangement|information|students|printing unit|sheets|shift/i.test(raw)){
    sharedText=raw.replace(/(?:SOLUTION|YES OFFICER Subscription)/gi,"").trim();sharedPages=[page];
   }else if(sharedPages.length){sharedText+="\n"+raw;sharedPages.push(page);}
  }
 }
 return out;
}
function estimateTime(qs){return Math.max(5,Math.ceil(qs.reduce((s,q)=>s+(q.options.length>=4?65:55)+(q.context?12:0)+(q.text.length>350?25:0),0)/60));}
$("convertBtn").onclick=async()=>{
 const file=$("pdfFile").files[0];if(!file)return;
 $("convertBtn").disabled=true;setStatus("Opening PDF…",2);
 try{
  const data=new Uint8Array(await file.arrayBuffer()),pdf=await pdfjsLib.getDocument({data}).promise;let full="",pageTexts=[];
  for(let i=1;i<=pdf.numPages;i++){
   setStatus("Reading page "+i+" of "+pdf.numPages+"…",Math.round(i/pdf.numPages*85));
   const page=await pdf.getPage(i),vp=page.getViewport({scale:1.15}),canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
   canvas.width=vp.width;canvas.height=vp.height;await page.render({canvasContext:ctx,viewport:vp}).promise;
   const pageImage=canvas.toDataURL("image/jpeg",.72),tc=await page.getTextContent(),rows=[];for(const item of tc.items){if(!item.str||!item.str.trim())continue;const y=Math.round(item.transform[5]/3)*3;let row=rows.find(v=>Math.abs(v.y-y)<=3);if(!row){row={y,parts:[]};rows.push(row);}row.parts.push({x:item.transform[4],s:item.str});}const txt=rows.sort((a,b)=>b.y-a.y).map(row=>row.parts.sort((a,b)=>a.x-b.x).map(v=>v.s).join(" ")).join("\n");
   pageTexts.push({page:i,text:txt,image:pageImage});full+="\n"+txt;
  }
  let parsed=splitQuestions(clean(full));
  if(parsed.length<2){setStatus("This looks like a scanned PDF or the text layout is unusual. Starting OCR in your browser…",88);
   try{const {createWorker}=await import("https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.esm.min.js");const worker=await createWorker("eng");full="";for(let i=0;i<pdfPages.length;i++){} 
    for(let i=0;i<pageTexts.length;i++){setStatus("OCR page "+(i+1)+" of "+pdf.numPages+"…",88+Math.round((i+1)/pdf.numPages*10));const r=await worker.recognize(pageTexts[i].image);pageTexts[i].text=r.data.text;full+="\n"+r.data.text;}await worker.terminate();parsed=splitQuestions(clean(full));
   }catch(e){console.error("OCR failed",e);setStatus("The in-browser OCR engine could not start: "+(e.message||"unknown error")+". Please reload and try again.");}
  }
  if(parsed.length<2){parsed=parsePageQuestions(pageTexts);}
  if(!parsed.length){setStatus("OCR ran, but no MCQ option groups were detected. This PDF needs a layout-specific reader; the original file is not damaged.");$("convertBtn").disabled=false;return;}
  // Keep original page references. Each detected question receives a page image in original order.
  parsed.forEach((q,i)=>{if(q.sourcePages&&q.sourcePages.length)return;const needle=q.text.replace(/\s+/g," ").trim().slice(0,Math.min(24,q.text.length));const hit=pageTexts.find(p=>p.text.replace(/\s+/g," ").includes(needle));const pageIndex=hit?pageTexts.indexOf(hit):Math.min(i,pageTexts.length-1);q.sourcePageNo=pageTexts[pageIndex].page;q.sourcePages=pageTexts.slice(Math.max(0,pageIndex-1),pageIndex+1);});
  // Carry shared DI/puzzle directions forward until another explicit directions block appears.
  let shared="";for(const q of parsed){if(/directions?|study the following|read the following|following table|following graph|following data|following arrangement|following information/i.test(q.context+" "+q.text.slice(0,180))&&q.context.length>15)shared=q.context;if(!q.context&&shared)q.context=shared;}
  questions=parsed;answers=questions.map(()=>null);marked=questions.map(()=>false);
  $("detectedCount").textContent=questions.length+" questions detected · estimated time "+estimateTime(questions)+" minutes";
  renderReview();hide("uploadPanel");show("reviewPanel");setStatus("Done",100);
 }catch(e){console.error(e);setStatus("Could not read this PDF. Please try another file.");$("convertBtn").disabled=false;}
};
function renderReview(){
 $("reviewList").innerHTML=questions.map((q,i)=>'<div class="editq"><b>Question '+(i+1)+' · page '+(q.sourcePageNo||"?")+'</b><textarea data-q="'+i+'" class="qedit">'+esc(q.text)+'</textarea><div class="pdf-muted">Options detected: '+q.options.length+'. Shared directions are preserved from the PDF page reference.</div><label>Answer key (optional: A, B, C, D or E)<input type="text" maxlength="1" data-a="'+i+'" value="'+(q.answer||"")+'"></label></div>').join("");
}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
$("backBtn").onclick=()=>{hide("reviewPanel");show("uploadPanel");};
$("startBtn").onclick=()=>{
 document.querySelectorAll(".qedit").forEach(el=>questions[+el.dataset.q].text=el.value);
 document.querySelectorAll("[data-a]").forEach(el=>questions[+el.dataset.a].answer=el.value.trim().toUpperCase()||null);
 current=0;seconds=estimateTime(questions)*60;hide("reviewPanel");show("testPanel");renderTest();clearInterval(tick);tick=setInterval(()=>{seconds--;renderTimer();if(seconds<=0)submit();},1000);
};
function renderTimer(){const m=Math.floor(seconds/60),s=seconds%60;$("timer").textContent=String(m).padStart(2,"0")+":"+String(s).padStart(2,"0");}
function getSetHeading(q){
 const source=(q.context||"");
 const range=source.match(/(?:directions?|comprehension|questions?)\\s*\\(?\\s*(?:que(?:stion)?\\s*no\\.?\\s*)?(\\d+)\\s*[-–to]+\\s*(\\d+)\\s*\\)?/i)
  || source.match(/(?:que(?:stion)?\\s*no\\.?|q\\.)\\s*(\\d+)\\s*[-–to]+\\s*(\\d+)/i);
 if(range)return "Comprehension: (Que No. "+range[1]+" - "+range[2]+")";
 return q.context?"Comprehension / Directions":"Question";
}
function renderTest(){
 const q=questions[current];$("testProgress").textContent="Question No. "+(current+1)+" of "+questions.length;$("testBar").style.width=((current+1)/questions.length*100)+"%";
 $("questionText").textContent=q.text;
 $("questionSetLabel").textContent="Question:";
 $("setContext").textContent=q.context||"No shared directions were detected for this question.";
 $("setContext").classList.toggle("pdf-hide",!q.context);
 $("contextVisuals").innerHTML=(q.contextPages||[]).map(p=>'<div class="pdf-muted">Set visual · PDF page '+p.page+'</div><img class="pdf-context-image" alt="Shared DI chart, table or puzzle directions from PDF page '+p.page+'" src="'+p.image+'">').join("");
 const heading=getSetHeading(q);
 const headingEl=document.getElementById("contextSetHeading");
 if(headingEl)headingEl.textContent=heading;
 if(!q.contextPages||!q.contextPages.length){$("contextVisuals").innerHTML="";}
 const refs=(q.sourcePages||[]).filter(p=>!(q.contextPages||[]).some(c=>c.page===p.page));
 $("sourcePages").innerHTML=refs.length?'<details><summary>View original question page reference</summary>'+refs.map(p=>'<div class="pdf-muted">Original PDF · page '+p.page+'</div><img class="pdf-source" alt="Original PDF question page '+p.page+'" src="'+p.image+'">').join("")+'</details>':'';
 $("options").innerHTML=q.options.length?q.options.map(o=>'<label class="pdf-option"><input type="radio" name="pdf-answer" value="'+esc(o.key)+'" '+(answers[current]===o.key?"checked":"")+'> <b>'+esc(o.key)+'.</b> '+esc(o.text)+'</label>').join(""):'<p class="pdf-muted">No MCQ options were confidently detected. Use the optional original page reference to read the full question.</p>';
 $("options").querySelectorAll("input").forEach(el=>el.onchange=()=>{answers[current]=el.value;renderPalette();});
 $("markBtn").textContent=marked[current]?"Unmark review":"Mark for review";renderPalette();renderTimer();
}
function renderPalette(){$("palette").innerHTML=questions.map((q,i)=>'<button class="'+(i===current?"active ":"")+(answers[i]?"answered ":"")+'" data-i="'+i+'">'+(i+1)+(marked[i]?" ★":"")+'</button>').join("");$("palette").querySelectorAll("button").forEach(b=>b.onclick=()=>{current=+b.dataset.i;renderTest();});}
$("prevBtn").onclick=()=>{if(current>0){current--;renderTest();}};
$("saveNextBtn").onclick=()=>{if(current<questions.length-1){current++;renderTest();}};
$("markBtn").onclick=()=>{marked[current]=!marked[current];renderTest();};
$("clearBtn").onclick=()=>{answers[current]=null;renderTest();};
$("submitBtn").onclick=()=>{if(confirm("Submit this test now?"))submit();};
function submit(){clearInterval(tick);hide("testPanel");show("resultPanel");const keyCount=questions.filter(q=>q.answer).length,correct=questions.filter((q,i)=>q.answer&&answers[i]===q.answer).length,wrong=questions.filter((q,i)=>q.answer&&answers[i]&&answers[i]!==q.answer).length,unanswered=answers.filter(a=>!a).length;
 $("resultStats").innerHTML='<span><b>'+questions.length+'</b><br>Total questions</span><span><b>'+answers.filter(Boolean).length+'</b><br>Attempted</span><span><b>'+unanswered+'</b><br>Unanswered</span>'+(keyCount?'<span><b>'+correct+'</b><br>Correct</span><span><b>'+wrong+'</b><br>Wrong</span><span><b>'+keyCount+'</b><br>Answer key entries</span>':'<span><b>Not available</b><br>Score (no answer key)</span>');
 $("answerReview").innerHTML=questions.map((q,i)=>'<div class="editq"><b>Q'+(i+1)+'</b><p>'+esc(q.text)+'</p><p>Your answer: <b>'+(answers[i]||"Not answered")+'</b> · Key: <b>'+(q.answer||"Not provided")+'</b></p></div>').join("");
}
$("newTestBtn").onclick=()=>{questions=[];answers=[];marked=[];hide("resultPanel");show("uploadPanel");$("pdfFile").value="";$("convertBtn").disabled=true;$("progressBar").style.width="0";$("status").textContent="";};

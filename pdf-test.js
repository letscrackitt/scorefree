import * as pdfjsLib from "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs";
const $=id=>document.getElementById(id);
let questions=[],answers=[],marked=[],current=0,seconds=0,tick=null,pdfPages=[];
const GEMINI_WORKER_URL = "https://scorefree.gold24cc.workers.dev";
let pageImageMap = new Map();
const show=(id)=>$(id).classList.remove("pdf-hide"),hide=(id)=>$(id).classList.add("pdf-hide");
$("pdfFile").addEventListener("change",()=>{$("convertBtn").disabled=!$("pdfFile").files.length;$("status").textContent="";});
function setStatus(s,p){$("status").textContent=s;if(p!==undefined)$("progressBar").style.width=p+"%";}
function clean(s){return s.replace(/[ \t]+/g," ").replace(/\n{3,}/g,"\n\n").trim();}
function extractPageText(items){
 const rows=[];
 for(const item of items){
  const value=String(item.str||"").trim();
  if(!value)continue;
  const x=Number(item.transform?.[4]||0),y=Number(item.transform?.[5]||0);
  let row=rows.find(r=>Math.abs(r.y-y)<2.5);
  if(!row){row={y,parts:[]};rows.push(row);}
  row.parts.push({x,value});
 }
 rows.sort((a,b)=>b.y-a.y);
 return clean(rows.map(row=>row.parts.sort((a,b)=>a.x-b.x).map(p=>p.value).join(" ")).join("\n"));
}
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
 if(GEMINI_WORKER_URL.includes("PASTE_YOUR_CLOUDFLARE")){setStatus("Gemini is ready in the code, but the Cloudflare Worker URL has not been connected yet. Follow GEMINI-WORKER-SETUP.md to deploy it, then add its URL to pdf-test.js.");return;}
 $("convertBtn").disabled=true;pageImageMap=new Map();questions=[];
 try{
  const data=new Uint8Array(await file.arrayBuffer()),pdf=await pdfjsLib.getDocument({data}).promise;
  const batchSize=6;let previousContext="",total=0;
  for(let first=1;first<=pdf.numPages;first+=batchSize){
   const last=Math.min(pdf.numPages,first+batchSize-1),batch=[];
   setStatus("Preparing pages "+first+"–"+last+" of "+pdf.numPages+"…",Math.round((first-1)/pdf.numPages*90));
   for(let n=first;n<=last;n++){
    const page=await pdf.getPage(n);
    const textContent=await page.getTextContent();
    const pageText=extractPageText(textContent.items);
    const visualHint=/graph|chart|table|caselet|data set|following data|pie|bar diagram|line graph|arrangement|seating|floor|box|month|year|production|sales|students|employees|machines|schedule/i.test(pageText);
    const needsImage=pageText.length<100 || visualHint;
    let dataUrl=null;
    if(needsImage){
     const viewport=page.getViewport({scale:1.15}),canvas=document.createElement("canvas"),ctx=canvas.getContext("2d",{alpha:false});
     canvas.width=viewport.width;canvas.height=viewport.height;
     await page.render({canvasContext:ctx,viewport}).promise;
     dataUrl=canvas.toDataURL("image/jpeg",0.62);
     pageImageMap.set(n,{page:n,image:dataUrl});
     canvas.width=1;canvas.height=1;
    }
    batch.push({page:n,text:pageText,data:dataUrl});
   }
   setStatus("Extracting question text from pages "+first+"–"+last+"…",Math.round(last/pdf.numPages*90));
   const response=await fetch(GEMINI_WORKER_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({pages:batch,previousContext})});
   const payload=await response.json().catch(()=>({error:"The Worker returned an unreadable response."}));
   if(!response.ok)throw new Error(payload.error||("Gemini request failed ("+response.status+")."));
   if(!Array.isArray(payload.questions))throw new Error("Gemini did not return a valid question list for pages "+first+"–"+last+".");
   previousContext=String(payload.continuation_context||previousContext).slice(-5000);
   for(const item of payload.questions){
    const pageNo=Number(item.source_page)||first,setPages=(Array.isArray(item.set_pages)?item.set_pages:[]).map(Number).filter(n=>Number.isFinite(n)&&n>0);
    const optionList=Array.isArray(item.options)?item.options.map((o,i)=>({key:String(o.label||String.fromCharCode(65+i)).replace(/[.)]/g,"").trim().toUpperCase(),text:String(o.text||"").trim()})).filter(o=>o.text):[];
    const directions=String(item.set_directions||"").trim(),group=String(item.set_id||"").trim();
    questions.push({number:questions.length+1,text:String(item.question_text||"").trim(),options:optionList,context:directions,setId:group?("batch"+first+"-"+group):null,contextPages:[],setPageNumbers:setPages,sourcePages:[],sourcePageNo:pageNo,answer:item.answer?String(item.answer).trim().toUpperCase():null,explanation:item.explanation?String(item.explanation):null,questionType:String(item.question_type||"")});
   }
   total+=payload.questions.length;if(total>500)throw new Error("More than 500 questions were detected. Please split this PDF into smaller papers.");
  }
  questions=questions.filter(q=>q.text&&q.text.length>2);\n  questions.forEach(q=>{q.contextPages=(q.setPageNumbers||[]).map(n=>pageImageMap.get(n)).filter(Boolean);});
  if(!questions.length)throw new Error("Gemini could read the pages but could not identify any actual questions. Try a clearer PDF or split it into smaller sections.");
  answers=questions.map(()=>null);marked=questions.map(()=>false);
  $("detectedCount").textContent=questions.length+" questions detected · estimated time "+estimateTime(questions)+" minutes · Gemini AI extraction";
  renderReview();hide("uploadPanel");show("reviewPanel");setStatus("Done — review the extracted questions and set groupings before starting.",100);
 }catch(e){console.error(e);setStatus("PDF conversion failed: "+(e.message||"Unknown error")+". You can retry; your PDF has not been saved by ScoreFree.");$("convertBtn").disabled=false;}
};
function renderReview(){
 $("reviewList").innerHTML=questions.map((q,i)=>'<div class="editq"><b>Question '+(i+1)+' · '+esc(q.questionType||"Question")+' · page '+(q.sourcePageNo||"?")+'</b><textarea data-q="'+i+'" class="qedit">'+esc(q.text)+'</textarea><div class="pdf-muted">'+q.options.length+' options · '+(q.context?"Shared directions: "+esc(q.context.slice(0,160)):"No shared directions detected")+'</div>'+q.options.map((o,k)=>'<label>Option '+esc(o.key)+'<input type="text" data-opt-q="'+i+'" data-opt="'+k+'" value="'+esc(o.text)+'"></label>').join("")+'<label>Answer key (optional)<input type="text" maxlength="1" data-a="'+i+'" value="'+(q.answer||"")+'"></label></div>').join("");
}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
$("backBtn").onclick=()=>{hide("reviewPanel");show("uploadPanel");};
$("startBtn").onclick=()=>{
 document.querySelectorAll(".qedit").forEach(el=>questions[+el.dataset.q].text=el.value);
 document.querySelectorAll("[data-a]").forEach(el=>questions[+el.dataset.a].answer=el.value.trim().toUpperCase()||null);
 document.querySelectorAll("[data-opt-q]").forEach(el=>{const q=questions[+el.dataset.optQ];if(q&&q.options[+el.dataset.opt])q.options[+el.dataset.opt].text=el.value;});
 current=0;seconds=estimateTime(questions)*60;hide("reviewPanel");show("testPanel");renderTest();clearInterval(tick);tick=setInterval(()=>{seconds--;renderTimer();if(seconds<=0)submit();},1000);
};
function renderTimer(){const m=Math.floor(seconds/60),s=seconds%60;$("timer").textContent=String(m).padStart(2,"0")+":"+String(s).padStart(2,"0");}
function getSetHeading(q){
 const source=(q.context||"");
 const range=source.match(/(?:directions?|comprehension|questions?)\s*\(?\s*(?:que(?:stion)?\s*no\.?\s*)?(\d+)\s*[-–to]+\s*(\d+)\s*\)?/i)
  || source.match(/(?:que(?:stion)?\s*no\.?|q\.)\s*(\d+)\s*[-–to]+\s*(\d+)/i);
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
 $("sourcePages").innerHTML="";
 $("options").innerHTML=q.options.length?q.options.map(o=>'<label class="pdf-option"><input type="radio" name="pdf-answer" value="'+esc(o.key)+'" '+(answers[current]===o.key?"checked":"")+'> <b>'+esc(o.key)+'.</b> '+esc(o.text)+'</label>').join(""):'<p class="pdf-muted">No MCQ options were confidently detected. The question could not be separated into options. Please check the extracted text in review.</p>';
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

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
function extractLocalQuestions(page){
 const raw=clean(page.text||"");
 if(!raw||raw.length<40)return null;
 // Keep charts, tables, caselets, puzzles and scanned/ambiguous pages on the AI path.
 if(/graph|chart|table|caselet|data set|following data|pie|bar diagram|line graph|arrangement|seating|floor|box|month|year|production|sales|students|employees|machines|schedule|figure|diagram|below data|given data|directions|study the following|read the following|information is given/i.test(raw))return null;
 const parsed=splitQuestions(raw);
 if(!parsed.length)return null;
 // Local extraction is used only when every detected question has a clear stem and at least three separate options.
 if(parsed.some(q=>q.text.trim().length<12||q.options.length<3||q.options.length>5))return null;
 if(parsed.some(q=>q.context&&q.context.trim().length>0))return null;
 return parsed.map(q=>({
  number:q.number,
  text:q.text.trim(),
  options:q.options.map(o=>({key:o.key,text:o.text.trim()})),
  context:"",
  sourcePageNo:page.page,
  answer:null,
  explanation:null,
  questionType:"Locally extracted"
 }));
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
async function requestBatch(batch, previousContext, batchLabel){
 const maxAttempts=4;
 for(let attempt=1;attempt<=maxAttempts;attempt++){
  let response;
  try{
   response=await fetch(GEMINI_WORKER_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({pages:batch,previousContext})});
  }catch(networkError){
   if(attempt===maxAttempts)throw new Error("Could not reach ScoreFree's AI service after several attempts. "+(networkError.message||""));
   const wait=Math.min(15000,2000*Math.pow(2,attempt-1));
   setStatus("Connection interrupted. Retrying "+batchLabel+" in "+Math.ceil(wait/1000)+" seconds…");
   await new Promise(resolve=>setTimeout(resolve,wait));
   continue;
  }
  const payload=await response.json().catch(()=>({error:"The AI service returned an unreadable response."}));
  if(response.ok){
   if(!Array.isArray(payload.questions))throw new Error("The AI service returned an invalid question list for "+batchLabel+".");
   return payload;
  }
  const detail=String(payload.error||"");
  const quotaExhausted=/per.day|daily quota|requests per day|limit: 0|billing|spend cap|prepay|quota exceeded/i.test(detail);
  if(response.status===429&&quotaExhausted){
   throw new Error("Cloudflare Workers AI's free daily allowance or quota has been reached. Waiting will not fix a daily quota or billing limit. Check the project's Usage and Rate Limits in Google AI Studio. Details: "+detail);
  }
  if((response.status===429||response.status===503||response.status>=500)&&attempt<maxAttempts){
   const retryMatch=detail.match(/retry(?:\s+in)?\s*([0-9.]+)\s*s/i);
   const wait=retryMatch?Math.min(60000,Math.max(3000,Math.ceil(Number(retryMatch[1])*1000))):Math.min(30000,3000*Math.pow(2,attempt-1));
   setStatus("Cloudflare Workers AI returned HTTP "+response.status+" for "+batchLabel+". Details: "+detail+" Retrying in "+Math.ceil(wait/1000)+" seconds…");
   await new Promise(resolve=>setTimeout(resolve,wait));
   continue;
  }
  throw new Error((detail||("Cloudflare AI request failed ("+response.status+")."))+" ["+batchLabel+"]");
 }
 throw new Error("Could not process "+batchLabel+".");
}
function looksLikeSharedPage(text){
 return /directions?|instructions?|read the following|study the following|following table|following graph|following chart|data interpretation|caselet|passage|paragraph|arrangement|seating|floor|box|schedule|pie chart|bar graph|line graph|table below|given data/i.test(text||"");
}
function findQuestionStarts(text){
 const lines=String(text||"").split(/\n/), found=[];
 const re=/^\s*(?:Q(?:uestion)?\s*)?(\d{1,3})[.)]\s+(.{3,})\s*$/i;
 for(let i=0;i<lines.length;i++){const m=lines[i].match(re);if(m&&Number(m[1])>=1&&Number(m[1])<=200)found.push({line:i,number:Number(m[1])});}
 if(found.length>1){let sequential=0;for(let i=1;i<found.length;i++)if(found[i].number===found[i-1].number+1)sequential++;if(!sequential)return [];}
 return found;
}
function buildImageQuestions(pages){
 const output=[];let activeDirections=[];let activeSet=0;
 const blankOptions=["A","B","C","D","E"].map(key=>({key,text:""}));
 for(const page of pages){
  const starts=findQuestionStarts(page.text),shared=looksLikeSharedPage(page.text),ref=page.imageRef;
  if(!starts.length){
   if(shared&&ref){activeSet++;activeDirections=[ref];}
   else if((page.text||"").trim().length>30||ref){output.push({text:"Read the question and printed answer choices in the PDF image on the left. Select A–E here.",options:blankOptions,context:"",setId:null,contextPages:activeDirections.slice(),setPageNumbers:[],sourcePageNo:page.page,questionImage:ref,answer:null,questionType:"PDF image"});}
   continue;
  }
  if(shared&&ref&&!activeDirections.some(p=>p.page===page.page)){activeSet++;activeDirections=[ref];}
  for(const start of starts){output.push({text:"Read the question and printed answer choices in the PDF image on the left. Select A–E here.",options:blankOptions,context:activeDirections.length?"Shared directions / set material — refer to the image(s) on the left.":"",setId:activeDirections.length?"set-"+activeSet:null,contextPages:activeDirections.slice(),setPageNumbers:[],sourcePageNo:page.page,questionImage:ref,answer:null,questionType:"PDF image"});}
 }
 return output;
}
$("convertBtn").onclick=async()=>{
 const file=$("pdfFile").files[0];if(!file)return;
 $("convertBtn").disabled=true;setStatus("Opening PDF…",1);pageImageMap=new Map();questions=[];
 try{
  if(file.type!=="application/pdf"&&!file.name.toLowerCase().endsWith(".pdf"))throw new Error("Please choose a PDF file.");
  if(file.size===0)throw new Error("The selected PDF is empty.");
  if(file.size>25*1024*1024)throw new Error("This PDF is larger than 25 MB. Please split it into smaller files.");
  const data=new Uint8Array(await file.arrayBuffer());let pdf;
  try{pdf=await pdfjsLib.getDocument({data}).promise;}catch(e){throw new Error("ScoreFree could not read this PDF. "+(e.message||""));}
  const allPages=[];
  for(let n=1;n<=pdf.numPages;n++){
   const page=await pdf.getPage(n),content=await page.getTextContent(),pageText=extractPageText(content.items);
   const viewport=page.getViewport({scale:1.35}),canvas=document.createElement("canvas"),ctx=canvas.getContext("2d",{alpha:false});
   canvas.width=viewport.width;canvas.height=viewport.height;await page.render({canvasContext:ctx,viewport}).promise;
   const imageRef={page:n,image:canvas.toDataURL("image/jpeg",0.78)};pageImageMap.set(n,imageRef);
   allPages.push({page:n,text:pageText,imageRef});canvas.width=1;canvas.height=1;
   if(n%3===0||n===pdf.numPages)setStatus("Preparing original PDF page images: "+n+" of "+pdf.numPages+"…",Math.round(n/pdf.numPages*75));
  }
  if(!allPages.length)throw new Error("No readable pages were found in this PDF.");
  questions=buildImageQuestions(allPages);
  if(!questions.length)throw new Error("No question pages could be identified in this PDF.");
  if(questions.length>500)throw new Error("More than 500 questions were detected. Please split this PDF.");
  questions.forEach((q,i)=>q.number=i+1);answers=questions.map(()=>null);marked=questions.map(()=>false);
  current=0;seconds=Math.max(5,Math.ceil(questions.length*1.25))*60;
  hide("uploadPanel");show("testPanel");renderTest();clearInterval(tick);
  tick=setInterval(()=>{seconds--;renderTimer();if(seconds<=0)submit();},1000);
  setStatus("Image-based test created: "+questions.length+" questions · original PDF pages retained · estimated time "+Math.ceil(seconds/60)+" minutes.",100);
 }catch(e){console.error(e);setStatus("Could not create test: "+(e.message||"Unknown error")+". Your PDF has not been saved. You can retry.");$("convertBtn").disabled=false;}
};
function renderReview(){
 $("reviewList").innerHTML=questions.map((q,i)=>'<div class="editq"><b>Question '+(i+1)+' · '+esc(q.questionType||"Question")+' · page '+(q.sourcePageNo||"?")+'</b><textarea data-q="'+i+'" class="qedit">'+esc(q.text)+'</textarea><div class="pdf-muted">'+q.options.length+' options · '+(q.context?"Shared directions: "+esc(q.context.slice(0,160)):"No shared directions detected")+'</div>'+q.options.map((o,k)=>'<label>Option '+esc(o.key)+'<input type="text" data-opt-q="'+i+'" data-opt="'+k+'" value="'+esc(o.text)+'"></label>').join("")+'<label>Answer key (optional)<input type="text" maxlength="1" data-a="'+i+'" value="'+(q.answer||"")+'"></label></div>').join("");
}
function esc(s){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}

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
 $("questionSetLabel").textContent="Question "+(current+1)+" · Original PDF page "+(q.sourcePageNo||"?");
 $("setContext").textContent=q.context||"No separate shared directions page was detected. Read the question and printed choices in the PDF image on the left, then select A–E here.";
 $("setContext").classList.toggle("pdf-hide",!q.context);
 $("contextVisuals").innerHTML=(q.contextPages||[]).map(p=>'<div class="pdf-muted">Shared directions / set material · PDF page '+p.page+'</div><img class="pdf-context-image" alt="Shared directions, DI chart, puzzle or passage from PDF page '+p.page+'" src="'+p.image+'">').join("");
 $("sourcePages").innerHTML=q.questionImage?'<img class="pdf-question-image" alt="Original PDF page '+q.sourcePageNo+'" src="'+q.questionImage.image+'">':"";
 const heading=getSetHeading(q);
 const headingEl=document.getElementById("contextSetHeading");
 if(headingEl)headingEl.textContent=heading;
 if(!q.contextPages||!q.contextPages.length){$("contextVisuals").innerHTML="";}

 $("options").innerHTML=q.options.length?q.options.map(o=>'<label class="pdf-option"><input type="radio" name="pdf-answer" value="'+esc(o.key)+'" '+(answers[current]===o.key?"checked":"")+'><b>'+esc(o.key)+'.</b> '+(o.text?esc(o.text):'<span class="pdf-muted">Choose this answer from the PDF image</span>')+'</label>').join(""):'<p class="pdf-muted">No answer choices were found. Refer to the PDF image.</p>';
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

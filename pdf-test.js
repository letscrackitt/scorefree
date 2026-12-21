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
$("convertBtn").onclick=async()=>{
 const file=$("pdfFile").files[0];if(!file)return;
 $("convertBtn").disabled=true;setStatus("Opening PDF…",1);pageImageMap=new Map();questions=[];
 try{
  if(GEMINI_WORKER_URL.includes("PASTE_YOUR_CLOUDFLARE"))throw new Error("The ScoreFree AI service has not been connected yet.");
  if(file.type!=="application/pdf"&&!file.name.toLowerCase().endsWith(".pdf"))throw new Error("Please choose a PDF file.");
  if(file.size===0)throw new Error("The selected PDF is empty.");
  if(file.size>25*1024*1024)throw new Error("This PDF is larger than 25 MB. Please split it into smaller files.");
  const data=new Uint8Array(await file.arrayBuffer());
  let pdf;
  try{pdf=await pdfjsLib.getDocument({data}).promise;}
  catch(pdfError){throw new Error("ScoreFree could not read this PDF. It may be password-protected, damaged, or unsupported. "+(pdfError.message||""));}
  const batchSize=6,allPages=[];
  // First pass: extract all selectable text locally and render only pages likely to contain visuals/scans.
  for(let n=1;n<=pdf.numPages;n++){
   const page=await pdf.getPage(n);
   const textContent=await page.getTextContent();
   const pageText=extractPageText(textContent.items);
   const visualHint=/graph|chart|table|caselet|data set|following data|pie|bar diagram|line graph|arrangement|seating|floor|box|month|year|production|sales|students|employees|machines|schedule|figure|diagram|below data|given data/i.test(pageText);
   const needsImage=pageText.length<100||visualHint;
   let dataUrl=null;
   if(needsImage){
    const viewport=page.getViewport({scale:1.1}),canvas=document.createElement("canvas"),ctx=canvas.getContext("2d",{alpha:false});
    canvas.width=viewport.width;canvas.height=viewport.height;
    await page.render({canvasContext:ctx,viewport}).promise;
    dataUrl=canvas.toDataURL("image/jpeg",0.58);
    pageImageMap.set(n,{page:n,image:dataUrl});
    canvas.width=1;canvas.height=1;
   }
   allPages.push({page:n,text:pageText,data:dataUrl});
   if(n%5===0||n===pdf.numPages)setStatus("Reading PDF locally: page "+n+" of "+pdf.numPages+"… ("+(pageText.length?"text extracted":"image/scan check")+")",Math.round(n/pdf.numPages*35));
  }
  const readablePages=allPages.filter(p=>p.text.trim()).length;
  const visualPages=allPages.filter(p=>p.data).length;
  if(!readablePages&&!visualPages)throw new Error("PDF opened ("+pdf.numPages+" pages), but every page was blank or could not be rendered. This file may contain unsupported or damaged page content. Please try exporting it again as a standard PDF.");
  if(!readablePages&&visualPages)setStatus("This appears to be a scanned PDF. Cloudflare AI will read the rendered page images; this may take longer.",35);
  // Extract clearly numbered text-only MCQs locally. Send only ambiguous, visual or scanned pages to Cloudflare Workers AI.
  const localQuestions=[],aiPages=[];
  for(const page of allPages){
   const local=extractLocalQuestions(page);
   if(local)localQuestions.push(...local);
   else aiPages.push(page);
  }
  setStatus("Local extraction found "+localQuestions.length+" clear text questions; "+aiPages.length+" pages need AI analysis.",35);
  // Batch only pages that could not be safely parsed locally.
  const batches=[];
  for(let i=0;i<aiPages.length;i+=batchSize){
   const batch=aiPages.slice(i,i+batchSize);
   const originalIndex=allPages.findIndex(p=>p.page===batch[0].page);
   const prior=allPages.slice(Math.max(0,originalIndex-3),originalIndex).map(p=>"PDF PAGE "+p.page+":\n"+(p.text||"[No selectable text]")).join("\n\n").slice(-8000);
   batches.push({pages:batch,previousContext:prior||"No earlier pages.",first:batch[0].page,last:batch[batch.length-1].page});
  }
  const results=new Array(batches.length);
  // Send one request at a time. This protects low-tier API projects from self-inflicted RPM spikes.
  for(let index=0;index<batches.length;index++){
   const b=batches[index];
   setStatus("AI extracting questions: batch "+(index+1)+" of "+batches.length+" (pages "+b.first+"–"+b.last+")…",35+Math.round(index/batches.length*60));
   results[index]=await requestBatch(b.pages,b.previousContext,"pages "+b.first+"–"+b.last);
   setStatus("AI extracted batch "+(index+1)+" of "+batches.length+".",35+Math.round((index+1)/batches.length*60));
  }
  const extracted=localQuestions.map(q=>({
   number:0,text:q.text,options:q.options,context:q.context,setId:null,contextPages:[],setPageNumbers:[],sourcePages:[],sourcePageNo:q.sourcePageNo,answer:null,explanation:null,questionType:q.questionType
  }));
  for(let i=0;i<results.length;i++){
   const batch=batches[i],payload=results[i];
   for(const item of payload.questions){
    const pageNo=Number(item.source_page)||batch.first;
    const setPages=(Array.isArray(item.set_pages)?item.set_pages:[]).map(Number).filter(n=>Number.isFinite(n)&&n>0);
    const optionList=Array.isArray(item.options)?item.options.map((o,k)=>({key:String(o.label||String.fromCharCode(65+k)).replace(/[.)]/g,"").trim().toUpperCase(),text:String(o.text||"").trim()})).filter(o=>o.text):[];
    const directions=String(item.set_directions||"").trim(),group=String(item.set_id||"").trim();
    extracted.push({number:0,text:String(item.question_text||"").trim(),options:optionList,context:directions,setId:group?("page"+pageNo+"-"+group):null,contextPages:[],setPageNumbers:setPages,sourcePages:[],sourcePageNo:pageNo,answer:item.answer?String(item.answer).trim().toUpperCase():null,explanation:item.explanation?String(item.explanation):null,questionType:String(item.question_type||"")});
   }
  }
  // Remove duplicate questions caused by the one-page overlap, retaining the richer extraction.
  extracted.sort((a,b)=>a.sourcePageNo-b.sourcePageNo);
  const unique=[];
  const normalizeQuestion=t=>String(t||"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  for(const q of extracted){
   if(!q.text||q.text.length<=2)continue;
   const signature=normalizeQuestion(q.text);
   const existing=unique.find(x=>x.sourcePageNo===q.sourcePageNo&&normalizeQuestion(x.text)===signature);
   if(!existing)unique.push(q);
   else{
    if(q.options.length>existing.options.length)existing.options=q.options;
    if(q.context.length>existing.context.length)existing.context=q.context;
    existing.setPageNumbers=[...new Set([...existing.setPageNumbers,...q.setPageNumbers])];
    if(!existing.answer&&q.answer)existing.answer=q.answer;
   }
  }
  questions=unique;
  questions.forEach((q,i)=>{q.number=i+1;q.contextPages=(q.setPageNumbers||[]).map(n=>pageImageMap.get(n)).filter(Boolean);});
  if(questions.length>500)throw new Error("More than 500 questions were detected. Please split this PDF into smaller papers.");
  if(!questions.length)throw new Error("Cloudflare AI could read the pages but could not identify any actual questions. Try a clearer PDF or split it into smaller sections.");
  answers=questions.map(()=>null);marked=questions.map(()=>false);
  current=0;seconds=estimateTime(questions)*60;
  hide("uploadPanel");show("testPanel");renderTest();
  clearInterval(tick);tick=setInterval(()=>{seconds--;renderTimer();if(seconds<=0)submit();},1000);
  setStatus("Test created: "+questions.length+" questions · estimated time "+estimateTime(questions)+" minutes.",100);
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

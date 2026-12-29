#!/usr/bin/env node
// Real View, CLI, connector, native adapter and browser. Only the agent and
// GitHub are simulated. No credentials or non-local traffic are used.
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { findChrome, launchChrome } from "./viewer-page-load-smoke.mjs";
import { buildCLI, createRunDir, makeRunCommand, startViewServer, stopProcess, readBody } from "./support/view-smoke-harness.mjs";

const repoRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../..");
const cli=path.join(repoRoot,"test/e2e/.bin/archetipo");
const fakeCodex=path.join(repoRoot,"test/e2e/support/fake-codex.mjs");
const enterprise=process.argv.includes("--enterprise");
const checks=[];
const ok=text=>{checks.push(text);console.log("✓ "+text);};
const timeout=25000;
async function until(fn,label){
 const end=Date.now()+timeout;
 while(Date.now()<end){if(await fn())return;await delay(40);}
 throw new Error("Timeout: "+label);
}
async function controlServer(){
 const queue=[],received=[];
 const server=http.createServer(async(req,res)=>{
  res.setHeader("Content-Type","application/json");
  if(new URL(req.url,"http://localhost").pathname==="/next"){res.end(JSON.stringify(queue.shift()||{kind:"none"}));return;}
  if(req.url==="/received"){received.push(JSON.parse(await readBody(req)));res.end("{}");return;}
  res.writeHead(404);res.end("{}");
 });
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 return {queue,received,url:"http://127.0.0.1:"+server.address().port,close:()=>new Promise(resolve=>server.close(resolve))};
}
async function fakeGhMain(){
 const fs=await import("node:fs/promises");
 const {execFileSync}=await import("node:child_process");
 const statePath=process.env.FAKE_GH_STATE;
 let state;
 try{state=JSON.parse(await fs.readFile(statePath,"utf8"));}catch{state={pr:null,creates:0};}
 const args=process.argv.slice(2);
 if(args[0]==="api"&&args[1]==="repos/{owner}/{repo}/issues/128/comments?per_page=100"&&args.includes("--paginate")){
  console.log("[]");
  console.log(JSON.stringify(state.comments));
  return;
 }
 if(args[0]!=="pr")throw new Error("Unexpected gh command");
 const {readFileSync}=await import("node:fs");
 function readBody(){
  if(args[args.indexOf("--body-file")+1]!=="-")throw new Error("Expected PR text on stdin");
  const body=readFileSync(0,"utf8");
  if(!body||body.length>65536)throw new Error("Body is too long (maximum is 65536 characters)");
  return body;
 }
 if(args[1]==="create"){
  if(state.pr)throw new Error("Duplicate PR creation");
  state.body=readBody();
  if(!state.attempted){
   state.attempted=true;
   await fs.writeFile(statePath,JSON.stringify(state));
   throw new Error("Connection lost before PR creation");
  }
  state.creates++;
  state.comments=[];
  state.pr={number:128,url:"https://github.com/example/product/pull/128",state:"OPEN",headRefOid:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()};
  await fs.writeFile(statePath,JSON.stringify(state));
  console.log(state.pr.url);
 }else if(args[1]==="comment"&&args[2]==="128"){
  state.comments.push({body:readBody().trim().replaceAll("\n","\r\n")});
  await fs.writeFile(statePath,JSON.stringify(state));
  if(state.comments.length===1)throw new Error("Connection lost after comment creation");
 }else if(args[1]==="list")console.log(JSON.stringify(state.pr?[{...state.pr,body:state.body}]:[]));
 else if(args[1]==="view")console.log(JSON.stringify(state.pr));
 else throw new Error("Unexpected gh operation");
}
const story=(format)=>({code:"US-001",title:"Esportare i clienti in "+format,epic:{code:"EP-001",title:"Esportazione clienti"},priority:"MEDIUM",points:3,status:"TODO",scope:"MVP",blocked_by:[],body:"## User story\nCome responsabile commerciale voglio esportare i clienti.\n## Dimostrazione\nApro un file "+format+" con i clienti.\n## Criteri\n- [ ] Il file contiene solo i clienti attesi."});
const taskBody="## Objective\nImplement the agreed result.\n## Context\nhello.txt\n## Allowed changes\nhello.txt\n## Steps\n1. Apply the accepted change.\n## Verification\nRead the resulting file.\n## Done\nThe expected content is present.\n## Blockers\nNone.";

async function main(){
 if(process.platform==="win32"){console.log("SKIP: fake agent uses a POSIX shebang");return;}
 const chrome=await findChrome(process.env.ARCHETIPO_CHROME);
 if(!chrome)throw new Error("Chrome required: set ARCHETIPO_CHROME");
 const runDir=await createRunDir(path.join(repoRoot,enterprise?"test/workspaces/enterprise-product-view-smoke":"test/workspaces/chat-first-view-smoke"));
 const sandbox=path.join(runDir,"sandbox"),bin=path.join(runDir,"bin"),ghState=path.join(runDir,"github.json");
 await fs.mkdir(sandbox,{recursive:true});await fs.mkdir(bin,{recursive:true});
 const control=await controlServer();
 const env={...process.env,ARCHETIPO_DATA_DIR:repoRoot,ARCHETIPO_STATE_DIR:path.join(runDir,"state"),FAKE_CODEX_CONTROL:control.url,FAKE_GH_STATE:ghState,PATH:bin+path.delimiter+process.env.PATH};
 const run=makeRunCommand(env);
 await fs.writeFile(path.join(bin,"gh"),"#!/usr/bin/env node\n("+fakeGhMain.toString()+")().catch(e=>{console.error(e.message);process.exit(1)});\n",{mode:0o755});
 let view,browser,page,failure,incrementRoot;
 try{
  await buildCLI(cli,repoRoot,run);
  await run("init",cli,["init","--tool","codex","--connector","file","--yes"],{cwd:sandbox});
  await fs.appendFile(path.join(sandbox,".archetipo/config.yaml"),"\nexecution:\n  default_provider:\n    id: codex\n    config:\n      command: "+JSON.stringify(fakeCodex)+"\n      model: gpt-fake\n      sandbox: workspace-write\n");
  await fs.writeFile(path.join(sandbox,"hello.txt"),"originale\n");
  await fs.mkdir(path.join(sandbox,"scripts/archetipo"),{recursive:true});
  await fs.copyFile(path.join(repoRoot,"test/e2e/support/managed-resource.mjs"),path.join(sandbox,"scripts/archetipo/managed-resource.mjs"));
  const resourceCommand=action=>({name:action,argv:[process.execPath,"scripts/archetipo/managed-resource.mjs",action],timeout_seconds:10});
  const environmentInput=path.join(runDir,"environment.json");
  await fs.writeFile(environmentInput,JSON.stringify({version:1,ports:["DATABASE"],resources:[{name:"database",start:resourceCommand("start"),probe:resourceCommand("probe"),stop:resourceCommand("stop"),stopped:resourceCommand("stopped")}],probe:[{name:"ready",argv:[process.execPath,"--version"],timeout_seconds:10}],checks:{export:{name:"export",argv:[process.execPath,"-e","const fs=require('fs');if(!fs.readFileSync('hello.txt','utf8').includes('Clienti in CSV'))process.exit(1)"],timeout_seconds:10,inputs:["hello.txt"],cache:true,during_preview:true}}}));
  await run("environment-configure",cli,["execution","environment","configure","--file",environmentInput],{cwd:sandbox});
  await fs.writeFile(path.join(sandbox,"scripts/archetipo/preview.mjs"),'import http from "node:http"; http.createServer((req,res)=>res.end("Preview fixture")).listen(Number(process.argv[2]),"127.0.0.1");\n');
  const previewInput=path.join(runDir,"preview.json");
  await fs.writeFile(previewInput,JSON.stringify({version:1,directory:".",argv:[process.execPath,"scripts/archetipo/preview.mjs","{port}"],url:"http://127.0.0.1:{port}",prepare_environment:true}));
  await run("preview-configure",cli,["execution","preview","configure","--file",previewInput],{cwd:sandbox});
  await run("environment-publish",cli,["execution","environment","publish","--asset","scripts/archetipo/preview.mjs","--asset","scripts/archetipo/managed-resource.mjs"],{cwd:sandbox});
  if(enterprise){
   const payload=path.join(runDir,"story.json");
   await fs.writeFile(payload,JSON.stringify({specs:[story("CSV")]}));
   await run("enterprise-story",cli,["spec","add","--file",payload],{cwd:sandbox});
  }
  await fs.writeFile(path.join(sandbox,".gitignore"),".agents/\n");
  const git=async(args,cwd=sandbox)=>(await run("git","git",args,{cwd})).stdout.trim();
  await git(["init","-b","main"]);await git(["config","user.email","tests@example.test"]);await git(["config","user.name","Tests"]);
  await git(["add",".gitignore","hello.txt",".archetipo/config.yaml",".archetipo/shared-runtime.md",".archetipo/backlog.yaml",".archetipo/environment.json",".archetipo/preview.json","scripts/archetipo"]);
  if(enterprise)await git(["add",".archetipo/specs"]);
  await git(["commit","-m","initial"]);
  const baseline=await git(["rev-parse","HEAD"]);
  const bare=path.join(runDir,"origin.git");await fs.mkdir(bare);await git(["init","--bare"],bare);
  await git(["remote","add","origin",bare]);await git(["push","-u","origin","main"]);
  view=await startViewServer(cli,sandbox,env,"/api/board");
  browser=await launchChrome(chrome,path.join(runDir,"chrome"));page=await browser.newPage();
  const exceptions=[];page.on("Runtime.exceptionThrown",e=>exceptions.push(e.exceptionDetails));
  await page.send("Runtime.enable");await page.send("Page.enable");
  await page.send("Page.navigate",{url:view.url});await page.once("Page.loadEventFired",timeout,"page load");
  await page.waitFor(`!!document.querySelector(".conv-work-home .conv-composer-input:not(:disabled)")`,timeout,"chat-first composer");
  await fs.writeFile(path.join(runDir,"home.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await page.send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:false});
  assert.ok(await page.evaluate("document.documentElement.scrollWidth<=innerWidth"),"mobile home overflow");
  await fs.writeFile(path.join(runDir,"home-mobile.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
  await page.send("Emulation.clearDeviceMetricsOverride");
  if(enterprise){
   await page.evaluate(`document.querySelector('[data-shell-view="board"]').click()`);
   await page.waitFor(`!!document.querySelector('.card[data-code="US-001"]')`,timeout,"original enterprise story");
   await page.evaluate(`document.querySelector('.card[data-code="US-001"]').click()`);
   await page.waitFor(`document.getElementById("story-view-title")?.textContent.includes("CSV")`,timeout,"story detail");
   await page.evaluate(`document.getElementById("spec-develop-btn").click()`);
  }else{
  await page.evaluate(`(()=>{const input=document.querySelector(".conv-composer-input");input.value="Crea una pagina per esportare i clienti";input.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector(".conv-composer").requestSubmit();})()`);
  }
  await page.waitFor(`!!document.querySelector(".conv-increment")`,timeout,"work created directly by the first message");
  const index=await (await fetch(view.url+"/api/workspace/conversations")).json();
  const conversationID=index.items?.[0]?.id||index.conversations?.[0]?.id;
  // Obtain the named conversation through its rail, without assuming the
  // listing's envelope shape.
  const id=conversationID||await page.evaluate(`document.querySelector("[data-conversation-id].is-current")?.getAttribute("data-conversation-id") || document.querySelector("[data-conversation-id]")?.getAttribute("data-conversation-id")`);
  assert.ok(id,"conversation id");
  let convURL=view.url+"/api/workspace/conversations/"+id;
  const read=async()=>await (await fetch(convURL)).json();
  let current=await read(),inc=current.increment;incrementRoot=inc.workdir;
  assert.ok(inc&&inc.workdir!==sandbox);assert.equal(current.session.session.environment.working_dir,inc.workdir);
  const native=current.session.session.native.id;
  const cliJSON=async(args,payload,cwd=inc.workdir)=>{
   // makeRunCommand supports input only through its separate option; use a
   // real payload file so the same invocation works on all supported hosts.
   const filename=path.join(runDir,"payload-"+Date.now()+"-"+Math.random().toString(16).slice(2)+".json");
   if(payload!==undefined){await fs.writeFile(filename,JSON.stringify(payload));args=[...args,"--file",filename];}
   return JSON.parse((await run("CLI",cli,args,{cwd})).stdout).data;
  };
  const finish=async(n,text,waitForIdle=true)=>{
   const nativeTurn=(await read()).session.current_turn.native_id;
   control.queue.push({kind:"emit",method:"item/agentMessage/delta",params:{turnId:nativeTurn,itemId:"answer-"+n,delta:text}});
   control.queue.push({kind:"emit",method:"item/completed",params:{turnId:nativeTurn,item:{type:"agentMessage",id:"answer-"+n,text}}});
   control.queue.push({kind:"emit",method:"turn/completed",params:{turn:{id:nativeTurn,status:"completed"}}});
   await until(async()=>{const state=await read();return waitForIdle?!state.increment.busy:state.session.current_turn.state==="COMPLETED";},waitForIdle?"idle native turn":"parent turn complete while worker waits");
  };

  assert.equal(inc.development_mode,"continuous");
  assert.equal(await page.evaluate(`document.getElementById("workspace-inspector").hidden`),true,"the panel stays closed until the person opens it: the conversation keeps the room");
  const proposal={intent:"Problema: condividere i clienti selezionati. Comportamento: esportazione CSV con i soli clienti scelti."};
  const proposed=await cliJSON(["increment","propose",inc.id],proposal);
  assert.equal(proposed.status,"DISCOVERY");
  assert.notEqual(proposed.revisions[0].approved,true,"request is not business acceptance");
  const acceptedRequirements=await cliJSON(["increment","approve",inc.id],{revision:1});
  assert.equal(acceptedRequirements.status,"DEVELOPING");
  assert.equal(acceptedRequirements.revisions[0].approval_source,"person");
  await page.waitFor(`document.querySelector('.conv-phase.is-current')?.textContent.includes('Sviluppo')${enterprise ? " && document.querySelector('.conv-phase-story.is-current')?.textContent.includes('US-001')" : ""}`,timeout,"current workflow step and active story");
  await fs.writeFile(path.join(runDir,"developing.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
  if(enterprise){
   await page.evaluate(`document.querySelector('[data-increment-story="US-001"]').click()`);
   await page.waitFor(`!!document.querySelector('[data-increment-section="current-story-US-001"][open]')`,timeout,"story tree opens the linked story details");
   await page.evaluate(`document.querySelector('[data-increment-panel="close"]').click()`);
  }
  await page.evaluate(`window.WorkspacePanels.open("preview")`);
  assert.equal((await cliJSON(["spec","list"])).items.length,0,"created a synthetic backlog");
  let workflow;
  if(enterprise){
   assert.equal(proposed.linked_stories[0].code,"US-001");
   workflow=await cliJSON(["execution","workflow","start"],{skill:"archetipo-increment",invocation:"/archetipo-increment "+inc.id,scope:inc.id,conversation_id:id,state:{phase:"building",completed:["specification"],remaining:["implementation","verification"]}});
   control.queue.push({kind:"exit",code:17});
   await until(()=>control.received.some(entry=>entry.kind==="turn/start"&&(entry.params?.input||[]).some(input=>input.text?.includes("Resume workflow run "+workflow.id))),"automatic same-session continuation");
   assert.equal((await read()).session.session.native.id,native);
   workflow=await cliJSON(["execution","workflow","show",workflow.id]);
   assert.equal(workflow.recovery_attempts,1);
   assert.deepEqual(workflow.state.completed,["specification"]);
   assert.deepEqual(workflow.state.remaining,["implementation","verification"]);
  }
  await fs.writeFile(path.join(inc.workdir,"hello.txt"),"Clienti in CSV\n");
  await git(["add","hello.txt"],inc.workdir);
  await git(["commit","-m","feat: customer export"],inc.workdir);
  await cliJSON(["execution","environment","check","export"]);
  await cliJSON(["increment","ready",inc.id],{squash_commit:{title:"feat: esporta clienti in CSV",body:"Consente di scaricare i clienti."},summary:"Esportazione pronta",checks:["File CSV verificato"]});
  if(workflow)await cliJSON(["execution","workflow","checkpoint",workflow.id],{revision:workflow.revision,status:"complete",phase:"ready",state:{...workflow.state,phase:"ready"}});
  control.queue.push({kind:"request",id:9001,method:"item/commandExecution/requestApproval",params:{threadId:"child-environment",turnId:"child-environment-turn",reason:"Pubblicare la ricetta locale del worker",availableDecisions:["accept","cancel"]}});
  await until(async()=>(await read()).approvals.some(item=>item.id==="9001"),"child approval before parent completion");
  await finish(1,"La pagina è pronta da provare.",false);
  await until(async()=>{const state=await read();return state.session.current_turn.state==="COMPLETED" && state.approvals.some(item=>item.id==="9001");},"child approval retained after parent completion");
  await page.send("Page.reload");await page.once("Page.loadEventFired",timeout,"reload with pending child approval");
  await page.waitFor(`!!document.querySelector('[data-run-approval-id="9001"][data-run-option-id="allow"]:not(:disabled)')`,timeout,"child approval visible after reload and parent completion");
  await page.evaluate(`document.querySelector('[data-run-approval-id="9001"][data-run-option-id="allow"]').click()`);
  await until(()=>control.received.some(item=>item.kind==="response" && item.id===9001 && item.result?.decision==="accept"),"child approval delivered to the real native adapter after parent completion");
  control.queue.push({kind:"emit",method:"turn/completed",params:{threadId:"child-environment",turn:{id:"child-environment-turn",status:"completed"}}});
  assert.equal((await read()).session.session.native.id,native);
  ok("Il consenso del worker resta visibile dopo fine turno e reload e viene consegnato alla stessa sessione nativa.");
  control.queue.push({kind:"request",id:9002,method:"item/commandExecution/requestApproval",params:{threadId:"child-to-stop",turnId:"child-stop-turn",reason:"Worker ancora in attesa dopo la risposta",availableDecisions:["accept","cancel"]}});
  await page.waitFor(`!!document.querySelector('[data-run-approval-id="9002"]') && !!document.querySelector('[data-conversation-interrupt]')`,timeout,"pending worker can be stopped after parent completion");
  await page.evaluate(`document.querySelector('[data-conversation-interrupt]').click()`);
  await until(()=>control.received.some(item=>item.kind==="turn/interrupt" && item.params?.threadId==="child-to-stop" && item.params?.turnId==="child-stop-turn"),"stop delivered to the pending worker native turn");
  control.queue.push({kind:"emit",method:"turn/completed",params:{threadId:"child-to-stop",turn:{id:"child-stop-turn",status:"interrupted"}}});
  await until(async()=>{const state=await read();return state.session.work==="IDLE" && state.approvals.length===0;},"stopped worker clears its pending approval");
  assert.equal((await read()).session.current_turn.state,"COMPLETED","stopping a worker rewrote the completed parent turn");
  ok("Ferma interrompe il worker pendente senza riscrivere o chiudere il turno principale già completato.");
  await page.waitFor(`!!document.querySelector("#browser-preview iframe")`,timeout,"automatic managed preview");
  await fs.writeFile(path.join(runDir,"work.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
  assert.equal((await read()).session.session.native.id,native);
  assert.equal(await fs.readFile(path.join(sandbox,"hello.txt"),"utf8"),"originale\n");
  await page.evaluate(`document.querySelector('[data-preview="stop"]').click()`);
  await until(async()=>(await (await fetch(convURL+"/preview")).json()).state==="stopped","explicit stop");
  await page.send("Page.reload");await page.once("Page.loadEventFired",timeout,"reload after stop");
  await page.waitFor(`document.querySelector(".preview-status")?.textContent.includes("Premi Preview")`,timeout,"stop survives reload without automatic restart");
  assert.equal((await (await fetch(convURL+"/preview")).json()).state,"stopped");
  const stoppedTurn=(await read()).session.current_turn.native_id;
  await page.evaluate(`(()=>{window.previewQuestionPosts=0;const original=window.fetch;window.fetch=(url,options)=>{if(String(url).endsWith('/preview')&&options?.method==='POST')window.previewQuestionPosts++;return original(url,options);};})()`);
  await page.evaluate(`(()=>{const input=document.querySelector(".conv-composer-input");input.value="Spiegami come provare il risultato, senza modifiche";input.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector(".conv-composer").requestSubmit();})()`);
  await until(async()=>(await read()).session.current_turn.native_id!==stoppedTurn,"question while preview is explicitly stopped");
  await finish(99,"Puoi provare il risultato quando scegli di riaprire Preview.");
  await page.waitFor(`!document.querySelector('.conv-working') && document.querySelector('.conv-timeline')?.textContent.includes('Puoi provare il risultato quando scegli di riaprire Preview.')`,timeout,"question answer rendered after the stopped turn");
  await page.evaluate(`(()=>{window.stoppedQuestionRefresh=false;const observer=new MutationObserver(()=>{window.stoppedQuestionRefresh=true;observer.disconnect();});observer.observe(document.querySelector('.preview-status'),{childList:true,subtree:true});window.BrowserPreview.setActive(false);window.BrowserPreview.setActive(true);})()`);
  await page.waitFor(`window.stoppedQuestionRefresh===true`,timeout,"preview refreshed for the new turn");
  assert.equal(await page.evaluate('window.previewQuestionPosts'),0,"a new chat turn requested an automatic restart after explicit stop");
  await page.waitFor(`document.querySelector(".preview-status")?.textContent.includes("Premi Preview")`,timeout,"explicit stop survives a new conversation turn");
  assert.equal((await (await fetch(convURL+"/preview")).json()).state,"stopped","a new chat turn overrode the explicit environment stop");
  await page.evaluate(`document.querySelector('[data-preview="start"]').click()`);
  await page.waitFor(`!!document.querySelector("#browser-preview iframe")`,timeout,"explicit preview restart");
  const publication=await fetch(view.url+"/api/increments/"+inc.id+"/publish",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({revision:1,head_sha:"wrong"})});
  assert.equal(publication.status,409,"stale candidate published");
  const livePreview=(await (await fetch(convURL+"/preview")).json());
  await page.waitFor(`!!document.querySelector(".conv-composer-input:not(:disabled)")`,timeout,"feedback composer");
  const feedbackTurnsBefore=control.received.filter(e=>e.kind==="turn/start").length;
  const imageBase64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=";
  await page.waitFor(`!!document.querySelector('.conv-attach-input')`,timeout,"image attachment capability in the new product flow");
  await page.evaluate(`(()=>{const transfer=new DataTransfer();transfer.items.add(new File([Uint8Array.from(atob(${JSON.stringify(imageBase64)}),c=>c.charCodeAt(0))],"excel-mockup.png",{type:"image/png"}));const upload=document.querySelector('.conv-attach-input');upload.files=transfer.files;upload.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await page.waitFor(`!!document.querySelector('[data-conversation-attachment-remove="0"]')`,timeout,"image draft is visible");
  // A file dropped on the composer is attached like a chosen one: a text file
  // becomes a named chip beside the image preview, and reaches the agent as a
  // path to read.
  await page.evaluate(`(()=>{const transfer=new DataTransfer();transfer.items.add(new File(["note di prova"],"appunti.txt",{type:"text/plain"}));const composer=document.querySelector('.conv-composer');composer.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));window.__dragover=composer.classList.contains('is-dragover');composer.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));})()`);
  await page.waitFor(`!!document.querySelector('[data-conversation-attachment-remove="1"]') && document.querySelector('.conv-composer-surface')?.innerText.includes('appunti.txt') && !document.querySelector('.conv-composer.is-dragover')`,timeout,"dropped text file is a draft chip beside the image");
  assert.equal(await page.evaluate(`window.__dragover`),true,"dragover did not mark the composer as a drop target");
  await page.evaluate(`(()=>{const original=window.fetch;let refused=false;window.fetch=(url,options)=>{if(!refused&&String(url).includes('/messages')&&options?.method==='POST'){refused=true;return Promise.resolve(new Response(JSON.stringify({error:'Prova di consegna fallita'}),{status:503,headers:{'Content-Type':'application/json'}}));}return original(url,options);};const input=document.querySelector(".conv-composer-input");input.value="Aggiungi anche il formato Excel";input.dispatchEvent(new Event("input",{bubbles:true}));document.querySelector(".conv-composer").requestSubmit();})()`);
  await page.waitFor(`document.querySelector('.conv-composer-input:not(:disabled)')?.value==='Aggiungi anche il formato Excel' && !!document.querySelector('[data-conversation-attachment-remove="0"]') && document.body.innerText.includes('Prova di consegna fallita')`,timeout,"failed delivery retains both image and draft");
  assert.equal(control.received.filter(e=>e.kind==="turn/start").length,feedbackTurnsBefore,"failed delivery started a turn");
  await page.evaluate(`document.querySelector('.conv-composer').requestSubmit()`);
  await until(()=>control.received.filter(e=>e.kind==="turn/start").length>feedbackTurnsBefore,"feedback and image delivered in same session");
  const feedbackInput=control.received.filter(e=>e.kind==="turn/start").at(-1).params.input;
  const sentImage=feedbackInput.find(item=>item.type==="localImage");
  assert.ok(sentImage,"native turn lost the attached image");
  const sentText=feedbackInput.find(item=>item.type==="text")?.text||"";
  assert.match(sentText,/appunti\.txt \(text\/plain\): (.+appunti.+|.+\.txt)/,"native turn was not told where to read the dropped file");
  assert.equal(feedbackInput.filter(item=>item.type==="localImage").length,1,"the dropped text file became an image item");
  assert.equal((await fs.readFile(sentImage.path)).toString('base64'),imageBase64);
  assert.equal((await read()).session.session.native.id,native);
  ok("Immagine e bozza sopravvivono a un invio fallito; il retry le consegna alla stessa sessione nativa.");
  const afterChat=(await (await fetch(convURL+"/preview")).json());
  assert.equal(afterChat.state,"ready","chat stopped the preview");assert.equal(afterChat.url,livePreview.url,"chat replaced the preview");
  await cliJSON(["increment","feedback",inc.id],{feedback:"Aggiungi Excel"});
  const revised=await cliJSON(["increment","propose",inc.id],{intent:"Esportare CSV ed Excel"});
  // The person asked for this change: its revision is developed at once and is
  // approved together with the candidate, with no second specification approval.
  assert.equal(revised.status,"DEVELOPING","a requested change waited for a separate specification approval");assert.equal(revised.ready_sha,undefined);
  assert.equal(revised.revisions[1].approval_with_candidate,true);
  assert.notEqual(revised.revisions[1].approved,true,"the revised specification was approved before the person saw its result");
  assert.equal((await cliJSON(["increment","list"],undefined,sandbox)).length,1);
  await cliJSON(["increment","learn",inc.id],{observation:"L’esportazione deve essere leggibile da Excel"+(enterprise?"\nDettaglio della prova ✅".repeat(6000):""),decision:"Manteniamo entrambi i formati"});
  if(enterprise){
   await fs.writeFile(path.join(inc.workdir,"hello.txt"),"Clienti in CSV ed Excel\n");
   await git(["add","hello.txt"],inc.workdir);await git(["commit","-m","feat: Excel export"],inc.workdir);
   await cliJSON(["execution","environment","check","export"]);
  await cliJSON(["increment","ready",inc.id],{squash_commit:{title:"feat: esporta clienti in CSV ed Excel",body:"Aggiunge la scelta del formato."},summary:"Esporta CSV ed Excel",checks:["Entrambi i formati verificati"]});
  }
  await finish(2,"Aggiorno l’esportazione nello stesso lavoro.");
  await page.send("Page.reload");await page.once("Page.loadEventFired",timeout,"reload");
  await page.waitFor(`!!document.querySelector(".conv-increment")`,timeout,"durable work after reload");
  assert.equal((await read()).session.session.native.id,native);
  assert.equal((await read()).increment.id,inc.id);
  assert.equal((await read()).increment.learning.length,1);
  assert.equal((await cliJSON(["spec","list"])).items.length,0);
  if(enterprise){
   await page.waitFor(`document.getElementById("workspace-shell").dataset.view === "conversation" && !!document.querySelector('.conv-next [data-increment-step-open="preview"]') && !!document.querySelector('.conv-next [data-increment-step-action="publish"]:not(:disabled)') && !!document.querySelector('.conv-next [data-increment-step-prompt]') && !document.querySelector('.conv-review-decision')`,timeout,"tested version: approval and change request sit in the next-steps row beside the preview, with no block above the history");
   const approved=(await read()).increment.ready_sha;
   await page.waitFor(`document.querySelector('.conv-next [data-increment-step-open="details"][data-increment-step-target="intent"]')?.textContent.includes('v2')`,timeout,"revised requirements offered beside the candidate they are approved with");
   await page.evaluate(`document.querySelector('[data-increment-step-action="publish"]').click()`);
   await page.waitFor(`!!document.querySelector('[data-increment-step-run="publish"]:not(:disabled)')`,timeout,"explicit publication confirmation");
   assert.ok((await page.evaluate(`document.querySelector('.conv-next-confirm').textContent`)).includes("versione 2 della specifica"),"the confirmation does not say that it also approves the revised specification");
   assert.equal((await read()).increment.status,"REVIEW","publication happened before confirmation");
   await page.evaluate(`document.querySelector('[data-increment-step-run="publish"]').click()`);
   const retryPublication=async()=>{
    await page.send("Page.reload");await page.once("Page.loadEventFired",timeout,"reload interrupted publication");
    await page.waitFor(`document.querySelector('.conv-next [data-increment-step-action="publish"]:not(:disabled)')?.textContent.includes("Riprova pubblicazione")`,timeout,"retry the approved candidate after reload");
    await page.evaluate(`document.querySelector('[data-increment-step-action="publish"]').click()`);
    await page.waitFor(`!!document.querySelector('[data-increment-step-run="publish"]:not(:disabled)')`,timeout,"retry confirmation");
    await page.evaluate(`document.querySelector('[data-increment-step-run="publish"]').click()`);
   };
   await page.waitFor(`document.body.innerText.includes("Connection lost before PR creation")`,timeout,"publication interrupted before PR creation");
   const initial=(await read()).increment;
   assert.equal(initial.status,"PUBLISHING");
   assert.equal(initial.pull_request,undefined);
   await retryPublication();
   await page.waitFor(`document.body.innerText.includes("Connection lost after comment creation")`,timeout,"first dossier comment accepted but connection interrupted");
   const pending=(await read()).increment;
   assert.equal(pending.status,"PUBLISHING");
   assert.equal(pending.pull_request.number,128);
   assert.equal(pending.approved_at,initial.approved_at);
   await retryPublication();
   await until(async()=>(await read()).increment.status==="PROPOSED","one PR after human approval").catch(async error=>{throw new Error(error.message+"; "+await page.evaluate("document.body.innerText.slice(-2000)"));});
   let published=(await read()).increment;
   assert.equal(published.revisions[1].approved,true,"approving the candidate did not approve the specification it was verified against");
   assert.equal(published.revisions[1].approval_source,"person");
   const repeated=await fetch(view.url+"/api/increments/"+inc.id+"/publish",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({revision:2,head_sha:approved})});
   assert.equal(repeated.status,200);
   const gh=JSON.parse(await fs.readFile(ghState,"utf8"));assert.equal(gh.creates,1);
   assert.equal(published.approved_at,pending.approved_at);
   assert.ok(gh.body.includes(approved)&&gh.body.includes("Aggiunge la scelta del formato."));
   assert.equal(gh.comments.length,2,"retry lost or duplicated a dossier comment");
   assert.ok(gh.comments[1].body.includes("Business approval"));
   ok("Dossier lungo in una sola PR, ripreso dopo la disconnessione senza duplicare i commenti.");
   const dossier=await (await fetch(view.url+"/api/increments/"+inc.id+"/dossier")).json();
   assert.ok(dossier.markdown.includes("Specification v1")&&dossier.markdown.includes("Specification v2")&&dossier.markdown.includes("US-001")&&dossier.markdown.includes(approved));
   const traceResponse=await fetch(view.url+"/api/spec/US-001");
   const traceDetail=await traceResponse.json();
   assert.equal(traceResponse.status,200,JSON.stringify(traceDetail));
   assert.ok(traceDetail.works.some(work=>work.pr_url?.includes("/pull/128")),JSON.stringify(traceDetail.works));
   // La pubblicazione lascia nel backlog la traccia dell'incremento: una sola
   // storia in REVIEW, con la specifica approvata e la strada per tornare al
   // lavoro. La revisione classica non la riguarda e nessuno la chiude a mano.
   const recorded=await cliJSON(["increment","show",inc.id]);
   assert.ok(recorded.backlog_spec_code,"publication left no backlog spec");
   const ownSpec=await (await fetch(view.url+"/api/spec/"+recorded.backlog_spec_code)).json();
   assert.equal(ownSpec.spec.status,"REVIEW");assert.equal(ownSpec.classic_review,false);assert.deepEqual(ownSpec.actions,[]);
   assert.ok(ownSpec.spec.body.includes("?conversation="+recorded.conversation_id)&&ownSpec.spec.body.includes("/pull/128")&&ownSpec.spec.body.includes(inc.id),ownSpec.spec.body);
   assert.ok(ownSpec.works.some(work=>work.id===inc.id&&work.note),JSON.stringify(ownSpec.works));
   const approvalByHand=await fetch(view.url+"/api/spec/"+recorded.backlog_spec_code+"/approve",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
   assert.equal(approvalByHand.status,409,"increment spec approved by hand");
   await page.evaluate(`document.querySelector('[data-increment-panel="open"]').click()`);
   await page.waitFor(`!!document.querySelector('[data-linked-story="US-001"]')`,timeout,"work links original story");
   await page.evaluate(`document.querySelector('[data-linked-story="US-001"]').click()`);
   await page.waitFor(`document.getElementById("story-linked-work")?.textContent.includes("Apri PR")`,timeout,"story links work and PR",()=>page.evaluate(`JSON.stringify({status:document.getElementById("story-status")?.textContent,works:document.getElementById("story-linked-work")?.innerHTML,scripts:!!window.StoryTrace,pane:document.getElementById("workspace-shell").dataset.view})`));
   assert.ok(await page.evaluate(`document.getElementById("story-linked-work").textContent.includes("Apri PR")`));
   await fs.writeFile(path.join(runDir,"story.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
   await page.send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:false});
   assert.ok(await page.evaluate("document.documentElement.scrollWidth<=innerWidth"),"story detail mobile overflow");
   await fs.writeFile(path.join(runDir,"story-mobile.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
   await page.send("Emulation.clearDeviceMetricsOverride");

   const original=await cliJSON(["spec","show","US-001"],undefined,sandbox);
   assert.equal(original.spec.status,"TODO");
   // Una PR chiusa senza merge non resta «in attesa del merge»: il viewer lo
   // dice, offre la rimozione dell'incremento e annuncia che porterà via anche
   // la sua storia nel backlog. Riaperta la PR, l'attesa riprende.
   gh.pr.state="CLOSED";await fs.writeFile(ghState,JSON.stringify(gh));
   const refreshView=async()=>{const response=await fetch(view.url+"/api/increments/"+inc.id+"/refresh",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});assert.equal(response.status,200,"refresh refused");return response.json();};
   const closedView=await refreshView();
   assert.equal(closedView.status,"PROPOSED");assert.equal(closedView.status_label,"PR chiusa senza merge");
   assert.match(closedView.next_steps_note,/chiusa su GitHub senza merge/);assert.doesNotMatch(closedView.next_steps_note,/in attesa del merge/);
   assert.ok(closedView.next_steps.some(step=>step.kind==="delete"&&step.label),JSON.stringify(closedView.next_steps));
   const closedPlan=await (await fetch(view.url+"/api/increments/"+inc.id+"/deletion-plan")).json();
   assert.ok(closedPlan.message.includes(recorded.backlog_spec_code),closedPlan.message);
   gh.pr.state="OPEN";await fs.writeFile(ghState,JSON.stringify(gh));
   const reopenedView=await refreshView();
   assert.match(reopenedView.next_steps_note,/in attesa del merge della PR/);assert.ok(!reopenedView.next_steps.some(step=>step.kind==="delete"));
   gh.pr.state="MERGED";gh.pr.headRefOid="developer-revision";await fs.writeFile(ghState,JSON.stringify(gh));
   published=await cliJSON(["increment","refresh",inc.id]);
   assert.equal(published.status,"DELIVERED");assert.equal(published.approved_sha,approved);assert.equal(published.integration_sha,"developer-revision");
   // Il merge chiude la storia dell'incremento e solo quella: la storia
   // originale resta dov'era, perché il codice integrato non la dichiara fatta.
   assert.equal((await cliJSON(["spec","list"],undefined,sandbox)).items.length,2);
   assert.equal((await cliJSON(["spec","show",recorded.backlog_spec_code],undefined,sandbox)).spec.status,"DONE");
   assert.equal((await cliJSON(["spec","show","US-001"],undefined,sandbox)).spec.status,"TODO");
   ok("Storia originale ↔ lavoro ↔ PR; dossier esportabile; recupero dopo crash; approvazione umana e un’unica PR; storia dell’incremento in REVIEW alla pubblicazione e DONE al merge, senza toccare la storia originale.");
  }
  const reportDir=path.join(inc.workdir,"docs/test-results",inc.id);
  await fs.mkdir(reportDir,{recursive:true});
  await fs.writeFile(path.join(reportDir,"README.md"),"# Evidenza della versione locale\n<script>throw new Error('must stay inert')</script>\n");
  const report=await fetch(view.url+"/docs/test-results/"+inc.id+"/README.md");
  assert.equal(report.status,200);assert.match(report.headers.get("content-type"),/^text\/plain/);
  assert.match(await report.text(),/Evidenza della versione locale/);
  const reopened=await fetch(convURL+"/reopen",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
  assert.equal(reopened.status,200);assert.equal((await reopened.json()).session.session.native.id,native);
  ok("Report letto dal worktree come testo inerte; riapertura ripetuta conserva la stessa sessione nativa.");
  assert.deepEqual(exceptions,[],"uncaught browser exceptions");
  ok("Primo messaggio → worktree e sessione; specifica approvata prima dello sviluppo; preview automatica; feedback e reload nello stesso lavoro; PR protetta.");
 } catch(error) {
  failure=error;console.error(error.stack || error);
  if(page)try{
   const diagnostics=await page.evaluate(`({text:document.body.innerText,previewState:document.querySelector('#browser-preview')?.dataset.state,startDisabled:document.querySelector('[data-preview="start"]')?.disabled,status:document.querySelector('.preview-status')?.textContent})`);
   await fs.writeFile(path.join(runDir,"failure-page.json"),JSON.stringify(diagnostics,null,2));
   await fs.writeFile(path.join(runDir,"failure.png"),Buffer.from((await page.send("Page.captureScreenshot",{format:"png"})).data,"base64"));
  }catch(diagnosticError){console.error("Failure evidence:",diagnosticError.message);}
 }
 finally {
  if(browser)await browser.close();
  if(view)await stopProcess(view.child,run);
  if(incrementRoot)await run("cleanup",cli,["execution","environment","cleanup"],{cwd:incrementRoot,allowFailure:true});
  await control.close();
  await fs.writeFile(path.join(runDir,"summary.json"),JSON.stringify({ok:!failure,checks,error:failure?.stack},null,2));
  console.log("Report: "+runDir);
 }
 if(failure)process.exitCode=1;
}
main().catch(error=>{console.error(error);process.exitCode=1;});

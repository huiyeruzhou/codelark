// Native CLI already follows cloud conversations. These hooks expose that
// existing stream over ACP, including remote-device turns and late replies.
export const doubaoCloudMessageIdentity = String.raw`clSignature=msg=>{const{sessionId,turnId,createdAt,...stable}=msg;const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==="object"?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;const text=JSON.stringify(canonical(stable));let a=0x811c9dc5,b=0x9e3779b9,c=0x85ebca6b,d=0xc2b2ae35;for(let k=0;k<text.length;k++){const ch=text.charCodeAt(k);a=Math.imul(a^ch,0x01000193);b=Math.imul(b^(ch+k),0x85ebca6b);c=Math.imul(c^(ch^(k<<3)),0xc2b2ae35);d=Math.imul(d^(ch+a),0x27d4eb2d);}const hex=v=>(v>>>0).toString(16).padStart(8,"0");return "v2:"+(msg?.status||"")+":"+hex(a)+hex(b)+hex(c)+hex(d)},clUnchanged=(seen,msg)=>{const prior=seen.get(msg.id);if(!prior)return false;const sig=clSignature(msg);if(prior.startsWith("v2:"))return prior===sig;try{return clSignature(JSON.parse(prior))===sig}catch{return false}},clTerminalReplay=(seen,msg)=>{const prior=seen.get(msg.id);if(!prior)return false;const isFinal=status=>["completed","failed","cancelled","interrupted","finished"].includes(status);if(!isFinal(msg?.status))return false;if(prior.startsWith("v2:")){const idx=prior.indexOf(":",3);return idx>3&&isFinal(prior.slice(3,idx))}try{return isFinal(JSON.parse(prior)?.status)}catch{return false}},`;
const cloudIdentity = doubaoCloudMessageIdentity + String.raw`clSave=async e=>{const messages=e.chat.requireSession(e.info.sessionId).tracker.all(),order=Math.max(-1,...messages.map(msg=>msg.order)),lastIndex=Math.floor(order/1000),recent=messages.filter(msg=>Math.floor(msg.order/1000)>=lastIndex||msg.status==="streaming"),capped=recent.length>200?[...recent.filter(msg=>msg.status==="streaming"),...recent.filter(msg=>msg.status!=="streaming").slice(-200)].slice(-200):recent;e.record={...e.record,clCloudCheckpoint:{order,seen:capped.map(msg=>[msg.id,clSignature(msg)])}};try{await i.store().save(e.record)}catch{}},`;
const sessionEventAnchor = 'if(!("sessionId"in t)||t.sessionId!==e.info.sessionId)return;if("message.upsert"';
const sessionEvents = String.raw`if(!("sessionId"in t)||t.sessionId!==e.info.sessionId)return;
if(!e.turn&&e.clCloudReady&&e.clCloudClient){
 if(t.type==="message.upsert"){
  const msg=t.message,signature=clSignature(msg);
  if(clUnchanged(e.clCloudSeen,msg)||clTerminalReplay(e.clCloudSeen,msg))return;
  e.clCloudSeen.set(msg.id,signature);
  const update=e.clCloudTranscript.snapshot(msg,true,false);
  if(update){
   if(!e.clCloudActive){e.clCloudActive=true;e.clCloudReplyKeys=new Set;S(e.clCloudClient,e.record.id,{sessionUpdate:"codelark_remote_start"});}
   if(msg.imMessageId)e.clCloudReplyKeys.add(msg.imMessageId);
   S(e.clCloudClient,e.record.id,update);
  }
 }else if(t.type==="message.delta"){
  const update=e.clCloudTranscript.delta(t.id,t.text);if(update)S(e.clCloudClient,e.record.id,update);
 }else if(t.type==="codelark.cloud_reply"&&t.finished&&e.clCloudActive&&e.clCloudReplyKeys.has(t.reply?.messageId)){
  e.clCloudActive=false;S(e.clCloudClient,e.record.id,{sessionUpdate:"codelark_remote_end",status:t.status});e.bound=e.bound.then(()=>clSave(e));e.bound.catch(()=>{});
 }
}
if("message.upsert"`;

export const doubaoCloudFollowReplacements: ReadonlyArray<readonly [string, string]> = [
  ['let r,o,a,u,c,d,A,g,f,p,m,I,y=new V', 'let r,o,a,u,c,d,A,g,f,p,m,I,clSignature,clUnchanged,clTerminalReplay,clSave,y=new V'],
  ['A=e=>e.chat.subscribe(t=>{', `${cloudIdentity}A=e=>e.chat.subscribe(t=>{`],
  [sessionEventAnchor, sessionEvents],
  ['U.off=A(U),a.set(m,U)', 'U.clStore=()=>i.store(),U.clCloudStop=async()=>{if(!U.turn&&U.clCloudActive){await U.chat.requireSession(U.info.sessionId).sync.stopRemote();U.clCloudActive=false;await S(n,m,{sessionUpdate:"codelark_remote_end",status:"interrupted"})}},U.clCloudSave=()=>clSave(U),U.clCloudClient=n,U.clCloudTranscript=new _,U.clCloudSeen=new Map(C.clCloudCheckpoint?.seen),U.off=A(U),a.set(m,U)'],
  // Q belongs to a separate bundle module from the router closure. Never reference
  // the router's lexical helpers here: the chat bus swallows that ReferenceError,
  // silently dropping every live message while idle replay continues to work.
  ['if("sessionId"in e&&e.sessionId===this.localId){', `if("sessionId"in e&&e.sessionId===this.localId){if(e.type==="message.upsert"){let clSignature,clUnchanged,clTerminalReplay;${doubaoCloudMessageIdentity.slice(0, -1)};const local=this.api.requireSession(this.localId),seen=local.clAcpSeen;if(seen&&(clUnchanged(seen,e.message)||e.message.turnId!==this.turnId&&clTerminalReplay(seen,e.message)))return;seen?.set(e.message.id,clSignature(e.message));local.clAcpTranscript?.snapshot(e.message,true,false);if(this.clCloudWaiting)this.clRecoveryAttempts=0}else if(e.type==="message.delta"&&this.clCloudWaiting){this.clRecoveryAttempts=0}`],
  ['return await S(n,m,{sessionUpdate:"available_commands_update",availableCommands:L})', 'U.chat.requireSession(U.info.sessionId).clAcpSeen=U.clCloudSeen;U.chat.requireSession(U.info.sessionId).clAcpTranscript=U.clCloudTranscript;for(const msg of U.chat.requireSession(U.info.sessionId).tracker.all()){if(!C.clCloudCheckpoint||Math.floor(msg.order/1000)<Math.floor(C.clCloudCheckpoint.order/1000)){U.clCloudSeen.set(msg.id,clSignature(msg));U.clCloudTranscript.snapshot(msg,true,false)}else if(clUnchanged(U.clCloudSeen,msg)||clTerminalReplay(U.clCloudSeen,msg)){U.clCloudTranscript.snapshot(msg,true,false)}else{U.clCloudReplay??=[];U.clCloudReplay.push(msg)}}U.clCloudReady=true;U.clCloudReplayTimer=setTimeout(async()=>{try{for(const msg of U.clCloudReplay||[]){const signature=clSignature(msg);if(clUnchanged(U.clCloudSeen,msg)||clTerminalReplay(U.clCloudSeen,msg))continue;U.clCloudSeen.set(msg.id,signature);const update=U.clCloudTranscript.snapshot(msg,true,false);if(update){if(!U.clCloudActive){U.clCloudActive=true;U.clCloudReplyKeys=new Set;await S(n,m,{sessionUpdate:"codelark_remote_start"})}if(msg.imMessageId)U.clCloudReplyKeys.add(msg.imMessageId);await S(n,m,update)}}U.clCloudReplay=[];await U.chat.requireSession(U.info.sessionId).sync.refresh();}catch{U.chat.requireSession(U.info.sessionId).sync.scheduleRetry()}},100);U.clCloudPoll=setInterval(()=>{U.chat.requireSession(U.info.sessionId).sync.refresh().catch(()=>{})},2000);return await S(n,m,{sessionUpdate:"available_commands_update",availableCommands:L})'],
  ['let a=await i.im.getMessageService().fetchAndUpdateMessageList({', 'let a=await (await i.im.getMessageService()).fetchAndUpdateMessageList({'],
  ['for(let e of(s&&this.follow(s),n))', 'for(let e of(s&&await this.follow(s),n))'],
  ['receivingLocally(e){return[...this.session.unfinished.values()].some(t=>t.isReceiving(e))}', 'receivingLocally(e){return[...this.session.unfinished.values()].some(t=>!t.clCloudWaiting&&t.isReceiving(e))}'],
  ['follow(e){if(this.follows.has(e.uniqueKey)', String.raw`async isCloudIdle(){
   const {session:s}=this;
   if(s.turn||s.unfinished?.size)return false;
   if(!s.conversationId)return true;
   await this.refresh();
   const recent=await this.fetchChanges(),active=await (0,ed.xs)(this.deps,s.conversationId,recent);
   if(active)return false;
   return ![...(s.agents?.values()||[])].some(a=>a.displayType==="organizer"&&a.status==="processing");
  }async resolveResume(fallback){
   if(fallback?.stage==="async")return fallback;
   const {session:s}=this;
   if(!s.conversationId)return{stage:"sync"};
   const recent=await this.fetchChanges().catch(()=>[]),active=recent.length?await (0,ed.xs)(this.deps,s.conversationId,recent).catch(()=>undefined):undefined;
   if(active&&active.stage!=="sync"&&active.job?.job_id){
    return{stage:"async",asyncTask:{task_id:active.job.job_id,append_scene:active.job.append_scene,seq_start:0,ext:{}}};
   }
   return{stage:"sync"};
  }async stopRemote(){
   const {session:s}=this;
   await this.refresh();
   const recent=await this.fetchChanges(),active=await (0,ed.xs)(this.deps,s.conversationId,recent);
   const threads=[...s.agents.values()].filter(a=>a.displayType==="organizer"&&a.status==="processing").map(a=>a.threadId);
   let result="not_needed";
   if(active)result=await y(this.deps,s.conversationId,String(active.question.message_id||""));
   if(threads.length){const ended=await E(this.deps,threads);if(ended==="failed")throw Error("Cloud task stop failed");result=ended;}
   if(result==="failed")throw Error("Cloud reply stop failed");
   for(const task of this.follows.values())task.abortLocally("user stop");
   this.follows.clear();
   if(active)this.interruptedKeys.add(active.uniqueKey);
  }async follow(e){if(this.follows.has(e.uniqueKey)`],
  ['n=this.deps.im.getMessageService().followMain({', 'n=(await this.deps.im.getMessageService()).followMain({'],
  ['e.off();try{await Promise.all([t,e.chat.closeSession({sessionId:e.info.sessionId}),e.bound])}', 'clearInterval(e.clCloudPoll);clearTimeout(e.clCloudReplayTimer);await e.bound;await clSave(e);e.off();try{await Promise.all([t,e.chat.closeSession({sessionId:e.info.sessionId}),e.bound])}'],
  ['await t?.turn?.cancel()}).onRequest("_ext/session/executing_session"', 'await t?.turn?.cancel();await t?.clCloudStop?.()}).onRequest("_codelark/revive",X,async({params:input})=>{w();const session=b(input.sessionId);const failed=session.failed||await session.clStore?.().failure(session.record);if(!failed)return{revived:true,clearedFailure:null,cloudBusy:false};if("mutation_history"===failed)return{revived:false,clearedFailure:null,cloudBusy:false,failure:failed};const local=session.chat.requireSession(session.info.sessionId);const idle=await (local.sync?.isCloudIdle?.().catch(()=>false)??Promise.resolve(false));if(!idle)return{revived:false,clearedFailure:null,cloudBusy:true,failure:failed};session.failed=void 0;await session.clStore?.().clearFailure(session.record).catch(()=>{});return{revived:true,clearedFailure:failed,cloudBusy:false};}).onRequest("_ext/session/executing_session"'],
  // Another device's messages are still in this same cloud conversation.
  ['if(this.turnId&&t.turnId&&t.turnId!==this.turnId||', 'if('],
  ['let i=this.transcript.snapshot(t,!1,!!this.observeMutation)', 'let i=this.transcript.snapshot(t,true,!!this.observeMutation)'],
  ['return this.earlyMessages=[],this.cancelSignal.signal.aborted&&await this.interrupt(),e}', 'this.clSourceTurn=this.api.requireSession(this.localId).unfinished.get(e.turnId);return this.earlyMessages=[],this.cancelSignal.signal.aborted&&await this.interrupt(),e}'],
  ['if("turn.completed"===e.type)return void(this.turnId?e.turnId===this.turnId&&this.resolve(e):this.earlyCompletions.push(e));', String.raw`if("turn.completed"===e.type){
   if(e.turnId!==this.turnId&&this.turnId)return;
   if(e.outcome==="failed"&&/Local wait timed out/.test(e.error?.message||"")){
    const source=this.clSourceTurn,local=this.api.requireSession(this.localId);
    if(source?.task?.params&&this.clRecoveryAttempts!==2){
     this.clRecoveryAttempts=(this.clRecoveryAttempts||0)+1;
     this.clCloudWaiting=true;
     source.clCloudWaiting=true;
     this.notify({sessionUpdate:"codelark_cloud_wait",reason:"连接超时，正在按原消息标识重新连接，未重发业务任务。"});
     source.task.abortLocally?.("local transport recovery");
     source.done=false;source.detached=false;
     local.turn=source;local.unfinished.set(source.turnId,source);
     source.run(async()=>{const service=await source.deps.im.getMessageService();const resume=await (local.sync?.resolveResume?.(source.task.params.resume)??Promise.resolve(source.task.params.resume?.stage==="async"?source.task.params.resume:{stage:"sync"}));return service.followMain({...source.task.params,resume})});
     local.sync.refresh().catch(()=>{});return;
    }
    if(source)source.clCloudWaiting=false;
    this.clCloudWaiting=false;
   }
   if(this.clCloudWaiting){const source=this.clSourceTurn;if(source)source.clCloudWaiting=false;this.clCloudWaiting=false;}
   return void(this.turnId?this.resolve(e):this.earlyCompletions.push(e));
  }
  if(e.type==="codelark.cloud_reply"&&e.finished&&this.clCloudWaiting&&this.clSourceTurn?.isReceiving(e.reply)){
   const source=this.clSourceTurn,local=this.api.requireSession(this.localId);
   if(source){source.clCloudWaiting=false;source.task?.abortLocally?.("cloud_follow");source.done=true;if(local.turn===source)local.turn=void 0;local.unfinished.delete(source.turnId);}
   this.clCloudWaiting=false;this.resolve({outcome:e.status==="failed"?"failed":e.status==="interrupted"?"stopped":"completed",reason:"cloud_follow",error:e.status==="failed"?{message:"Cloud response failed"}:undefined});return;
  }`],
  ['async interrupt(){this.turnId&&await (this.stopping??', 'async interrupt(){if(this.clCloudWaiting){const source=this.clSourceTurn,local=this.api.requireSession(this.localId);if(source)source.clCloudWaiting=false;await source?.stopCloud([...source.organizers]);await source?.releaseLocalTools("user");if(source){source.done=true;if(local.turn===source)local.turn=void 0;local.unfinished.delete(source.turnId);}this.clCloudWaiting=false;this.resolve({outcome:"stopped",reason:"user_stop"});return;}this.turnId&&await (this.stopping??'],
  // Emit raw reply completion after the message/tool snapshots, not the local
  // SSE wait timer. Reuses both push-triggered refresh and followMain updates.
  ['s.length&&this.updateUsage(e)}let s=e.at(-1)', 's.length&&this.updateUsage(e);e.isReply&&!e.threadId&&this.deps.emit({type:"codelark.cloud_reply",sessionId:i.sessionId,reply:e,finished:e.finished,status:e.status})}let s=e.at(-1)'],
  ['this.updateUsage(e),e.isReply&&!e.threadId&&({finished:t}=e)', 'this.updateUsage(e),e.isReply&&!e.threadId&&(this.deps.emit({type:"codelark.cloud_reply",sessionId:this.session.sessionId,reply:e,finished:e.finished,status:e.status}),{finished:t}=e)'],
  // Widen stop confirmation timeout (5s -> 12s, still below host 15s cancelTimeoutMs)
  // so slow cloud stops do not prematurely poison the session as history-only.
  ['let s=5e3,r=25e3,o=3e5;', 'let s=12e3,r=25e3,o=3e5;'],
  // Widen shared-service device/system info IPC timeout (2s -> 10s, with 1 retry for deviceId)
  // so cold session startup survives brief shared-service contention.
  ['await s(t.getDeviceInfo(),2e3)', 'await (s(t.getDeviceInfo(),1e4).catch(err=>{if(err instanceof Error&&"No such method!"===err.message)throw err;return s(t.getDeviceInfo(),1e4)}))'],
  ['await s(e.getSystemInfo(),2e3)', 'await s(e.getSystemInfo(),1e4)'],
  // Allow safe recovery from stop_unconfirmed (history-only) once both local and cloud
  // execution are verified idle; stay fail-closed whenever the cloud is still active.
  ['async fail(e,t){await this.db.set({key:`acp:failed:${e.id}`,value:t,isGlobal:!1}),e.conversationId&&await this.db.set({key:`acp:failed-conversation:${e.conversationId}`,value:t,isGlobal:!1})}', 'async fail(e,t){await this.db.set({key:`acp:failed:${e.id}`,value:t,isGlobal:!1}),e.conversationId&&await this.db.set({key:`acp:failed-conversation:${e.conversationId}`,value:t,isGlobal:!1})}async clearFailure(e){await this.db.set({key:`acp:failed:${e.id}`,value:"",isGlobal:!1}),e.conversationId&&await this.db.set({key:`acp:failed-conversation:${e.conversationId}`,value:"",isGlobal:!1})}'],
  ['if(e.failed)throw(0,h.V3)(e.failed);let f=await (0,h.ZC)(r.store().failure(e.record),d.signal);if(f)throw(0,h.V3)(f);', 'let clFail=e.failed||await (0,h.ZC)(r.store().failure(e.record),d.signal);if(clFail){if("mutation_history"===clFail)throw(0,h.V3)(clFail);const clLocal=e.chat.requireSession(e.info.sessionId);const clIdle=await (0,h.ZC)(clLocal.sync?.isCloudIdle?.().catch(()=>false)??Promise.resolve(false),d.signal);if(clIdle){e.failed=void 0;await (0,h.ZC)(r.store().clearFailure(e.record).catch(()=>{}),d.signal);}else throw(0,h.V3)(clFail);}'],
  ['if(i.failed)throw(0,h.V3)(i.failed);i.configuring=!0;', 'if(i.failed){if("mutation_history"===i.failed)throw(0,h.V3)(i.failed);const clLocal=i.chat.requireSession(i.info.sessionId);const clIdle=await (clLocal.sync?.isCloudIdle?.().catch(()=>false)??Promise.resolve(false));if(clIdle){i.failed=void 0;await i.clStore?.().clearFailure(i.record).catch(()=>{});}else throw(0,h.V3)(i.failed);}i.configuring=!0;'],
];

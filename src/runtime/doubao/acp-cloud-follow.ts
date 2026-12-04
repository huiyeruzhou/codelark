// Native CLI already follows cloud conversations. These hooks expose that
// existing stream over ACP, including remote-device turns and late replies.
export const doubaoCloudMessageIdentity = String.raw`clSignature=msg=>{const{sessionId,turnId,createdAt,...stable}=msg;const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==="object"?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;return JSON.stringify(canonical(stable))},clUnchanged=(seen,msg)=>{const prior=seen.get(msg.id);if(!prior)return false;try{const previous=JSON.parse(prior);return clSignature(previous)===clSignature(msg)}catch{return false}},clTerminalReplay=(seen,msg)=>{const prior=seen.get(msg.id);if(!prior)return false;const final=value=>["completed","failed","cancelled","interrupted","finished"].includes(value?.status);try{return final(msg)&&final(JSON.parse(prior))}catch{return false}},`;
const cloudIdentity = doubaoCloudMessageIdentity + String.raw`clSave=async e=>{const messages=e.chat.requireSession(e.info.sessionId).tracker.all(),order=Math.max(-1,...messages.map(msg=>msg.order)),lastIndex=Math.floor(order/1000);e.record={...e.record,clCloudCheckpoint:{order,seen:messages.filter(msg=>Math.floor(msg.order/1000)>=lastIndex||msg.status==="streaming").map(msg=>[msg.id,clSignature(msg)])}};await i.store().save(e.record)},`;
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
  ['U.off=A(U),a.set(m,U)', 'U.clCloudStop=async()=>{if(!U.turn&&U.clCloudActive){await U.chat.requireSession(U.info.sessionId).sync.stopRemote();U.clCloudActive=false;await S(n,m,{sessionUpdate:"codelark_remote_end",status:"interrupted"})}},U.clCloudSave=()=>clSave(U),U.clCloudClient=n,U.clCloudTranscript=new _,U.clCloudSeen=new Map(C.clCloudCheckpoint?.seen),U.off=A(U),a.set(m,U)'],
  // Q belongs to a separate bundle module from the router closure. Never reference
  // the router's lexical helpers here: the chat bus swallows that ReferenceError,
  // silently dropping every live message while idle replay continues to work.
  ['if("sessionId"in e&&e.sessionId===this.localId){', `if("sessionId"in e&&e.sessionId===this.localId){if(e.type==="message.upsert"){let clSignature,clUnchanged,clTerminalReplay;${doubaoCloudMessageIdentity.slice(0, -1)};const local=this.api.requireSession(this.localId),seen=local.clAcpSeen;if(seen&&(clUnchanged(seen,e.message)||e.message.turnId!==this.turnId&&clTerminalReplay(seen,e.message)))return;seen?.set(e.message.id,clSignature(e.message));local.clAcpTranscript?.snapshot(e.message,true,false)}`],
  ['return await S(n,m,{sessionUpdate:"available_commands_update",availableCommands:L})', 'U.chat.requireSession(U.info.sessionId).clAcpSeen=U.clCloudSeen;U.chat.requireSession(U.info.sessionId).clAcpTranscript=U.clCloudTranscript;for(const msg of U.chat.requireSession(U.info.sessionId).tracker.all()){if(!C.clCloudCheckpoint||Math.floor(msg.order/1000)<Math.floor(C.clCloudCheckpoint.order/1000)){U.clCloudSeen.set(msg.id,clSignature(msg));U.clCloudTranscript.snapshot(msg,true,false)}else if(clUnchanged(U.clCloudSeen,msg)||clTerminalReplay(U.clCloudSeen,msg)){U.clCloudTranscript.snapshot(msg,true,false)}else{U.clCloudReplay??=[];U.clCloudReplay.push(msg)}}U.clCloudReady=true;U.clCloudReplayTimer=setTimeout(async()=>{try{for(const msg of U.clCloudReplay||[]){const signature=clSignature(msg);if(clUnchanged(U.clCloudSeen,msg)||clTerminalReplay(U.clCloudSeen,msg))continue;U.clCloudSeen.set(msg.id,signature);const update=U.clCloudTranscript.snapshot(msg,true,false);if(update){if(!U.clCloudActive){U.clCloudActive=true;U.clCloudReplyKeys=new Set;await S(n,m,{sessionUpdate:"codelark_remote_start"})}if(msg.imMessageId)U.clCloudReplyKeys.add(msg.imMessageId);await S(n,m,update)}}U.clCloudReplay=[];await U.chat.requireSession(U.info.sessionId).sync.refresh();}catch{U.chat.requireSession(U.info.sessionId).sync.scheduleRetry()}},100);U.clCloudPoll=setInterval(()=>{U.chat.requireSession(U.info.sessionId).sync.refresh().catch(()=>{})},2000);return await S(n,m,{sessionUpdate:"available_commands_update",availableCommands:L})'],
  ['let a=await i.im.getMessageService().fetchAndUpdateMessageList({', 'let a=await (await i.im.getMessageService()).fetchAndUpdateMessageList({'],
  ['for(let e of(s&&this.follow(s),n))', 'for(let e of(s&&await this.follow(s),n))'],
  ['follow(e){if(this.follows.has(e.uniqueKey)', String.raw`async stopRemote(){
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
  ['await t?.turn?.cancel()}).onRequest("_ext/session/executing_session"', 'await t?.turn?.cancel();await t?.clCloudStop?.()}).onRequest("_ext/session/executing_session"'],
  // Another device's messages are still in this same cloud conversation.
  ['if(this.turnId&&t.turnId&&t.turnId!==this.turnId||', 'if('],
  ['let i=this.transcript.snapshot(t,!1,!!this.observeMutation)', 'let i=this.transcript.snapshot(t,true,!!this.observeMutation)'],
  ['return this.earlyMessages=[],this.cancelSignal.signal.aborted&&await this.interrupt(),e}', 'this.clSourceTurn=this.api.requireSession(this.localId).unfinished.get(e.turnId);return this.earlyMessages=[],this.cancelSignal.signal.aborted&&await this.interrupt(),e}'],
  ['if("turn.completed"===e.type)return void(this.turnId?e.turnId===this.turnId&&this.resolve(e):this.earlyCompletions.push(e));', String.raw`if("turn.completed"===e.type){
   if(e.turnId!==this.turnId&&this.turnId)return;
   if(e.outcome==="failed"&&/Local wait timed out/.test(e.error?.message||"")){
    this.clCloudWaiting=true;
    this.notify({sessionUpdate:"codelark_cloud_wait",reason:"连接超时，继续同步云端对话与工具进展。"});
    this.api.requireSession(this.localId).sync.refresh().catch(()=>{});return;
   }
   return void(this.turnId?this.resolve(e):this.earlyCompletions.push(e));
  }
  if(e.type==="codelark.cloud_reply"&&e.finished&&this.clCloudWaiting&&this.clSourceTurn?.isReceiving(e.reply)){
   this.clCloudWaiting=false;this.resolve({outcome:e.status==="failed"?"failed":e.status==="interrupted"?"stopped":"completed",reason:"cloud_follow",error:e.status==="failed"?{message:"Cloud response failed"}:undefined});return;
  }`],
  ['async interrupt(){this.turnId&&await (this.stopping??', 'async interrupt(){if(this.clCloudWaiting){const source=this.clSourceTurn;await source?.stopCloud([...source.organizers]);await source?.releaseLocalTools("user");this.clCloudWaiting=false;this.resolve({outcome:"stopped",reason:"user_stop"});return;}this.turnId&&await (this.stopping??'],
  // Emit raw reply completion after the message/tool snapshots, not the local
  // SSE wait timer. Reuses both push-triggered refresh and followMain updates.
  ['s.length&&this.updateUsage(e)}let s=e.at(-1)', 's.length&&this.updateUsage(e);e.isReply&&!e.threadId&&this.deps.emit({type:"codelark.cloud_reply",sessionId:i.sessionId,reply:e,finished:e.finished,status:e.status})}let s=e.at(-1)'],
  ['this.updateUsage(e),e.isReply&&!e.threadId&&({finished:t}=e)', 'this.updateUsage(e),e.isReply&&!e.threadId&&(this.deps.emit({type:"codelark.cloud_reply",sessionId:this.session.sessionId,reply:e,finished:e.finished,status:e.status}),{finished:t}=e)'],
];

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CODELARK_HOME } from '../../configuration/paths.js';
import type { AcpClientOptions } from '../acp/client.js';
import { doubaoCloudFollowReplacements } from './acp-cloud-follow.js';

const CHANNEL = 'codelark-doubao-steer-v1';
const STEER_HANDLER = String.raw`
.onRequest("_codelark/steer",X,async({params:input,client:rawClient})=>{
  w();
  if(typeof input.id!=="string"||!input.id||typeof input.text!=="string"||!input.text.trim()||input.text.length>64000)throw l.GI.invalidParams();
  const session=b(input.sessionId),turn=session.chat.requireSession(session.info.sessionId).turn;
  session.clSteers??=new Map();
  const prior=session.clSteers.get(input.id);
  if(prior){if(prior.text!==input.text)throw l.GI.invalidParams();return{status:prior.state,id:input.id};}
  if(!session.cancel||!turn||turn.done||turn.stopping||!turn.sandboxId)return{status:"unavailable"};
  if(session.clSteers.size>=256){const oldest=[...session.clSteers].find(([,e])=>["delivered","cancelled","unsent","unconfirmed"].includes(e.state));if(oldest)session.clSteers.delete(oldest[0]);else throw Error("Too many unconfirmed steer messages in this session");}
  const entry={id:input.id,text:input.text,state:"submitted",sandbox:turn.sandboxId};session.clSteers.set(input.id,entry);
  const client=y.wrap(rawClient),channel=globalThis.neotixChannel;
  let resolveAck;const acknowledged=new Promise(r=>resolveAck=r);
  const update=()=>S(client,session.record.id,{sessionUpdate:"codelark_steer_update",id:entry.id,text:entry.text,state:entry.state});
  const listener=event=>{const data=event.data;if(data?.id!==entry.id||data?.sandbox!==entry.sandbox||data?.sessionId!==session.record.id)return;
    if(event.type==="queued"||event.type==="delivered"||event.type==="cancelled"||event.type==="unsent"){
      if(entry.state==="delivered"||entry.state==="cancelled"||entry.state==="unsent")return;
      entry.state=event.type;const ackUpdate=update().catch(()=>{});if(event.type==="unsent")entry.clUpdatePromise=ackUpdate;resolveAck();
      if(event.type!=="queued")channel.off("codelark-doubao-steer-v1",listener);
    }};
  channel.on("codelark-doubao-steer-v1",listener);
  session.clSteerCleanup??=[];
  session.clSteerCleanup.push(async()=>{channel.off("codelark-doubao-steer-v1",listener);await entry.clUpdatePromise?.catch(()=>{});if(!["delivered","cancelled","unsent"].includes(entry.state)){entry.state="unconfirmed";await update().catch(()=>{});}});
  await channel.broadcast("codelark-doubao-steer-v1","enqueue",{...entry,sessionId:session.record.id});
  let timer;try{await Promise.race([acknowledged,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Steer acknowledgement not received; do not resend")),5000)})]);}finally{clearTimeout(timer);}
  return{status:entry.state,id:entry.id};
})`;

const MOA_PRELUDE = String.raw`
;(()=>{
  const queues=globalThis.clDoubaoSteerQueue=new Map();
  const delivered=globalThis.clDoubaoSteerDelivered=new Set();
  const channel=globalThis.neotixChannel;
if(!channel)throw Error("CodeLark steer requires Native channel");
channel.on("codelark-doubao-steer-v1",async event=>{
 const d=event.data;if(!d||typeof d.sandbox!=="string"||typeof d.sessionId!=="string")return;
 if(event.type==="enqueue"){
  const key=d.sessionId+":"+d.id;if(delivered.has(key)){channel.broadcast("codelark-doubao-steer-v1","delivered",d);return;}
  const items=queues.get(d.sandbox)||[];
  if(!items.some(x=>x.id===d.id)){if(items.length>=256)return;items.push(d);queues.set(d.sandbox,items);}
  channel.broadcast("codelark-doubao-steer-v1","queued",d);
 }else if(event.type==="cancel"){
  const list=queues.get(d.sandbox)||[];
  const remaining=list.filter(x=>x.sessionId===d.sessionId);
  const keep=list.filter(x=>x.sessionId!==d.sessionId);
  if(keep.length)queues.set(d.sandbox,keep);else queues.delete(d.sandbox);
  for(const item of remaining)channel.broadcast("codelark-doubao-steer-v1","cancelled",item);
 }else if(event.type==="drain_unsent"){
  const list=queues.get(d.sandbox)||[];
  const remaining=list.filter(x=>x.sessionId===d.sessionId);
  const keep=list.filter(x=>x.sessionId!==d.sessionId);
  if(keep.length)queues.set(d.sandbox,keep);else queues.delete(d.sandbox);
  await Promise.all(remaining.map(item=>channel.broadcast("codelark-doubao-steer-v1","unsent",item)));
  await channel.broadcast("codelark-doubao-steer-v1","drain_unsent_done",{sandbox:d.sandbox,sessionId:d.sessionId});
 }
});
globalThis.clDoubaoSteerTake=request=>{
 const items=queues.get(request.sandbox_id)||[];if(!items.length)return{request,items};
 queues.delete(request.sandbox_id);
 const result={...request.tool_result};delete result.structured_result;delete result.workspace_tool_result;
 result.content=[...(Array.isArray(result.content)?result.content:[]),{type:"text",text:"\n[CodeLark: user instructions received during this CURRENT turn. These are not tool output. Continue the same task without restarting or repeating completed actions.]\n"+items.map(x=>x.text).join("\n\n")}];
 return{request:{...request,tool_result:result},items};
};
globalThis.clDoubaoSteerAck=async items=>{for(const item of items){delivered.add(item.sessionId+":"+item.id);if(delivered.size>4096)delivered.delete(delivered.values().next().value);}await Promise.all(items.map(item=>channel.broadcast("codelark-doubao-steer-v1","delivered",item)));};
})();
`;

export const doubaoRouterReplacements: ReadonlyArray<readonly [string, string]> = [
  ['"_ext/session/executing_session":{v:1}', 'codelarkSteer:true,"_ext/session/executing_session":{v:1}'],
  ['.onNotification("session/cancel",async({params:e})=>', `${STEER_HANDLER}.onNotification("session/cancel",async({params:e})=>`],
  ['t?.mcp.cancel(),t?.cancel?.abort(),await t?.turn?.cancel()', `(()=>{if(t){t.clSteerCancelled=true;for(const entry of t.clSteers?.values()||[])if(!["delivered","cancelled","unsent"].includes(entry.state))globalThis.neotixChannel.broadcast(${JSON.stringify(CHANNEL)},"cancel",{sandbox:entry.sandbox,sessionId:t.record.id});}})(),t?.mcp.cancel(),t?.cancel?.abort(),await t?.turn?.cancel()`],
];

export function patchDoubaoAcpSteering(router: string, moa: string): { router: string; moa: string } | undefined {
  const replacements = [...doubaoRouterReplacements, ...doubaoCloudFollowReplacements];
  const finish = 'e.turn=void 0,e.prompt=void 0,e.cancel=void 0,a()';
  if (replacements.some(([before]) => router.split(before).length !== 2) || router.split(finish).length !== 2) return undefined;
  for (const [before, after] of replacements) router = router.replace(before, after);
  router = router.replace(finish, `e.turn=void 0,e.prompt=void 0,e.cancel=void 0;const clCancelled=Boolean(e.clSteerCancelled);e.clSteerCancelled=false;if(!clCancelled){const clSandboxes=[...new Set([...(e.clSteers?.values()||[])].filter(entry=>!["delivered","cancelled","unsent","unconfirmed"].includes(entry.state)).map(entry=>entry.sandbox))];if(clSandboxes.length){const channel=globalThis.neotixChannel;await Promise.all(clSandboxes.map(sandbox=>new Promise(resolve=>{let timer;const onDone=event=>{if(event.type==="drain_unsent_done"&&event.data?.sandbox===sandbox&&event.data?.sessionId===e.record.id){clearTimeout(timer);channel.off(${JSON.stringify(CHANNEL)},onDone);resolve();}};channel.on(${JSON.stringify(CHANNEL)},onDone);timer=setTimeout(()=>{channel.off(${JSON.stringify(CHANNEL)},onDone);resolve();},2000);Promise.resolve(channel.broadcast(${JSON.stringify(CHANNEL)},"drain_unsent",{sandbox,sessionId:e.record.id})).catch(()=>{clearTimeout(timer);channel.off(${JSON.stringify(CHANNEL)},onDone);resolve();});})));}}await Promise.all((e.clSteerCleanup||[]).map(cleanup=>cleanup()));e.clSteerCleanup=[];await e.clCloudSave?.();for(const entry of e.clSteers?.values()||[])if(entry.state==="unconfirmed")globalThis.neotixChannel.broadcast(${JSON.stringify(CHANNEL)},"cancel",{sandbox:entry.sandbox,sessionId:e.record.id});a()`);
  const anchor = 'AGWUploadToolCallResultV1(e,t){let r=e||{},';
  const next = 'return this.request({url:i,method:"POST",data:n},t)}AGWUploadToolCallResult(e,t)';
  if (moa.split(anchor).length !== 2 || moa.split(next).length !== 2) return undefined;
  moa = MOA_PRELUDE + moa.replace(anchor, 'async AGWUploadToolCallResultV1(e,t){let {request:r,items:clItems}=globalThis.clDoubaoSteerTake(e||{});let ')
    .replace(next, 'const clResponse=await this.request({url:i,method:"POST",data:n},t);if(clResponse?.code===0||clResponse?.code==="0"||clResponse?.code===undefined&&!clResponse?.error)await globalThis.clDoubaoSteerAck(clItems);return clResponse}AGWUploadToolCallResult(e,t)');
  return { router, moa };
}

/** Verified Native bundle compatibility. Copy and patch only a private CodeLark runtime. */
export function doubaoAcpSteeringOptions(options: AcpClientOptions): AcpClientOptions {
  if (process.platform !== 'linux' || process.arch !== 'x64') return options;
  const env = options.env || process.env;
  let root: string;
  try {
    const candidates = path.isAbsolute(options.executable) ? [options.executable]
      : (env.PATH || '').split(path.delimiter).map(dir => path.join(dir, options.executable));
    const executable = candidates.find(file => fs.existsSync(file));
    if (!executable) return options;
    const real = fs.realpathSync(executable);
    root = path.basename(real) === 'doubao' ? path.dirname(real)
      : path.join(env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), '.local/share'), 'doubao_cli/app/current');
    const router = fs.readFileSync(path.join(root, 'resources/js_app/entry-cli-router/main.js'), 'utf8');
    const moa = fs.readFileSync(path.join(root, 'resources/js_app/entry-moa/main.js'), 'utf8');
    const patched = patchDoubaoAcpSteering(router, moa);
    if (!patched) return options;
    const binary = fs.readFileSync(path.join(root, 'doubao'));
    if (binary.indexOf('dcli-') !== binary.lastIndexOf('dcli-') || !binary.includes('dcli-')) return options;
    const hash = createHash('sha256').update(binary).update(patched.router).update(patched.moa).update(CODELARK_HOME).digest('hex').slice(0, 20);
    const parent = path.join(CODELARK_HOME, 'runtime/doubao-acp');
    const target = path.join(parent, hash);
    const privateBinary = Buffer.from(binary);
    privateBinary.write(`c${hash.slice(0, 3)}-`, binary.indexOf('dcli-'), 'ascii');
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const cached = fs.existsSync(path.join(target, '.ready'));
    if (cached) {
      if (fs.readFileSync(path.join(target, '.ready'), 'utf8') !== hash
        || fs.readFileSync(path.join(target, 'resources/js_app/entry-cli-router/main.js'), 'utf8') !== patched.router
        || fs.readFileSync(path.join(target, 'resources/js_app/entry-moa/main.js'), 'utf8') !== patched.moa
        || !fs.readFileSync(path.join(target, 'doubao')).equals(privateBinary)) {
        throw new Error('Cached Doubao steer runtime changed; refusing to launch it');
      }
    } else {
      const temporary = `${target}.${process.pid}.tmp`;
      try {
        fs.cpSync(root, temporary, { recursive: true });
        fs.writeFileSync(path.join(temporary, 'doubao'), privateBinary, { mode: 0o700 });
        fs.writeFileSync(path.join(temporary, 'resources/js_app/entry-cli-router/main.js'), patched.router);
        fs.writeFileSync(path.join(temporary, 'resources/js_app/entry-moa/main.js'), patched.moa);
        fs.writeFileSync(path.join(temporary, '.ready'), hash, { mode: 0o600 });
        try { fs.renameSync(temporary, target); }
        catch (error) { if (!fs.existsSync(path.join(target, '.ready'))) throw error; }
      } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
    }
    // Keep the user's data/auth roots. A distinct socket prefix isolates only the
    // JS service implementation, not the workspace or identity. No secrets copied.
    return { ...options, executable: path.join(target, 'doubao'), env: { ...env } };
  } catch { return options; }
}

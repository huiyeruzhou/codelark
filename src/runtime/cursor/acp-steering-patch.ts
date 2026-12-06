import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CODELARK_HOME } from '../../configuration/paths.js';
import type { AcpClientOptions } from '../acp/client.js';

// Cursor CLI exposes context injection in its TUI but not ACP. These anchors
// describe the verified 2026.11.22 ACP implementation. Patch only this child
// process; never rewrite the installed CLI or inherit the hook into its tools.
const STEER_METHOD = String.raw`
async codelarkSteer(input) {
  if (typeof input.id !== "string" || !input.id || typeof input.text !== "string" || !input.text.trim())
    throw new Error("Invalid steer input");
  this.clSteerInputs ??= new Map();
  const existing = this.clSteerInputs.get(input.id);
  if (existing) {
    if (existing.text !== input.text) throw new Error("Steer ID already belongs to another message");
    return { status: existing.state, id: input.id };
  }
  const active = this.clSteer;
  if (!active || !this.pendingPromptCancel || active.manager.abortRequested || !active.manager.acceptsActions)
    return { status: "unavailable" };
  if (this.clSteerInputs.size >= 256) {
    const oldest = [...this.clSteerInputs].find(([, entry]) => ["delivered", "rejected", "cancelled", "queuedForNextTurn", "unconfirmed"].includes(entry.state));
    if (oldest) this.clSteerInputs.delete(oldest[0]);
    else throw new Error("Too many unconfirmed steer messages");
  }
  const entry = { text: input.text, state: "submitted", runId: active.runId };
  this.clSteerInputs.set(input.id, entry);
  const message = new u.UserMessage({ text: input.text, messageId: input.id,
    mode: (0,R.cT)(this.agentStore.getMetadata("mode") ?? "default") });
  try {
    await active.manager.submitConversationAction(new u.ConversationAction({ action: {
      case: "injectContextAction", value: new u.hGJ({ injectionId: input.id, expectedRunId: active.runId,
        payload: { case: "userContext", value: new u.oW$({ userMessage: message }) } })
    } }));
  } catch (error) {
    // No automatic retry: a transport failure can race with server acceptance.
    entry.state = "unknown";
    throw error;
  }
  return { status: entry.state, id: input.id };
}
async codelarkSteerUpdate(update) {
  const message = update.message;
  const id = message.case === "contextInjectionState" ? message.value.injectionId
    : message.case === "userMessageAppended" ? message.value.userMessage?.messageId : undefined;
  const entry = id && this.clSteerInputs?.get(id);
  if (!entry) return;
  const state = message.case === "userMessageAppended" ? "delivered" : message.value.state?.state.case;
  if (!state || entry.state === "delivered" || entry.state === state) return;
  entry.state = state;
  await this.sendSessionUpdate({ sessionUpdate: "codelark_steer_update", id, state, text: entry.text });
}
async codelarkFinishSteers() {
  this.clSteer = undefined;
  for (const [id, entry] of this.clSteerInputs ?? []) {
    if (["delivered", "rejected", "cancelled", "queuedForNextTurn", "unconfirmed"].includes(entry.state)) continue;
    entry.state = "unconfirmed";
    await this.sendSessionUpdate({ sessionUpdate: "codelark_steer_update", id,
      state: entry.state, text: entry.text });
  }
}
`;

export const cursorAcpSteeringReplacements: ReadonlyArray<readonly [string, string]> = [
  ['return{protocolVersion:o.WP,agentCapabilities:a,authMethods:s}',
    'return{protocolVersion:o.WP,agentCapabilities:{...a,_meta:{...a._meta,codelarkSteer:true}},authMethods:s}'],
  ['async extMethod(e,t){if(e===S.Hn)',
    'async extMethod(e,t){if(e==="_codelark/steer")return this.sessions.get(t.sessionId)?.session.codelarkSteer(t)??{status:"unavailable"};if(e===S.Hn)'],
  ['async handlePrompt(e){this.pendingPromptCancel?.();', `${STEER_METHOD}async handlePrompt(e){this.pendingPromptCancel?.();`],
  ['this.pendingPromptCancel===l&&(this.pendingPromptCancel=null)',
    'this.pendingPromptCancel===l&&(this.pendingPromptCancel=null,await this.codelarkFinishSteers())'],
  ['x={sendUpdate:async(e,t)=>{this.claimTaskToolCall(t,s)',
    'x={sendUpdate:async(e,t)=>{await this.codelarkSteerUpdate(t);this.claimTaskToolCall(t,s)'],
  ['const I=await this.mcpLease.getTools(t);O=e=>',
    'const I=await this.mcpLease.getTools(t);O=e=>{c.reopen?.();const clRunId=v.generationUUID=crypto.randomUUID();this.clSteer={manager:c,runId:clRunId};return '],
  ['this.agentStore,I,v),await O(f)',
    'this.agentStore,I,v).finally(()=>{if(this.clSteer?.runId===clRunId)this.clSteer=undefined;c.close?.();});},await O(f)'],
];

export function patchCursorAcpSteering(source: string): string | undefined {
  if (cursorAcpSteeringReplacements.some(([before]) => source.split(before).length !== 2)) return undefined;
  for (const [before, after] of cursorAcpSteeringReplacements) source = source.replace(before, after);
  return source;
}

export function cursorAcpSteeringOptions(options: AcpClientOptions): AcpClientOptions {
  const env = options.env || process.env;
  const candidates = path.isAbsolute(options.executable) ? [options.executable]
    : (env.PATH || '').split(path.delimiter).map(dir => path.resolve(dir, options.executable));
  const executable = candidates.find(file => fs.existsSync(file));
  if (!executable) return options;
  let file: string, source: string;
  try {
    file = path.join(path.dirname(fs.realpathSync(executable)), '178.index.js');
    source = fs.readFileSync(file, 'utf8');
  } catch { return options; }
  if (!patchCursorAcpSteering(source)) return options;
  const sourceHash = createHash('sha256').update(source).digest('hex');
  const hook = `const Module = require('node:module'), crypto = require('node:crypto');
const injected = '--require ' + JSON.stringify(__filename);
const remaining = (process.env.NODE_OPTIONS || '').replace(injected, '').trim();
if (remaining) process.env.NODE_OPTIONS = remaining; else delete process.env.NODE_OPTIONS;
const compile = Module.prototype._compile;
Module.prototype._compile = function(source, filename) {
  if (filename === ${JSON.stringify(file)}) {
    if (crypto.createHash('sha256').update(source).digest('hex') !== ${JSON.stringify(sourceHash)})
      throw new Error('Cursor ACP changed after steer compatibility check');
    for (const [before, after] of ${JSON.stringify(cursorAcpSteeringReplacements)}) source = source.replace(before, after);
  }
  return compile.call(this, source, filename);
};
`;
  const hash = createHash('sha256').update(hook).digest('hex').slice(0, 20);
  const dir = path.join(CODELARK_HOME, 'runtime', 'cursor-acp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const preload = path.join(dir, `steer-${hash}.cjs`);
  if (!fs.existsSync(preload)) {
    const temporary = `${preload}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, hook, { mode: 0o600 });
      fs.renameSync(temporary, preload);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  return { ...options, env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --require ${JSON.stringify(preload)}`.trim() } };
}

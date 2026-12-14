import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CODELARK_HOME } from '../../configuration/paths.js';
import type { AcpClientOptions } from '../acp/client.js';

// Cursor CLI exposes context injection in its TUI but not ACP. Patch only this child
// process; never rewrite the installed CLI or inherit the hook into its tools.
function buildSteerMethod(pbVar: string, interactionUtilsVar: string): string {
  return String.raw`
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
  const message = new ${pbVar}.UserMessage({ text: input.text, messageId: input.id,
    mode: (0,${interactionUtilsVar}.cT)(this.agentStore.getMetadata("mode") ?? "default") });
  try {
    await active.manager.submitConversationAction(new ${pbVar}.ConversationAction({ action: {
      case: "injectContextAction", value: new ${pbVar}.hGJ({ injectionId: input.id, expectedRunId: active.runId,
        payload: { case: "userContext", value: new ${pbVar}.oW$({ userMessage: message }) } })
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
}

const STEER_METHOD = buildSteerMethod('u', 'R');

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

function matchUnique(source: string, pattern: RegExp): RegExpMatchArray | undefined {
  const matches = [...source.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : undefined;
}

export function resolveCursorAcpSteeringReplacements(
  source: string,
): Array<[string, string]> | undefined {
  if (cursorAcpSteeringReplacements.every(([before]) => source.split(before).length === 2)) {
    return cursorAcpSteeringReplacements.map(([before, after]) => [before, after]);
  }
  const capMatch = matchUnique(
    source,
    /return\{protocolVersion:([$\w.]+),agentCapabilities:([$\w]+),authMethods:([$\w]+)\}/g,
  );
  const extMatch = matchUnique(
    source,
    /async extMethod\(([$\w]+),([$\w]+)\)\{if\(\1===([$\w.]+)\)/g,
  );
  const promptMatch = matchUnique(
    source,
    /async handlePrompt\(([$\w]+)\)\{this\.pendingPromptCancel\?\.\(\);/g,
  );
  const finishMatch = matchUnique(
    source,
    /this\.pendingPromptCancel===([$\w]+)&&\(this\.pendingPromptCancel=null\)/g,
  );
  const sendUpdateMatch = matchUnique(
    source,
    /([$\w]+)=\{sendUpdate:async\(([$\w]+),([$\w]+)\)=>\{this\.claimTaskToolCall\(\3,([$\w]+)\)/g,
  );
  const runMatch = matchUnique(
    source,
    /const ([$\w]+)=await this\.mcpLease\.getTools\(([$\w]+)\);([$\w]+)=([$\w]+)=>this\.sharedServices\.agentClient\.run\(\2,this\.agentStore\.getConversationStateStructure\(\),\4,([$\w.]+),([$\w]+),this\.resources,this\.agentStore\.getBlobStore\(\),([$\w]+),this\.agentStore,\1,([$\w]+)\),await \3\(([$\w]+)\)/g,
  );
  if (!capMatch || !extMatch || !promptMatch || !finishMatch || !sendUpdateMatch || !runMatch) {
    return undefined;
  }

  const promptIndex = promptMatch.index ?? 0;
  const moduleStart = source.lastIndexOf('./src/acp/agent-session.ts', promptIndex);
  const moduleScope = moduleStart >= 0 ? source.slice(moduleStart, promptIndex) : source;
  const pbMatch = moduleScope.includes('agent_pb.js')
    ? matchUnique(moduleScope, /([$\w]+)=s\("\.\.\/proto\/dist\/generated\/agent\/v1\/agent_pb\.js"\)/g)
    : undefined;
  if (moduleScope.includes('agent_pb.js') && !pbMatch) return undefined;
  const iuMatch = moduleScope.includes('interaction-utils.ts')
    ? matchUnique(moduleScope, /([$\w]+)=s\("\.\/src\/utils\/interaction-utils\.ts"\)/g)
    : undefined;
  if (moduleScope.includes('interaction-utils.ts') && !iuMatch) return undefined;
  const pbVar = pbMatch?.[1] || 'u';
  const iuVar = iuMatch?.[1] || 'R';

  const [, toolsVar, ctxVar, runVar, argVar, , , managerVar, optsVar, actionVar] = runMatch;
  const beforeRun = `const ${toolsVar}=await this.mcpLease.getTools(${ctxVar});${runVar}=${argVar}=>`;
  const afterRun = `this.agentStore,${toolsVar},${optsVar}),await ${runVar}(${actionVar})`;
  const replacements: Array<[string, string]> = [
    [
      capMatch[0],
      `return{protocolVersion:${capMatch[1]},agentCapabilities:{...${capMatch[2]},_meta:{...${capMatch[2]}._meta,codelarkSteer:true}},authMethods:${capMatch[3]}}`,
    ],
    [
      extMatch[0],
      `async extMethod(${extMatch[1]},${extMatch[2]}){if(${extMatch[1]}==="_codelark/steer")return this.sessions.get(${extMatch[2]}.sessionId)?.session.codelarkSteer(${extMatch[2]})??{status:"unavailable"};if(${extMatch[1]}===${extMatch[3]})`,
    ],
    [promptMatch[0], `${buildSteerMethod(pbVar, iuVar)}${promptMatch[0]}`],
    [
      finishMatch[0],
      `this.pendingPromptCancel===${finishMatch[1]}&&(this.pendingPromptCancel=null,await this.codelarkFinishSteers())`,
    ],
    [
      sendUpdateMatch[0],
      `${sendUpdateMatch[1]}={sendUpdate:async(${sendUpdateMatch[2]},${sendUpdateMatch[3]})=>{await this.codelarkSteerUpdate(${sendUpdateMatch[3]});this.claimTaskToolCall(${sendUpdateMatch[3]},${sendUpdateMatch[4]})`,
    ],
    [
      beforeRun,
      `${beforeRun}{${managerVar}.reopen?.();const clRunId=${optsVar}.generationUUID=crypto.randomUUID();this.clSteer={manager:${managerVar},runId:clRunId};return `,
    ],
    [
      afterRun,
      `this.agentStore,${toolsVar},${optsVar}).finally(()=>{if(this.clSteer?.runId===clRunId)this.clSteer=undefined;${managerVar}.close?.();});},await ${runVar}(${actionVar})`,
    ],
  ];
  if (replacements.some(([before]) => source.split(before).length !== 2)) {
    return undefined;
  }
  return replacements;
}

export function patchCursorAcpSteering(source: string): string | undefined {
  const replacements = resolveCursorAcpSteeringReplacements(source);
  if (!replacements) return undefined;
  for (const [before, after] of replacements) source = source.replace(before, after);
  return source;
}

function findCursorAcpSessionChunk(
  runtimeDir: string,
): { file: string; source: string; replacements: Array<[string, string]>; sawCandidate: boolean } | undefined {
  const legacyFile = path.join(runtimeDir, '178.index.js');
  let sawCandidate = false;
  if (fs.existsSync(legacyFile)) {
    try {
      const source = fs.readFileSync(legacyFile, 'utf8');
      if (source.includes('handlePrompt') && source.includes('agentCapabilities')) sawCandidate = true;
      const replacements = resolveCursorAcpSteeringReplacements(source);
      if (replacements) return { file: legacyFile, source, replacements, sawCandidate };
    } catch {
      // Fall through to scanning chunk files.
    }
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(runtimeDir);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.index.js') || entry === '178.index.js') continue;
    const candidate = path.join(runtimeDir, entry);
    try {
      const source = fs.readFileSync(candidate, 'utf8');
      if (!source.includes('handlePrompt') || !source.includes('agentCapabilities')) continue;
      sawCandidate = true;
      const replacements = resolveCursorAcpSteeringReplacements(source);
      if (replacements) return { file: candidate, source, replacements, sawCandidate };
    } catch {
      // Ignore unreadable chunk files.
    }
  }
  if (sawCandidate) {
    console.warn(`[codelark] Cursor ACP steer compatibility check failed under ${runtimeDir}; launching without steer patch.`);
  }
  return undefined;
}

export function cursorAcpSteeringOptions(options: AcpClientOptions): AcpClientOptions {
  const env = options.env || process.env;
  const candidates = path.isAbsolute(options.executable) ? [options.executable]
    : (env.PATH || '').split(path.delimiter).map(dir => path.resolve(dir, options.executable));
  const executable = candidates.find(file => fs.existsSync(file));
  if (!executable) return options;
  let resolvedChunk: { file: string; source: string; replacements: Array<[string, string]> } | undefined;
  try {
    const runtimeDir = path.dirname(fs.realpathSync(executable));
    resolvedChunk = findCursorAcpSessionChunk(runtimeDir);
  } catch { return options; }
  if (!resolvedChunk) return options;
  const { file, source, replacements } = resolvedChunk;
  const sourceHash = createHash('sha256').update(source).digest('hex');
  const hook = `const Module = require('node:module'), crypto = require('node:crypto'), fs = require('node:fs');
const injected = '--require ' + JSON.stringify(__filename);
const remaining = (process.env.NODE_OPTIONS || '')
  .replace(injected, '')
  .replace(/--require\\s+(?:"([^"]+)"|'([^']+)'|(\\S+))/g, (match, q1, q2, bare) => {
    const target = q1 || q2 || bare;
    try { if (target && fs.realpathSync(target) === __filename) return ''; } catch {}
    return match;
  })
  .replace(/\\s+/g, ' ')
  .trim();
if (remaining) process.env.NODE_OPTIONS = remaining; else delete process.env.NODE_OPTIONS;
const compile = Module.prototype._compile;
Module.prototype._compile = function(source, filename) {
  if (filename === ${JSON.stringify(file)}) {
    if (crypto.createHash('sha256').update(source).digest('hex') !== ${JSON.stringify(sourceHash)})
      throw new Error('Cursor ACP changed after steer compatibility check');
    for (const [before, after] of ${JSON.stringify(replacements)}) source = source.replace(before, after);
  }
  return compile.call(this, source, filename);
};
`;
  const hash = createHash('sha256').update(hook).digest('hex').slice(0, 20);
  const dir = path.join(CODELARK_HOME, 'runtime', 'cursor-acp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const preload = path.join(fs.realpathSync(dir), `steer-${hash}.cjs`);
  if (!fs.existsSync(preload)) {
    const temporary = `${preload}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, hook, { mode: 0o600 });
      fs.renameSync(temporary, preload);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  return { ...options, env: { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --require ${JSON.stringify(preload)}`.trim() } };
}

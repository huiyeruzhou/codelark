import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, it } from 'node:test';
import { inspectCursorDesktopPatch, installCursorDesktopRealtimePatch, planCursorDesktopPatchInstall,
  resolveCursorDesktopPatchPaths, uninstallCursorDesktopRealtimePatch } from '../../../../runtime/cursor/desktop-realtime-patch.js';
const marker = '/* __CODELARK_CURSOR_DESKTOP_CONTROL_V3__ */';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
let root: string, previous: string | undefined, app: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-patch-lifecycle-'));
  previous = process.env.CODELARK_HOME; process.env.CODELARK_HOME = path.join(root, 'home');
  app = path.join(root, 'Cursor.app');
  const paths = resolveCursorDesktopPatchPaths(app);
  fs.mkdirSync(path.dirname(paths.glassBundlePath), { recursive: true });
  fs.writeFileSync(paths.productPath, JSON.stringify({ version: 'fixture' }));
  for (const file of [paths.mainBundlePath, paths.rendererBundlePath, paths.glassBundlePath]) fs.writeFileSync(file, 'original:'+path.basename(file));
});
afterEach(() => { if (previous === undefined) delete process.env.CODELARK_HOME; else process.env.CODELARK_HOME = previous; fs.rmSync(root, { recursive: true, force: true }); });
function layer(index: number, targets: string[]) {
  const dir = path.join(process.env.CODELARK_HOME!, 'backups', 'cursor-desktop', 'fixture', String(index));
  fs.mkdirSync(dir, { recursive: true });
  const files = targets.map((file) => {
    const before = fs.readFileSync(file, 'utf8'); const after = before + marker + index;
    const backup = path.join(dir, path.basename(file)); fs.writeFileSync(backup, before); fs.writeFileSync(file, after);
    return { path: file, backup, sha256: hash(before), patchedSha256: hash(after) };
  });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, marker: '__CODELARK_CURSOR_DESKTOP_CONTROL_V3__', appPath: app, appVersion: 'fixture', installedAt: '', files }));
  return files;
}
it('is opt-in and its status/install plan never modifies application files', () => {
  const paths = resolveCursorDesktopPatchPaths(app);
  const before = fs.readFileSync(paths.mainBundlePath, 'utf8');
  assert.throws(() => installCursorDesktopRealtimePatch(app), /--allow-app-modification/);
  assert.equal(inspectCursorDesktopPatch(app).state, 'not-installed');
  assert.equal(planCursorDesktopPatchInstall(app).action, 'install-plan');
  assert.equal(fs.readFileSync(paths.mainBundlePath, 'utf8'), before);
});
it('uninstalls every upgrade layer and a later-added Glass bundle back to stock, idempotently', () => {
  const p = resolveCursorDesktopPatchPaths(app); const targets = [p.mainBundlePath, p.rendererBundlePath, p.glassBundlePath];
  const originals = targets.map(file => fs.readFileSync(file, 'utf8'));
  layer(1, targets.slice(0, 2)); layer(2, targets.slice(0, 2)); layer(3, targets);
  assert.equal(inspectCursorDesktopPatch(app).canUninstall, true);
  const before = targets.map(file => fs.readFileSync(file, 'utf8'));
  assert.equal(uninstallCursorDesktopRealtimePatch(app, { dryRun: true }).action, 'uninstall-plan');
  assert.deepEqual(targets.map(file => fs.readFileSync(file, 'utf8')), before);
  assert.equal(uninstallCursorDesktopRealtimePatch(app).action, 'uninstalled');
  assert.deepEqual(targets.map(file => fs.readFileSync(file, 'utf8')), originals);
  assert.equal(uninstallCursorDesktopRealtimePatch(app).action, 'not-installed');
  assert.equal(inspectCursorDesktopPatch(app).state, 'not-installed');
});
for (const failure of ['external-change', 'corrupt-backup'] as const) it(`validates all files before uninstall: ${failure}`, () => {
  const p = resolveCursorDesktopPatchPaths(app); const targets = [p.mainBundlePath, p.rendererBundlePath, p.glassBundlePath];
  const files = layer(1, targets);
  if (failure === 'external-change') fs.appendFileSync(targets[2]!, 'external modification');
  else fs.writeFileSync(files[2]!.backup, 'corrupt');
  const before = targets.map(file => fs.readFileSync(file, 'utf8'));
  assert.equal(inspectCursorDesktopPatch(app).canUninstall, false);
  assert.throws(() => uninstallCursorDesktopRealtimePatch(app), /备份链/);
  assert.deepEqual(targets.map(file => fs.readFileSync(file, 'utf8')), before);
});

it('the actual CLI defaults to a read-only install plan and supports full uninstall aliases', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../../../../entrypoints/cli.ts', import.meta.url));
  const invoke = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', cli, 'cursor-desktop-patch', ...args, '--app', app], { encoding: 'utf8', timeout: 20_000 }));
  const p = resolveCursorDesktopPatchPaths(app), targets = [p.mainBundlePath, p.rendererBundlePath, p.glassBundlePath];
  const originals = targets.map(file => fs.readFileSync(file, 'utf8'));
  assert.equal(invoke().action, 'status');
  assert.equal(invoke('install').action, 'install-plan');
  assert.equal(invoke('install', '--allow-app-modification', '--dry-run').action, 'install-plan');
  assert.deepEqual(targets.map(file => fs.readFileSync(file, 'utf8')), originals);
  layer(1, targets);
  assert.equal(invoke('uninstall', '--dry-run').action, 'uninstall-plan');
  assert.equal(invoke('restore').action, 'uninstalled');
  assert.deepEqual(targets.map(file => fs.readFileSync(file, 'utf8')), originals);
  assert.equal(invoke('uninstall').action, 'not-installed');
});

it('detects 3.34 renderer revision upgrades on existing v4 installs, upgrades cleanly from stock backup, and fully uninstalls back to stock', () => {
  const p = resolveCursorDesktopPatchPaths(app);
  const stockMain = `/* main 3.34 fixture */
var gz=1,hM=256*1024;
function fz(e){return typeof e==="object"&&e!==null}
function pz(e){return typeof e==="string"&&e.length>0}
function woe(e){return typeof e==="object"&&e!==null}
function mRt(e){return e.isBuilt?e.featureGateEnabled&&e.userEnabled:!0}
function Yft(e){return e===void 0||typeof e=="boolean"}function Zft(e){return new TextEncoder().encode(e).byteLength}function Jft(e){if(!(!fz(e)||typeof e.type!="string")){if(e.type==="listThreads")return{type:"listThreads"};if(!(e.type!=="sendMessage"||!pz(e.threadId)||typeof e.text!="string"||Zft(e.text)>hM||!Yft(e.force)))return{type:"sendMessage",threadId:e.threadId,text:e.text,...e.force===void 0?{}:{force:e.force}}}}
var Lb,Ov,Toe,yoe,Eoe,m2,Soe,koe=(()=>{"use strict";Lb="cursor.desktopBridge.enabled",Ov="cursor/desktopBridgeUserEnabled",Toe="cursor.desktopBridge.rendererInvocationToken",yoe="composer.desktopBridge.listThreads",Eoe="composer.desktopBridge.sendMessage",m2="ready";return true})();
function TRt(e){if(!woe(e)||typeof e.outcome!="string")return!1;switch(e.outcome){case"submitted":case"queued":return typeof e.threadTitle=="string";case"not-found":return!0;case"not-sendable":return typeof e.reason=="string";case"error":return typeof e.message=="string";default:return!1}}
class Host{
  constructor(){this.windows=[{id:1}]}
  orderedWindows(){return this.windows}
  bridgeActionArgs(w,a){return{windowId:w,...a}}
  async dispatch(e){switch(e.type){case"sendMessage":return this.sendMessage(e);default:return e}}
  async sendMessage(e){let t;for(const n of this.orderedWindows()){const r=await this.nativeHostMainService.runActionInWindow(void 0,{windowId:n.id,actionId:Eoe,args:this.bridgeActionArgs(n.id,{threadId:e.threadId,text:e.text,force:e.force}),waitForResult:!0});switch(r?.outcome){case"submitted":case"queued":return{status:r.outcome,threadId:e.threadId,windowId:n.id,threadTitle:r.threadTitle};}}return t??{status:"unknown-thread"}}closeServer(){}
}`;
  const stockDesktop = `function pMg(e){return e.isBuilt?e.featureGateEnabled&&e.userEnabled:!0}
var gMg="composer.desktopBridge.listThreads",fMg="composer.desktopBridge.sendMessage",vMg=0;
function CMg(e){const i={};const n=uyu({type:"sendMessage",threadId:e.threadId,text:e.text,force:e.force});if(n?.type==="sendMessage")return{...i,...n}}
var RMg=class extends Le{constructor(){super({id:fMg,title:{value:"Send Desktop Bridge Message",original:"Send Desktop Bridge Message"}})}},w$r=class extends Z{};
Se(IMg),Se(RMg),sn();
class Agent{abortChat(){this._withLiveAgentSync("abortChat",e=>e.abortChat())}}`;
  const stockGlass = `function H$0(t){return t.isBuilt?t.featureGateEnabled&&t.userEnabled:!0}
var W$0="composer.desktopBridge.listThreads",j$0="composer.desktopBridge.sendMessage",V$0=0;
function Y$0(t){const n={};const i=ref({type:"sendMessage",threadId:t.threadId,text:t.text,force:t.force});if(i?.type==="sendMessage")return{...n,...i}}
var tq0=class extends Lt{constructor(){super({id:j$0,title:{value:"Send Desktop Bridge Message",original:"Send Desktop Bridge Message"}})}},b_a=class extends Ie{};
kt(eq0),kt(tq0),Qs();
class Agent{abortChat(){this._withLiveAgentSync("abortChat",t=>t.abortChat())}}`;
  fs.writeFileSync(p.mainBundlePath, stockMain);
  fs.writeFileSync(p.rendererBundlePath, stockDesktop);
  fs.writeFileSync(p.glassBundlePath, stockGlass);

  // Install current R2 patch first, then simulate an earlier v4 install missing the 3.34 R2 revision marker
  const firstInstall = installCursorDesktopRealtimePatch(app, { allowAppModification: true });
  assert.equal(firstInstall.action, 'installed');
  const installedStatus = inspectCursorDesktopPatch(app);
  assert.equal(installedStatus.state, 'installed');
  assert.equal(installedStatus.upgradeAvailable, false);
  assert.equal(installCursorDesktopRealtimePatch(app, { allowAppModification: true }).action, 'already-installed');

  // Downgrade on-disk renderer bundles to simulate pre-R2 v4 install backed by the same verified manifest
  const manifestPath = path.join(firstInstall.backupDirectory!, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const file of manifest.files) {
    if (file.path === p.rendererBundlePath || file.path === p.glassBundlePath) {
      const stripped = fs.readFileSync(file.path, 'utf8').replaceAll('/* __CODELARK_CURSOR_DESKTOP_334_R3__ */\n', '');
      fs.writeFileSync(file.path, stripped);
      file.patchedSha256 = hash(stripped);
    }
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const preUpgrade = inspectCursorDesktopPatch(app);
  assert.equal(preUpgrade.state, 'installed');
  assert.equal(preUpgrade.upgradeAvailable, true);
  assert.equal(preUpgrade.canUninstall, true);

  const upgraded = installCursorDesktopRealtimePatch(app, { allowAppModification: true });
  assert.equal(upgraded.action, 'installed');
  assert.equal(inspectCursorDesktopPatch(app).upgradeAvailable, false);
  assert.equal(inspectCursorDesktopPatch(app).canUninstall, true);
  assert.equal(fs.readFileSync(p.rendererBundlePath, 'utf8').includes('__CODELARK_CURSOR_DESKTOP_334_R3__'), true);
  assert.equal(fs.readFileSync(p.glassBundlePath, 'utf8').includes('__CODELARK_CURSOR_DESKTOP_334_R3__'), true);

  assert.equal(uninstallCursorDesktopRealtimePatch(app).action, 'uninstalled');
  assert.equal(fs.readFileSync(p.mainBundlePath, 'utf8'), stockMain);
  assert.equal(fs.readFileSync(p.rendererBundlePath, 'utf8'), stockDesktop);
  assert.equal(fs.readFileSync(p.glassBundlePath, 'utf8'), stockGlass);
});

import '../../../setup/test-setup.js';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runScript(options: {
  script: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', options.script, ...(options.args || [])], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...options.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${options.script} timed out after ${options.timeoutMs}ms\n${stdout}\n${stderr}`));
    }, options.timeoutMs || 60_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function runSetupWizardEval(options: {
  code: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--eval', options.code], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...options.env,
        FORCE_COLOR: '0',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: options.signal,
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`setup wizard eval timed out after ${options.timeoutMs}ms\n${stdout}\n${stderr}`));
    }, options.timeoutMs || 15_000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

// Two evaluations each have a 15s subprocess budget. Let both finish and clean up.
test('setup wizard tmux prerequisite check observes the isolated PATH', { timeout: 35_000 }, async (t) => {
  const runRoot = tempDir('clk-setup-wizard-tmux-check-local-e2e-');
  try {
    const fakeBin = path.join(runRoot, 'fake-bin');
    const emptyBin = path.join(runRoot, 'empty-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });
    const fakeTmuxPath = path.join(fakeBin, process.platform === 'win32' ? 'tmux.cmd' : 'tmux');
    fs.writeFileSync(
      fakeTmuxPath,
      process.platform === 'win32'
        ? '@echo off\r\necho tmux 3.4\r\nexit /b 0\r\n'
        : '#!/bin/sh\necho "tmux 3.4"\n',
    );
    fs.chmodSync(fakeTmuxPath, 0o755);

    const code = [
      "import { isTmuxCommandAvailable } from './src/entrypoints/setup-wizard.ts';",
      'const ok = await isTmuxCommandAvailable();',
      'console.log(JSON.stringify({ ok }));',
    ].join('\n');

    const available = await runSetupWizardEval({
      code,
      signal: t.signal,
      env: { PATH: fakeBin },
    });
    assert.equal(available.code, 0, available.stderr);
    assert.deepEqual(JSON.parse(available.stdout), { ok: true });

    const missing = await runSetupWizardEval({
      code,
      signal: t.signal,
      env: { PATH: emptyBin },
    });
    assert.equal(missing.code, 0, missing.stderr);
    assert.deepEqual(JSON.parse(missing.stdout), { ok: false });
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

// The real script owns a 60s deadline; the outer test also allows cleanup.
test('setup wizard real script runs in an isolated local e2e home and cleans its run root', { timeout: 65_000 }, async (t) => {
  const runRoot = tempDir('clk-setup-wizard-real-local-e2e-');
  fs.rmSync(runRoot, { recursive: true, force: true });

  const result = await runScript({
    script: 'scripts/setup-wizard-real-e2e.ts',
    signal: t.signal,
    args: ['--run-root', runRoot],
    env: {
      CODELARK_SETUP_WIZARD_REAL_E2E: '1',
      CODELARK_REAL_FEISHU_TEST_APP_ID: 'cli_setup_wizard_local_e2e',
      CODELARK_REAL_FEISHU_TEST_APP_SECRET: 'setup-wizard-local-e2e-secret',
      CODELARK_REAL_FEISHU_TEST_SITE: 'feishu',
    },
  });

  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    ok?: boolean;
    cleanedRunRoot?: boolean;
    codelarkHome?: string;
    configTomlPath?: string;
    globalLarkCliConfigPath?: string;
    globalLarkCliConfigUnchanged?: boolean;
    realLarkCliConfigInit?: boolean;
    larkCliFileMasterKeyPrepared?: boolean;
    existingGlobalAppId?: string;
    daemonLarkCliConfigDir?: string | null;
    daemonLarkChannelHome?: string | null;
    daemonPathHead?: string;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.cleanedRunRoot, true);
  assert.equal(fs.existsSync(runRoot), false);
  assert.match(parsed.configTomlPath || '', /config\.toml$/);
  assert.match(parsed.globalLarkCliConfigPath || '', /\.lark-cli[\\/]config\.json$/);
  assert.equal(parsed.globalLarkCliConfigUnchanged, true);
  assert.equal(parsed.realLarkCliConfigInit, true);
  assert.equal(parsed.larkCliFileMasterKeyPrepared, process.platform === 'darwin');
  assert.equal(parsed.existingGlobalAppId, 'cli_existing_global_binding');
  assert.equal(parsed.daemonLarkCliConfigDir, null);
  assert.equal(parsed.daemonLarkChannelHome, null);
  assert.notEqual(parsed.daemonPathHead, path.join(parsed.codelarkHome || '', 'runtime', 'bin'));
});

test('setup wizard real script can write Kimi as the configured runtime', { timeout: 65_000 }, async (t) => {
  const runRoot = tempDir('clk-setup-wizard-real-kimi-local-e2e-');
  fs.rmSync(runRoot, { recursive: true, force: true });

  const result = await runScript({
    script: 'scripts/setup-wizard-real-e2e.ts',
    signal: t.signal,
    args: ['--run-root', runRoot, '--runtime', 'kimi'],
    env: {
      CODELARK_SETUP_WIZARD_REAL_E2E: '1',
      CODELARK_REAL_FEISHU_TEST_APP_ID: 'cli_setup_wizard_kimi_local_e2e',
      CODELARK_REAL_FEISHU_TEST_APP_SECRET: 'setup-wizard-kimi-local-e2e-secret',
      CODELARK_REAL_FEISHU_TEST_SITE: 'feishu',
    },
  });

  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    ok?: boolean;
    cleanedRunRoot?: boolean;
    runtimeChoice?: string;
    runtimeAgent?: string;
    kimiProvider?: string;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.cleanedRunRoot, true);
  assert.equal(parsed.runtimeChoice, 'kimi');
  assert.equal(parsed.runtimeAgent, 'kimi');
  assert.equal(parsed.kimiProvider, 'tmux');
  assert.equal(fs.existsSync(runRoot), false);
});

test('setup wizard real script cleans its run root after a post-setup failure', { timeout: 65_000 }, async (t) => {
  const runRoot = tempDir('clk-setup-wizard-real-failure-local-e2e-');
  fs.rmSync(runRoot, { recursive: true, force: true });

  const result = await runScript({
    script: 'scripts/setup-wizard-real-e2e.ts',
    signal: t.signal,
    args: ['--run-root', runRoot, '--simulate-failure-after-sync'],
    env: {
      CODELARK_SETUP_WIZARD_REAL_E2E: '1',
      CODELARK_REAL_FEISHU_TEST_APP_ID: 'cli_setup_wizard_failure_local_e2e',
      CODELARK_REAL_FEISHU_TEST_APP_SECRET: 'setup-wizard-failure-local-e2e-secret',
      CODELARK_REAL_FEISHU_TEST_SITE: 'feishu',
    },
  });

  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /simulated setup wizard real e2e failure after setup/);
  assert.equal(fs.existsSync(runRoot), false);
});

test('interactive setup wizard e2e is registered under local e2e and remains explicitly gated', { timeout: 605_000 }, async (t) => {
  if (process.env.CODELARK_SETUP_WIZARD_INTERACTIVE_LOCAL_E2E !== '1') {
    t.skip('set CODELARK_SETUP_WIZARD_INTERACTIVE_LOCAL_E2E=1 to run the interactive QR-code setup wizard flow');
    return;
  }

  const runRoot = tempDir('clk-setup-wizard-interactive-local-e2e-');
  const larkCliTestEnvFile = process.env.CODELARK_SETUP_WIZARD_LARK_CLI_TEST_ENV_FILE;
  assert.ok(
    larkCliTestEnvFile,
    'set CODELARK_SETUP_WIZARD_LARK_CLI_TEST_ENV_FILE to an existing private test App env file',
  );
  fs.rmSync(runRoot, { recursive: true, force: true });
  try {
    const result = await runScript({
      script: 'scripts/setup-wizard-real-wizard-e2e.ts',
      signal: t.signal,
      args: ['--run-root', runRoot, '--lark-cli-test-env-file', larkCliTestEnvFile],
      env: {
        CODELARK_SETUP_WIZARD_REAL_E2E: '1',
      },
      timeoutMs: 600_000,
    });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /"ok": true/);
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true });
  }
});

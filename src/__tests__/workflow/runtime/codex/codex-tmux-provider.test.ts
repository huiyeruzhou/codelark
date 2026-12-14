import '../../../setup/test-setup.js';
import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  buildCodexTuiShellCommand,
  buildCodexTuiTmuxCommand,
  buildCodexTuiArgs,
  buildCodexTuiEnv,
  buildCodexTuiSelectionChoiceActions,
  compactCodexTuiUpdateProgress,
  createCodexTuiSelectionPromptMonitor,
  hasCodexTuiTrustPrompt,
  hasCodexTuiInputPrompt,
  hasCodexTuiSelectionPrompt,
  injectPromptIntoTmuxPane,
  isTruthyEnv,
  markCodexTuiSelectionPromptActionSent,
  observeStableCodexTuiSelectionPrompt,
  parseCodexTuiSelectionPrompt,
  parsePositiveIntEnv,
  requestCodexTuiTrustConfirmation,
  requestCodexTuiUpdateConfirmation,
  shouldUseCodexTmuxTui,
  waitForStableCodexTmuxInputPrompt,
} from '../../../../runtime/codex/tmux-provider.js';
import type { TmuxCore } from '../../../../runtime/tmux/core.js';
import { PendingPermissions } from '../../../../runtime/permission-gateway.js';
import {
  buildShellSnapshotLaunchCommand,
  buildShellSnapshotContent,
  detectCodexShellType,
  quoteCommandLineArg,
  resolveDefaultUserShell,
} from '../../../../runtime/codex/shell-snapshot.js';

const execFileAsync = promisify(execFile);
const CODEX_TUI_CONFIRM_FOOTER = 'Press enter to confirm or esc to cancel';
const CODEX_TUI_CONTINUE_FOOTER = 'Press enter to continue';
const CODEX_TUI_GO_BACK_FOOTER = 'Press enter to confirm or esc to go back';

async function tmuxAvailable(): Promise<boolean> {
  try {
    await execFileAsync('tmux', ['-V']);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function tmuxLaunchCommandArgs(args: string[]): string[] {
  return process.platform === 'win32'
    ? args
    : [args.map((value) => quoteCommandLineArg(value)).join(' ')];
}

describe('codex-tmux-provider', () => {
  it('waits for the post-trust Codex input screen to stop redrawing before injection', async () => {
    const envNames = [
      'CODELARK_CODEX_TMUX_INPUT_READY_TIMEOUT_MS',
      'CODELARK_CODEX_TMUX_INPUT_READY_STABLE_MS',
      'CODELARK_CODEX_TMUX_INPUT_READY_POLL_MS',
    ];
    const previous = new Map(envNames.map((name) => [name, process.env[name]]));
    process.env.CODELARK_CODEX_TMUX_INPUT_READY_TIMEOUT_MS = '1000';
    process.env.CODELARK_CODEX_TMUX_INPUT_READY_STABLE_MS = '75';
    process.env.CODELARK_CODEX_TMUX_INPUT_READY_POLL_MS = '25';
    const screens = [
      'Do you trust the contents of this directory?\n› 1. Yes, continue\nPress enter to continue',
      'OpenAI Codex\n› Ask Codex to do anything\ngpt-5.4 low',
      'Model changed to gpt-5.6 medium\nOpenAI Codex\n› Ask Codex to do anything\ngpt-5.6 medium',
    ];
    let captures = 0;
    let finalScreenFirstSeenAt = 0;
    const core = {
      capturePane: async () => {
        const screen = screens[Math.min(captures, screens.length - 1)]!;
        captures += 1;
        if (captures === screens.length) finalScreenFirstSeenAt = Date.now();
        return { command: `capture-${captures}`, screen };
      },
    } as Pick<TmuxCore, 'capturePane'>;

    try {
      assert.equal(hasCodexTuiInputPrompt(screens[0]!), false);
      assert.equal(hasCodexTuiInputPrompt(screens[1]!), true);
      assert.equal(hasCodexTuiInputPrompt([
        '• Working (2m 54s • esc to interrupt)',
        '',
        '› Implement {feature}',
        '',
        '  model-name medium · /workspace/project',
      ].join('\n')), true);
      const result = await waitForStableCodexTmuxInputPrompt({
        targetPane: 'codex_ready:0.0',
        core,
      });
      assert.match(result.screen, /Model changed to gpt-5\.6 medium/);
      assert.ok(captures > screens.length, 'the final screen must be observed again');
      assert.ok(Date.now() - finalScreenFirstSeenAt >= 75, 'the final screen must remain stable for the configured interval');
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('resolves a Codex startup selection before declaring the input prompt ready', async () => {
    const envNames = [
      'CODELARK_CODEX_TMUX_INPUT_READY_TIMEOUT_MS',
      'CODELARK_CODEX_TMUX_INPUT_READY_STABLE_MS',
      'CODELARK_CODEX_TMUX_INPUT_READY_POLL_MS',
    ];
    const previous = new Map(envNames.map((name) => [name, process.env[name]]));
    process.env.CODELARK_CODEX_TMUX_INPUT_READY_TIMEOUT_MS = '1500';
    process.env.CODELARK_CODEX_TMUX_INPUT_READY_STABLE_MS = '50';
    process.env.CODELARK_CODEX_TMUX_INPUT_READY_POLL_MS = '25';
    const modelSelection = [
      'GPT-5.4 is no longer available',
      "Choose how you'd like Codex to proceed.",
      '› 1. Try new model',
      '  2. Use existing model',
      'Use ↑/↓ to move, press enter to confirm',
    ].join('\n');
    let resolved = false;
    const promptKinds: string[] = [];
    const core = {
      capturePane: async () => ({
        command: 'capture',
        screen: resolved
          ? 'OpenAI Codex\n› Ask Codex to do anything\ngpt-5.6 medium'
          : modelSelection,
      }),
    } as Pick<TmuxCore, 'capturePane'>;

    try {
      const result = await waitForStableCodexTmuxInputPrompt({
        targetPane: 'codex_model_migration:0.0',
        core,
        onSelectionPrompt: async (prompt) => {
          promptKinds.push(prompt.kind);
          resolved = true;
        },
      });
      assert.deepEqual(promptKinds, ['model_migration']);
      assert.match(result.screen, /Ask Codex to do anything/);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('parses truthy env values for the tmux TUI switch', () => {
    assert.equal(isTruthyEnv('true'), true);
    assert.equal(isTruthyEnv('1'), true);
    assert.equal(isTruthyEnv('yes'), true);
    assert.equal(isTruthyEnv('on'), true);
    assert.equal(isTruthyEnv('false'), false);
    assert.equal(isTruthyEnv(undefined), false);
  });

  it('builds the Codex TUI env without legacy lark-cli overrides', () => {
    const sourcePath = ['/usr/bin', '/bin'].join(path.delimiter);
    const env = buildCodexTuiEnv({
      PATH: sourcePath,
      HOME: '/Users/tester',
      CODELARK_CODEX_API_KEY: 'legacy-key',
      LARK_CHANNEL: '1',
      LARK_CHANNEL_HOME: '/Users/tester/.codelark',
      LARK_CHANNEL_CONFIG: '/Users/tester/.codelark/runtime/lark-cli-source/config.json',
      LARKSUITE_CLI_CONFIG_DIR: '/Users/tester/.codelark/runtime/lark-cli',
      OPENAI_API_KEY: 'official-key',
      GIT_TERMINAL_PROMPT: '1',
    });

    assert.equal(env.PATH, sourcePath);
    assert.equal(env.HOME, '/Users/tester');
    assert.equal(env.OPENAI_API_KEY, 'official-key');
    assert.equal(env.CODELARK_CODEX_API_KEY, 'legacy-key');
    assert.equal(env.LARK_CHANNEL, undefined);
    assert.equal(env.LARK_CHANNEL_HOME, undefined);
    assert.equal(env.LARK_CHANNEL_CONFIG, undefined);
    assert.equal(env.LARKSUITE_CLI_CONFIG_DIR, undefined);
    assert.equal(env.CODEX_API_KEY, undefined);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  });

  it('removes the deprecated CodeLark lark-cli shim from inherited PATH', () => {
    const runtimeBin = path.join(process.env.CODELARK_HOME!, 'runtime', 'bin');
    const env = buildCodexTuiEnv({
      PATH: ['/usr/bin', runtimeBin, '/bin'].join(path.delimiter),
    });

    assert.equal(env.PATH, ['/usr/bin', '/bin'].join(path.delimiter));
  });

  it('uses env fallbacks when optional integer values are unset or empty', () => {
    const oldValue = process.env.CODELARK_TEST_INT;
    try {
      delete process.env.CODELARK_TEST_INT;
      assert.equal(parsePositiveIntEnv('CODELARK_TEST_INT', 1200, 0), 1200);

      process.env.CODELARK_TEST_INT = '';
      assert.equal(parsePositiveIntEnv('CODELARK_TEST_INT', 1200, 0), 1200);

      process.env.CODELARK_TEST_INT = '0';
      assert.equal(parsePositiveIntEnv('CODELARK_TEST_INT', 1200, 0), 0);

      process.env.CODELARK_TEST_INT = '2500';
      assert.equal(parsePositiveIntEnv('CODELARK_TEST_INT', 1200, 0), 2500);
    } finally {
      if (oldValue === undefined) delete process.env.CODELARK_TEST_INT;
      else process.env.CODELARK_TEST_INT = oldValue;
    }
  });

  it('enables the tmux TUI provider path from supported env aliases', () => {
    const oldUseTmux = process.env.CODELARK_CODEX_USE_TMUX_TUI;
    const oldTmuxTui = process.env.CODELARK_CODEX_TMUX_TUI;
    const oldTui = process.env.CODELARK_CODEX_TUI;
    try {
      delete process.env.CODELARK_CODEX_USE_TMUX_TUI;
      delete process.env.CODELARK_CODEX_TMUX_TUI;
      delete process.env.CODELARK_CODEX_TUI;
      assert.equal(shouldUseCodexTmuxTui(), false);

      process.env.CODELARK_CODEX_USE_TMUX_TUI = 'true';
      assert.equal(shouldUseCodexTmuxTui(), true);

      delete process.env.CODELARK_CODEX_USE_TMUX_TUI;
      process.env.CODELARK_CODEX_TMUX_TUI = '1';
      assert.equal(shouldUseCodexTmuxTui(), true);

      delete process.env.CODELARK_CODEX_TMUX_TUI;
      process.env.CODELARK_CODEX_TUI = 'yes';
      assert.equal(shouldUseCodexTmuxTui(), true);
    } finally {
      if (oldUseTmux === undefined) delete process.env.CODELARK_CODEX_USE_TMUX_TUI;
      else process.env.CODELARK_CODEX_USE_TMUX_TUI = oldUseTmux;
      if (oldTmuxTui === undefined) delete process.env.CODELARK_CODEX_TMUX_TUI;
      else process.env.CODELARK_CODEX_TMUX_TUI = oldTmuxTui;
      if (oldTui === undefined) delete process.env.CODELARK_CODEX_TUI;
      else process.env.CODELARK_CODEX_TUI = oldTui;
    }
  });

  it('detects Codex TUI trust prompts from captured terminal text', () => {
    assert.equal(hasCodexTuiTrustPrompt('Do you trust the contents of this directory?\nPress enter to continue'), true);
    assert.equal(hasCodexTuiTrustPrompt('OpenAI Codex\n› Explain this codebase'), false);
  });

  it('detects and summarizes Codex TUI update prompts', () => {
    const screen = [
      'Update available! 0.135.0 -> 0.136.0',
      'Release notes: https://github.com/openai/codex/releases/latest',
      '› 1. Update now',
      '  2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    assert.equal(hasCodexTuiSelectionPrompt(screen), true);
    assert.equal(hasCodexTuiSelectionPrompt('OpenAI Codex\n› Explain this codebase'), false);
    assert.equal(hasCodexTuiSelectionPrompt([
      'Update available! 0.135.0 -> 0.136.0',
      '› 1. Update now',
      '  2. Skip',
      '  3. Skip until next version',
    ].join('\n')), false);
    assert.equal(hasCodexTuiSelectionPrompt([
      'Update available! 0.135.0 -> 0.136.0',
      '  1. Update now',
      '› 2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n')), false);
    assert.equal(hasCodexTuiSelectionPrompt([
      'Update available! 0.135.0 -> 0.136.0',
      '› 1. Update now',
      '  2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONTINUE_FOOTER,
    ].join('\n')), true);
    assert.equal(
      compactCodexTuiUpdateProgress('\x1b[32mUpdating Codex via npm\x1b[0m\r\nDone\n'),
      'Updating Codex via npm\nDone',
    );
  });

  it('parses ratatui-rendered Codex update prompt choices from a prompt cursor on row one', () => {
    const screen = [
      '  ✨ Update available! 0.0.0 -> 9.9.9',
      '',
      '  Release notes: https://github.com/openai/codex/releases/latest',
      '',
      '› 1. Update now (runs `npm install -g @openai/codex@latest`)',
      '  2. Skip',
      '  3. Skip until next version',
      '',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'update');
    assert.equal(prompt.selectedIndex, 0);
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'update_now',
      'skip',
      'skip_until_next_version',
    ]);
    assert.doesNotMatch(prompt.summary, /Update available/);
    assert.match(prompt.summary, /Skip until next version/);
  });

  it('parses Codex update prompts that use the continue footer', () => {
    const screen = [
      'Update available! 0.135.0 -> 0.136.0',
      'Release notes: https://github.com/openai/codex/releases/latest',
      '› 1. Update now',
      '  2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONTINUE_FOOTER,
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'update');
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'update_now',
      'skip',
      'skip_until_next_version',
    ]);
  });

  it('parses Codex permission selection prompts', () => {
    const screen = [
      'Codex wants to edit files.',
      '→ 1. Yes, proceed (y)',
      "  2. Yes and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'permission');
    assert.equal(prompt.selectedIndex, 0);
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'yes_proceed',
      'yes_always',
      'no',
    ]);
    assert.match(prompt.summary, /Yes, proceed/);
  });

  it('parses the Codex model-migration selection that has no Esc footer', () => {
    const screen = [
      'GPT-5.4 is no longer available',
      'Codex now uses GPT-5.6 Terra in place of GPT-5.4.',
      "Choose how you'd like Codex to proceed.",
      '› 1. Try new model',
      '  2. Use existing model',
      'Use ↑/↓ to move, press enter to confirm',
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(hasCodexTuiTrustPrompt(screen), false);
    assert.equal(prompt.kind, 'model_migration');
    assert.deepEqual(prompt.options.map((option) => option.label), [
      'Try new model',
      'Use existing model',
    ]);
  });

  it('parses Claude Code permission selections from a highlighted first row without a footer', () => {
    const screen = [
      'Do you want to create STATUS.md?',
      '❯ 1. Yes',
      '  2. Yes, allow all edits in card-refresh-and-ccr-tmux-fix/ during this session',
      '     (shift+tab)',
      '   3. No',
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'generic');
    assert.equal(prompt.selectedIndex, 0);
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'option_1',
      'option_2',
      'option_3',
    ]);
    assert.deepEqual(prompt.options.map((option) => option.label), [
      'Yes',
      'Yes, allow all edits in card-refresh-and-ccr-tmux-fix/ during this session',
      'No',
    ]);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'option_2'), [
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Enter' },
    ]);
    assert.match(prompt.summary, /Do you want to create STATUS\.md/);
    assert.match(prompt.summary, /❯ 1\. Yes/);
    assert.match(prompt.summary, /3\. No/);
  });

  it('adds the three lines before the current selection block to the displayed summary only', () => {
    const screen = [
      'older update output that should not be included',
      'Confirm action',
      'Codex wants to edit files.',
      'Only approve this if you trust the change.',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'permission');
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'yes_proceed',
      'yes_always',
      'no',
    ]);
    assert.equal(prompt.summary, [
      'Confirm action',
      'Codex wants to edit files.',
      'Only approve this if you trust the change.',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
    ].join('\n'));
  });

  it('detects a stable lower prompt while upper update output keeps changing', () => {
    const lowerPrompt = [
      '',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      CODEX_TUI_CONFIRM_FOOTER,
    ];
    const firstScreen = [
      '  ✨ Update available! 0.0.0 -> 9.9.9',
      '',
      '  Updating Codex via npm',
      '  [====>               ] 25%',
      '',
      ...lowerPrompt,
    ].join('\n');
    const secondScreen = [
      '  ✨ Update available! 0.0.0 -> 9.9.9',
      '',
      '  Updating Codex via npm',
      '  [=========>          ] 50%',
      '',
      ...lowerPrompt,
    ].join('\n');

    const monitor = createCodexTuiSelectionPromptMonitor();
    assert.equal(observeStableCodexTuiSelectionPrompt(firstScreen, monitor, 2, 100), null);
    const prompt = observeStableCodexTuiSelectionPrompt(secondScreen, monitor, 2, 600);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'permission');
    assert.equal(prompt.selectedIndex, 0);
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'yes_proceed',
      'yes_always',
      'no',
    ]);
  });

  it('detects a stable lower goal prompt with a go-back footer while upper output keeps changing', () => {
    const lowerPrompt = [
      'Replace goal?',
      'New objective: 在worktree/tmux下，整理当前codex tmux运行时的全生命周期逻辑，',
      '',
      '› 1. Replace current goal  Set the new objective and start it now',
      '  2. Cancel                Keep the current goal',
      '',
      CODEX_TUI_GO_BACK_FOOTER,
    ];
    const firstScreen = [
      '• Edited src/domain/session.ts (+1 -1)',
      '    4  export type CodexReasoningEffort = ...',
      '    5 -export type ClaudeProviderChoice = \'pty\' | \'sdk\';',
      '    5 +export type ClaudeProviderChoice = \'pty\' | \'sdk\' | \'tmux\';',
      '',
      ...lowerPrompt,
    ].join('\n');
    const secondScreen = [
      '• Edited src/runtime/claude/tmux-provider.ts (+22 -0)',
      '    1 +import { tmuxCore } from ...',
      '    2 +export function streamClaudeTmuxProvider(...)',
      '    3 +  // output above keeps moving',
      '',
      ...lowerPrompt,
    ].join('\n');

    const monitor = createCodexTuiSelectionPromptMonitor();
    assert.equal(observeStableCodexTuiSelectionPrompt(firstScreen, monitor, 2, 100), null);
    const prompt = observeStableCodexTuiSelectionPrompt(secondScreen, monitor, 2, 600);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'goal');
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'replace_current_goal',
      'cancel',
    ]);
  });

  it('parses unrecognized numbered TUI selections from a highlighted first row', () => {
    const screen = [
      'Choose a profile',
      '› 1. Experimental profile',
      '  2. Default profile',
      '  3. Cancel',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'generic');
    assert.equal(prompt.selectedIndex, 0);
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'option_1',
      'option_2',
      'option_3',
    ]);
    assert.match(prompt.summary, /Experimental profile/);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'not_selection'), []);
  });

  for (const quitKey of ['⌃c', '^c', 'ctrl+c']) it(`recognizes a retired-model continue notice with ${quitKey} and requires its explicit choice`, () => {
    const screen = [
      '  GPT-5.4 is no longer available', '',
      '  Codex now uses GPT-6 Sol in place of GPT-5.4. Switch to GPT-6 Sol to',
      '  continue.', `  enter/esc continue · ${quitKey} quit`, '',
    ].join('\n');
    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'model_migration');
    assert.equal(hasCodexTuiInputPrompt(screen), false);
    assert.deepEqual(prompt.options.map((o) => o.label), ['继续']);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'option_1'), [{ type: 'key', key: 'Enter' }]);
    assert.equal(parseCodexTuiSelectionPrompt(screen + '\n› Ask Codex to do anything'), null, 'a dismissed notice in scrollback is not active');
    assert.equal(parseCodexTuiSelectionPrompt(screen.replace(`enter/esc continue · ${quitKey} quit`, 'quoted documentation')), null);
  });

  for (const background of ['      ', '    Wo']) it(`reads the goal overlay over background ${JSON.stringify(background)} and excludes the composer`, () => {
    const screen = [
      '• completed background response', '    Worked for <1s',
      `${background}  Replace goal?`, '  • cl  New objective: b', '    Wo',
      `${background}› 1. Replace current goal  Set the new objective and start it now`,
      '  • cl  2. Cancel                Keep the current goal', '',
      '    Wo  enter select · esc back', '• Working (0s • esc to interrupt)',
      '› Ask Codex to do anything', 'GPT-6.1-Sol medium · Pursuing goal',
    ].join('\n');
    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'goal');
    assert.deepEqual(prompt.options.map((o) => o.choice), ['replace_current_goal', 'cancel']);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'cancel'), [{ type: 'key', key: 'Down' }, { type: 'key', key: 'Enter' }]);
    assert.equal(hasCodexTuiInputPrompt(screen), false);
    assert.doesNotMatch(prompt.summary, /• cl|Worked|Ask Codex/);
    const moved = parseCodexTuiSelectionPrompt(screen.replace('› 1.', '  1.').replace('• cl  2.', '    › 2.'));
    assert.ok(moved);
    assert.equal(moved.selectedIndex, 1);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(moved, 'cancel'), [{ type: 'key', key: 'Enter' }]);
    assert.equal(parseCodexTuiSelectionPrompt(screen.replace('Replace goal?', 'Finished goal').replace('enter select · esc back', 'dialog dismissed')), null);
  });

  it('parses Codex goal replacement selections from the current prompt block only', () => {
    const screen = [
      'Codex TUI appears to be waiting at an update selection prompt.',
      'Provider: tmux',
      'Inspect current screen: /tmux-screen 80',
      'Prompt:',
      '  4. 当前 dry-run 证明',
      '› 1. Replace current goal  Set the new objective and start it now',
      '  2. Cancel                Keep the current goal',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    const prompt = parseCodexTuiSelectionPrompt(screen);
    assert.ok(prompt);
    assert.equal(prompt.kind, 'goal');
    assert.equal(prompt.selectedIndex, 0);
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'replace_current_goal',
      'cancel',
    ]);
    assert.deepEqual(prompt.options.map((option) => option.label), [
      'Replace current goal  Set the new objective and start it now',
      'Cancel                Keep the current goal',
    ]);
    assert.match(prompt.fingerprint, /^goal:0:replace_current_goal:selected:/);
    assert.match(prompt.summary, /› 1\. Replace current goal/);
    assert.match(prompt.summary, /当前 dry-run 证明/);
    assert.doesNotMatch(prompt.summary, /Codex TUI appears to be waiting/);

    const samePromptWithDifferentOldList = parseCodexTuiSelectionPrompt([
      'Prompt:',
      '  9. stale ordered item',
      '› 1. Replace current goal  Set the new objective and start it now',
      '  2. Cancel                Keep the current goal',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n'));
    assert.ok(samePromptWithDifferentOldList);
    assert.equal(samePromptWithDifferentOldList.fingerprint, prompt.fingerprint);
    assert.match(samePromptWithDifferentOldList.summary, /9\. stale ordered item/);
  });

  it('recognizes Replace current goal as a known Codex TUI selection', () => {
    const prompt = parseCodexTuiSelectionPrompt([
      '› 1. Replace current goal',
      '  2. Cancel',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n'));
    assert.ok(prompt);
    assert.equal(prompt.kind, 'goal');
    assert.deepEqual(prompt.options.map((option) => option.choice), [
      'replace_current_goal',
      'cancel',
    ]);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'cancel'), [
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Enter' },
    ]);
  });

  it('requires two prompt-cursor detections before reporting a stall', () => {
    const monitor = createCodexTuiSelectionPromptMonitor();
    const screen = [
      'Update available! 0.135.0 -> 0.136.0',
      '› 1. Update now (runs `npm install -g @openai/codex`)',
      '  2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    assert.equal(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 100), null);
    assert.equal(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 499), null);
    const stable = observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 600);
    assert.ok(stable);
    assert.equal(stable.options.length, 3);
  });

  it('waits two seconds after an action before treating a still-visible prompt as the next prompt', () => {
    const monitor = createCodexTuiSelectionPromptMonitor();
    const screen = [
      'Codex wants to edit files.',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n');

    assert.equal(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 100), null);
    assert.ok(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 600));

    monitor.pending = true;
    assert.equal(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 5_000), null);

    markCodexTuiSelectionPromptActionSent(monitor, 5_000);
    assert.equal(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 6_999), null);
    assert.ok(observeStableCodexTuiSelectionPrompt(screen, monitor, 2, 7_000));
  });

  it('builds direction-key actions from the highlighted Codex update prompt row', () => {
    const prompt = parseCodexTuiSelectionPrompt([
      'Update available! 0.135.0 -> 0.136.0',
      '› 1. Update now (runs `npm install -g @openai/codex`)',
      '  2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n'));
    assert.ok(prompt);

    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'update_now'), [
      { type: 'key', key: 'Enter' },
    ]);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'skip'), [
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Enter' },
    ]);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'skip_until_next_version'), [
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Enter' },
    ]);
  });

  it('builds direction-key actions from Codex permission prompt choices', () => {
    const prompt = parseCodexTuiSelectionPrompt([
      'Codex wants to edit files.',
      '› 1. Yes, proceed (y)',
      "  2. Yes, and don't ask again for these files (a)",
      '  3. No, and tell Codex what to do differently (esc)',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n'));
    assert.ok(prompt);

    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'yes_proceed'), [
      { type: 'key', key: 'Enter' },
    ]);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'yes_always'), [
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Enter' },
    ]);
    assert.deepEqual(buildCodexTuiSelectionChoiceActions(prompt, 'no'), [
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Down' },
      { type: 'key', key: 'Enter' },
    ]);
  });

  it('returns the selected Codex update prompt choice from permission resolution', async () => {
    const permissions = new PendingPermissions();
    const requests: string[] = [];
    const prompt = parseCodexTuiSelectionPrompt([
      'Update available! 0.135.0 -> 0.136.0',
      '› 1. Update now (runs `npm install -g @openai/codex`)',
      '  2. Skip',
      '  3. Skip until next version',
      CODEX_TUI_CONFIRM_FOOTER,
    ].join('\n'));
    assert.ok(prompt);
    setTimeout(() => {
      assert.equal(requests.length, 1);
      permissions.resolve(requests[0], { behavior: 'allow', message: 'skip_until_next_version' });
    }, 0);

    const choice = await requestCodexTuiUpdateConfirmation({
      controller: {
        enqueue(data: string) {
          const outer = JSON.parse(data.match(/data: (.*)\n/)?.[1] || '{}') as { type?: string; data?: string };
          assert.equal(outer.type, 'permission_request');
          const body = JSON.parse(outer.data || '{}') as {
            permissionRequestId?: string;
            toolName?: string;
            toolInput?: { prompt?: string };
          };
          assert.equal(body.toolName, 'Codex TUI Selection Prompt');
          assert.match(body.permissionRequestId || '', /^codex-selection:update:tmux:bridge-session-tmux:/);
          assert.match(body.toolInput?.prompt || '', /Skip until next version/);
          requests.push(body.permissionRequestId || '');
        },
      } as ReadableStreamDefaultController<string>,
      pendingPerms: permissions,
      provider: 'tmux',
      bridgeSessionId: 'bridge-session-tmux',
      screenCommand: '/tmux-screen 80',
      prompt,
    });

    assert.equal(choice, 'skip_until_next_version');
  });

  it('requests user confirmation before trusting a Codex TUI directory', async () => {
    const permissions = new PendingPermissions();
    const requests: string[] = [];
    setTimeout(() => {
      assert.equal(requests.length, 1);
      permissions.resolve(requests[0], { behavior: 'allow' });
    }, 0);

    await requestCodexTuiTrustConfirmation({
      controller: {
        enqueue(data: string) {
          const outer = JSON.parse(data.match(/data: (.*)\n/)?.[1] || '{}') as { type?: string; data?: string };
          assert.equal(outer.type, 'permission_request');
          const body = JSON.parse(outer.data || '{}') as { permissionRequestId?: string; toolName?: string };
          assert.equal(body.toolName, 'Codex Trust Directory');
          assert.match(body.permissionRequestId || '', /^codex-trust:tmux:bridge-session-tmux:/);
          requests.push(body.permissionRequestId || '');
        },
      } as ReadableStreamDefaultController<string>,
      pendingPerms: permissions,
      provider: 'tmux',
      bridgeSessionId: 'bridge-session-tmux',
      workingDirectory: '/tmp/tmux-trust',
      screenCommand: '/tmux-screen 80',
    });
  });

  it('builds TUI args for resume without the exec-only skip-git flag', () => {
    const oldSkipGit = process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK;
    const oldBaseUrl = process.env.CODELARK_CODEX_BASE_URL;
    const oldOpenAiApiKey = process.env.OPENAI_API_KEY;
    try {
      process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK = 'true';
      process.env.CODELARK_CODEX_BASE_URL = 'https://codex.example.test/v1';
      process.env.OPENAI_API_KEY = 'test-key';

      const args = buildCodexTuiArgs({
        prompt: 'hello',
        sessionId: 'bridge-session',
        codexThreadId: '019e46bc-f466-71d3-a186-a2ce89051958',
        model: 'gpt-5-codex',
        forceModel: true,
        sandboxMode: 'workspace-write',
        networkAccessEnabled: true,
        modelReasoningEffort: 'high',
        workingDirectory: '/tmp/work',
        permissionMode: 'acceptEdits',
        skipGitRepoCheck: true,
      }, ['/tmp/a.png']);

      assert.deepEqual(args.slice(0, 6), [
        '--model',
        'gpt-5-codex',
        '--sandbox',
        'workspace-write',
        '--cd',
        '/tmp/work',
      ]);
      assert.equal(args.includes('--skip-git-repo-check'), false);
      assert.ok(args.includes('skip_git_repo_check=true'));
      assert.ok(args.includes('sandbox_workspace_write.network_access=true'));
      assert.ok(args.includes('model_reasoning_effort="high"'));
      assert.ok(args.includes('openai_base_url="https://codex.example.test/v1"'));
      assert.ok(args.includes('preferred_auth_method="apikey"'));

      const latestArgs = buildCodexTuiArgs({
        prompt: 'hello',
        sessionId: 'bridge-session',
        sandboxMode: 'workspace-write',
        permissionMode: 'acceptEdits',
        skipGitRepoCheck: true,
      }, [], { codexVersion: '0.177.4' });
      assert.ok(latestArgs.includes('forced_login_method="api"'));
      assert.equal(latestArgs.includes('preferred_auth_method="apikey"'), false);
      assert.equal(latestArgs.includes('skip_git_repo_check=true'), false);
      assert.deepEqual(args.slice(-4), [
        '--image',
        '/tmp/a.png',
        'resume',
        '019e46bc-f466-71d3-a186-a2ce89051958',
      ]);
    } finally {
      if (oldSkipGit === undefined) delete process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK;
      else process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK = oldSkipGit;
      if (oldBaseUrl === undefined) delete process.env.CODELARK_CODEX_BASE_URL;
      else process.env.CODELARK_CODEX_BASE_URL = oldBaseUrl;
      if (oldOpenAiApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAiApiKey;
    }
  });

  it('uses only resolved skipGitRepoCheck params instead of reading env directly', () => {
    const oldSkipGit = process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK;
    try {
      process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK = 'true';

      const args = buildCodexTuiArgs({
        prompt: 'hello',
        sessionId: 'bridge-session',
        sandboxMode: 'workspace-write',
        permissionMode: 'acceptEdits',
      }, []);

      assert.equal(args.includes('skip_git_repo_check=true'), false);
    } finally {
      if (oldSkipGit === undefined) delete process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK;
      else process.env.CODELARK_CODEX_SKIP_GIT_REPO_CHECK = oldSkipGit;
    }
  });

  it('builds TUI args for yolo mode with the dangerous bypass flag', () => {
    const args = buildCodexTuiArgs({
      prompt: 'hello',
      sessionId: 'bridge-session',
      sandboxMode: 'workspace-write',
      workingDirectory: '/tmp/work',
      permissionMode: 'never',
      codexMode: 'yolo',
    }, []);

    assert.ok(args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.equal(args.includes('--ask-for-approval'), false);
    assert.equal(args.includes('--sandbox'), false);
  });

  it('detects default shell using Codex-compatible platform fallback rules', () => {
    const fileExists = (filePath: string) => [
      '/usr/bin/fish',
      '/bin/bash',
      '/bin/zsh',
      '/bin/sh',
      '/opt/homebrew/bin/zsh',
      'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    ].includes(filePath);

    assert.equal(detectCodexShellType('/usr/bin/bash'), 'bash');
    assert.equal(detectCodexShellType('pwsh.exe'), 'powershell');
    assert.equal(
      detectCodexShellType('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      'powershell',
    );
    assert.equal(detectCodexShellType('/usr/bin/fish'), null);

    assert.deepEqual(resolveDefaultUserShell({
      platform: 'linux',
      userShellPath: '/usr/bin/fish',
      pathEnv: '',
      fileExists,
    }), { type: 'bash', path: '/bin/bash' });

    assert.deepEqual(resolveDefaultUserShell({
      platform: 'darwin',
      userShellPath: null,
      pathEnv: '/opt/homebrew/bin',
      fileExists,
    }), { type: 'zsh', path: '/opt/homebrew/bin/zsh' });

    assert.deepEqual(resolveDefaultUserShell({
      platform: 'win32',
      userShellPath: null,
      pathEnv: 'C:\\Program Files\\PowerShell\\7',
      fileExists,
    }), { type: 'powershell', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' });
  });

  it('renders shell-specific current-process environment snapshots', () => {
    const env = {
      CODELARK_KEEP: "value with spaces and 'quotes'",
      OLDPWD: '/old',
      PWD: '/pwd',
      'BAD-NAME': 'ignored',
    };

    const bash = buildShellSnapshotContent('bash', env);
    assert.match(bash, /^# Snapshot file/m);
    assert.match(bash, /declare -x CODELARK_KEEP='value with spaces and '\\''quotes'\\'''/);
    assert.doesNotMatch(bash, /OLDPWD|BAD-NAME/);

    const zsh = buildShellSnapshotContent('zsh', env);
    assert.match(zsh, /typeset -gx CODELARK_KEEP=/);

    const sh = buildShellSnapshotContent('sh', env);
    assert.match(sh, /export CODELARK_KEEP=/);

    const powershell = buildShellSnapshotContent('powershell', env);
    assert.match(powershell, /Set-Item -LiteralPath 'Env:CODELARK_KEEP' -Value 'value with spaces and ''quotes'''/);
  });

  it('builds shell launch commands that source the snapshot before execing codex', () => {
    const bashCommand = buildShellSnapshotLaunchCommand('codex', ['--cd', '/tmp/work dir'], {
      shell: { type: 'bash', path: '/bin/bash' },
      path: '/tmp/clk env.sh',
      content: '',
    });
    assert.match(bashCommand, /^\/bin\/bash -c /);
    assert.match(bashCommand, /\/tmp\/clk env\.sh/);
    assert.match(bashCommand, /exec codex --cd/);
    assert.match(bashCommand, /\/tmp\/work dir/);

    const powershellCommand = buildShellSnapshotLaunchCommand('codex', ['--model', 'gpt-5-codex'], {
      shell: { type: 'powershell', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
      path: 'C:\\Temp\\clk env.ps1',
      content: '',
    }, { platform: 'win32' });
    assert.match(powershellCommand, /^"C:\\Program Files\\PowerShell\\7\\pwsh\.exe" /);
    assert.doesNotMatch(powershellCommand, /^'/);
    assert.match(powershellCommand, /-NoProfile -Command/);
    assert.match(powershellCommand, /C:\\Temp\\clk env\.ps1/);
    assert.match(powershellCommand, /gpt-5-codex/);

    const powershellWithLog = buildShellSnapshotLaunchCommand('codex', [], {
      shell: { type: 'powershell', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
      path: 'C:\\Temp\\clk env.ps1',
      content: '',
    }, { platform: 'win32', stderrLogPath: 'C:\\Temp\\codex launch.log' });
    assert.match(powershellWithLog, /2> 'C:\\Temp\\codex launch\.log'/);
    assert.match(powershellWithLog, /Add-Content -LiteralPath/);
    assert.doesNotMatch(powershellWithLog, /status=\$\?/);
  });

  it('starts a real tmux session with the shell snapshot command form', async (t: TestContext) => {
    if (!(await tmuxAvailable())) {
      t.skip('tmux is not available');
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-tmux-command-'));
    const sessionName = `clk-test-command-${process.pid}-${Date.now()}`;
    const outputPath = path.join(tempDir, 'result.json');
    const scriptPath = path.join(tempDir, 'write-result.cjs');
    const envValue = "value with spaces and 'quotes'";
    fs.writeFileSync(scriptPath, [
      "const fs = require('node:fs');",
      'const [, , outputPath, argValue] = process.argv;',
      'fs.writeFileSync(outputPath, JSON.stringify({',
      '  envValue: process.env.CODELARK_TMUX_COMMAND_TEST,',
      '  argValue,',
      '}));',
      '',
    ].join('\n'), 'utf-8');

    const commandArgs = [
      scriptPath,
      outputPath,
      'arg with spaces',
    ];
    const shellCommand = buildCodexTuiTmuxCommand(process.execPath, commandArgs, {
      CODELARK_TMUX_COMMAND_TEST: envValue,
      PATH: process.env.PATH || '',
    });

    try {
      await execFileAsync('tmux', [
        'new-session',
        '-d',
        '-s',
        sessionName,
        '--',
        ...(Array.isArray(shellCommand) ? shellCommand : [shellCommand]),
      ]);

      assert.equal(await waitForFile(outputPath), true, 'tmux shell command should write output');
      const parsed = JSON.parse(fs.readFileSync(outputPath, 'utf-8')) as {
        envValue: string;
        argValue: string;
      };
      assert.equal(parsed.envValue, envValue);
      assert.equal(parsed.argValue, 'arg with spaces');
    } finally {
      await execFileAsync('tmux', ['kill-session', '-t', sessionName]).catch(() => undefined);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('injects prompt into a real tmux pane with explicit editor newlines and one Enter submit', async (t: TestContext) => {
    if (!(await tmuxAvailable())) {
      t.skip('tmux is not available');
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-tmux-inject-'));
    const sessionName = `clk-test-${process.pid}-${Date.now()}`;
    const readyPath = path.join(tempDir, 'ready');
    const outputPath = path.join(tempDir, 'output.hex');
    const scriptPath = path.join(tempDir, 'capture-stdin.cjs');
    const expectedBytes = process.platform === 'win32'
      ? Buffer.from('hello\n\nworld\n\r')
      : Buffer.from('hello\x1b\r\x1b\rworld\x1b\r\r');
    const expectedNewlineCount = 4;

    fs.writeFileSync(scriptPath, [
      "const fs = require('node:fs');",
      `const readyPath = ${JSON.stringify(readyPath)};`,
      `const outputPath = ${JSON.stringify(outputPath)};`,
      `const expectedNewlineCount = ${expectedNewlineCount};`,
      'const chunks = [];',
      'process.stdin.setRawMode(true);',
      'process.stdin.resume();',
      "fs.writeFileSync(readyPath, '1');",
      "process.stdin.on('data', (chunk) => {",
      "  if (process.platform === 'win32') process.stdout.write(Buffer.from(chunk).toString('utf8').replace(/[\\r\\n]/g, ''));",
      '  chunks.push(...chunk);',
      '  const newlineCount = chunks.filter((byte) => byte === 10 || byte === 13).length;',
      "  const submitted = process.platform === 'win32'",
      "    ? Buffer.from(chunks).toString('utf8').endsWith('world\\n\\r')",
      '    : newlineCount >= expectedNewlineCount;',
      '  if (submitted) {',
      "    fs.writeFileSync(outputPath, Buffer.from(chunks).toString('hex'));",
      '    process.exit(0);',
      '  }',
      '});',
      'setTimeout(() => {',
      "  fs.writeFileSync(outputPath, Buffer.from(chunks).toString('hex'));",
      '  process.exit(2);',
      '}, 5000);',
      '',
    ].join('\n'), 'utf-8');

    try {
      await execFileAsync('tmux', [
        'new-session',
        '-d',
        '-s',
        sessionName,
        '--',
        ...tmuxLaunchCommandArgs([process.execPath, scriptPath]),
      ]);

      assert.equal(await waitForFile(readyPath), true, 'capture process should become ready');
      await injectPromptIntoTmuxPane(`${sessionName}:0.0`, 'hello\n\nworld\n');
      assert.equal(await waitForFile(outputPath), true, 'capture process should write received bytes');

      const receivedBytes = Buffer.from(fs.readFileSync(outputPath, 'utf-8').trim(), 'hex');
      assert.deepEqual(receivedBytes, expectedBytes);
    } finally {
      await execFileAsync('tmux', ['kill-session', '-t', sessionName]).catch(() => undefined);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('injects a long prompt into a real tmux pane without losing or reordering bytes', async (t: TestContext) => {
    if (!(await tmuxAvailable())) {
      t.skip('tmux is not available');
      return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-tmux-long-inject-'));
    const sessionName = `clk-test-long-${process.pid}-${Date.now()}`;
    const readyPath = path.join(tempDir, 'ready');
    const outputPath = path.join(tempDir, 'output.txt');
    const scriptPath = path.join(tempDir, 'capture-raw-input.mjs');
    const longPrompt = `clk-long-start ${Array.from({ length: 720 }, (_, index) => `token${String(index).padStart(4, '0')}`).join(' ')} clk-long-end`;

    fs.writeFileSync(scriptPath, [
      "import fs from 'node:fs';",
      '',
      'const [, , readyPath, outputPath] = process.argv;',
      'let received = "";',
      'let done = false;',
      '',
      'function finish() {',
      '  if (done) return;',
      '  done = true;',
      '  fs.writeFileSync(outputPath, received, "utf-8");',
      '  process.exit(0);',
      '}',
      '',
      'process.stdin.setEncoding("utf-8");',
      'process.stdin.setRawMode?.(true);',
      'process.stdin.resume();',
      'fs.writeFileSync(readyPath, "1", "utf-8");',
      '',
      'const timeout = setTimeout(() => process.exit(2), 10000);',
      'timeout.unref?.();',
      '',
      'process.stdin.on("data", (chunk) => {',
      '  const text = String(chunk);',
      '  if (process.platform === "win32") process.stdout.write(text);',
      '  const newlineIndex = text.search(/[\\r\\n]/);',
      '  if (newlineIndex >= 0) {',
      '    received += text.slice(0, newlineIndex);',
      '    clearTimeout(timeout);',
      '    finish();',
      '    return;',
      '  }',
      '  received += text;',
      '});',
      '',
    ].join('\n'), 'utf-8');
    fs.chmodSync(scriptPath, 0o755);

    try {
      await execFileAsync('tmux', [
        'new-session',
        '-d',
        '-s',
        sessionName,
        '--',
        ...tmuxLaunchCommandArgs([process.execPath, scriptPath, readyPath, outputPath]),
      ]);

      assert.equal(await waitForFile(readyPath), true, 'capture process should become ready');
      await injectPromptIntoTmuxPane(`${sessionName}:0.0`, longPrompt);
      assert.equal(await waitForFile(outputPath, 12_000), true, 'capture process should write received bytes');

      const received = fs.readFileSync(outputPath, 'utf-8').replace(/\x1B(?:\[4~|\[F)/g, '');
      assert.equal(received, longPrompt);
    } finally {
      await execFileAsync('tmux', ['kill-session', '-t', sessionName]).catch(() => undefined);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

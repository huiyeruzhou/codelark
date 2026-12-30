export type AutomatedInputSource = 'every' | 'then' | 'loop';

// Keep provenance in the runtime transcript so replay and bridge restarts agree.
export function formatAutomatedInput(source: AutomatedInputSource, prompt: string): string {
  return `<codelark_automated_input source="${source}">\n${prompt}\n</codelark_automated_input>`;
}

export function scheduledAutomatedInputDisplay(text: string): string | null {
  const normalized = text.trim();
  const scheduled = /^<codelark_automated_input source="(every|then|loop)">\n([\s\S]*)\n<\/codelark_automated_input>$/.exec(normalized);
  return scheduled ? `/${scheduled[1]}\n\n${scheduled[2]}` : null;
}

export function automatedInputDisplay(text: string): string | null {
  const scheduled = scheduledAutomatedInputDisplay(text);
  if (scheduled !== null) return scheduled;
  const normalized = text.trim();
  // Agent relay (including condition-monitor notifications) already carries this context.
  if (/^<codelark_source>\n[\s\S]*?\n<\/codelark_source>(?:\n|$)/.test(normalized)
    || /(?:^|\n)<codelark_source>\n[\s\S]*\n<\/codelark_source>$/.test(normalized)) return normalized;
  return null;
}

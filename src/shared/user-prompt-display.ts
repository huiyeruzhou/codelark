/** Render source envelopes and quotes without changing the model's input. */
export function formatUserPromptForDisplay(text: string, contextText?: string): string {
  const context = contextText?.trim() || '';
  const visibleContext = context.startsWith('<quoted_message platform="feishu"') || context.startsWith('<codelark_source>');
  const input = visibleContext ? `${context}\n\n${text}` : text;
  if (!input.includes('<quoted_message platform="feishu"')) return input;
  const render = (body: string): string => {
    const readable = body.replace(/<interactive_card>\s*([\s\S]*?)\s*<\/interactive_card>/g, (_card, json: string) => {
      try {
        const texts: string[] = [];
        const visit = (value: unknown): void => {
          if (!value || typeof value !== 'object') return;
          if (Array.isArray(value)) { value.forEach(visit); return; }
          const record = value as Record<string, unknown>;
          if (['markdown', 'plain_text', 'lark_md'].includes(String(record.tag)) && typeof record.content === 'string') {
            texts.push(record.content);
          } else {
            // Raw CardKit JSON may place body before header; show the title first.
            if (record.header) visit(record.header);
            Object.entries(record).filter(([key]) => key !== 'header').forEach(([, child]) => visit(child));
          }
        };
        visit(JSON.parse(json));
        return texts.join('\n\n') || '[引用卡片无可读文本]';
      } catch { return '[引用卡片内容无法显示]'; }
    }).replace(/<\/?(?:quoted_message|merged_messages)\b[^>]*>/g, '')
      .replace(/<attachment_ref\b[^>]*\/>/g, '[引用附件]');
    // Feishu rewrites Markdown blockquotes and can join their first line to the
    // speaker label. Explicit labels keep the original and reply distinguishable.
    return `**引用消息**：\n${readable.trim()}\n\n**本次回复**：`;
  };
  // Merged forwards nest quote envelopes. Replace the entire outer quote once,
  // so its children don't become separate user replies; preserve batched inputs.
  let output = '', cursor = 0, depth = 0, start = 0, bodyStart = 0;
  for (const token of input.matchAll(/<(\/?)quoted_message\b[^>]*>/g)) {
    if (!token[1]) {
      if (!depth) {
        if (!token[0].startsWith('<quoted_message platform="feishu"')) continue;
        start = token.index; bodyStart = start + token[0].length;
      }
      depth++;
    } else if (depth && --depth === 0) {
      output += input.slice(cursor, start) + render(input.slice(bodyStart, token.index));
      cursor = token.index + token[0].length;
    }
  }
  return output + input.slice(cursor);
}

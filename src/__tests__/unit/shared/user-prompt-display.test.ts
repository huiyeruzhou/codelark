import assert from 'node:assert/strict';
import { it } from 'node:test';
import { formatUserPromptForDisplay } from '../../../shared/user-prompt-display.js';
import { formatAgentSourceXml } from '../../../bridge/control/session-catalog.js';

const quote = (body: string) => `<quoted_message platform="feishu" message_id="om_parent" message_type="text">\n${body}\n</quoted_message>`;

it('shows the quoted original above a short reply without changing unrelated context', () => {
  assert.equal(formatUserPromptForDisplay('1', quote('方舟迁移已通过\n第二行')), '**引用消息**：\n方舟迁移已通过\n第二行\n\n**本次回复**：\n\n1');
  assert.equal(formatUserPromptForDisplay(`${quote('原文')}\n\n1`), formatUserPromptForDisplay('1', quote('原文')));
  assert.equal(formatUserPromptForDisplay('hello', '<private_context>private metadata</private_context>'), 'hello');
  assert.equal(formatUserPromptForDisplay('解释 </quoted_message>'), '解释 </quoted_message>');
});

it('shows the exact Agent source envelope and preserves it through recovery', () => {
  const source = formatAgentSourceXml({
    chatName: '来源群 ```xml\n<示例>', botName: 'kasumi', bridgeSessionId: 'source-session',
    codelarkHome: '/private/home', internalChatId: 'internal', platformChatId: 'oc_source',
  }, 'target-session');
  const rendered = formatUserPromptForDisplay('正文\nSECOND_LINE', source);
  assert.equal(rendered, `${source}\n\n正文\nSECOND_LINE`, 'show the same source and body that the model receives');
  assert.doesNotMatch(rendered, /private\/home|oc_source|internal/);
  assert.equal(formatUserPromptForDisplay(rendered), rendered, 'reattachment must not wrap the XML twice');
  assert.equal(formatUserPromptForDisplay(`${source}\n\n正文\nSECOND_LINE`), rendered, 'mirror input uses the same display');
});

it('keeps batched Agent sources with their messages and leaves code examples intact', () => {
  const source = '<codelark_source>\n来源群聊："来源群"\n</codelark_source>';
  const batch = `${source}\n\n消息甲\n\n${source}\n\n${quote('引用原文')}\n\n消息乙`;
  const rendered = formatUserPromptForDisplay(batch);
  assert.equal(rendered.split('<codelark_source>').length, 3);
  assert(rendered.indexOf('消息甲') < rendered.lastIndexOf('<codelark_source>'));
  assert.match(rendered, /引用消息[\s\S]*引用原文[\s\S]*消息乙/);
  const example = `XML 示例：\n\n\`\`\`xml\n${source}\n\`\`\``;
  assert.equal(formatUserPromptForDisplay(example), example);
});

it('renders quoted cards as readable titles and content, never action data or raw JSON', () => {
  const card = { header: { title: { tag: 'plain_text', content: '报告标题' } }, body: { elements: [
    { tag: 'markdown', content: '**原始内容**\n第二段' }, { tag: 'button', text: { tag: 'plain_text', content: '查看' }, value: { secret: 'internal_callback' } },
  ] } };
  const rendered = formatUserPromptForDisplay('继续', quote(`<interactive_card>\n${JSON.stringify(card)}\n</interactive_card>`));
  for (const text of ['报告标题', '原始内容', '第二段', '查看', '继续']) assert(rendered.includes(text));
  assert.doesNotMatch(rendered, /interactive_card|quoted_message|internal_callback|"tag"/);
});

it('keeps all merged quote text and handles missing or long originals', () => {
  const rendered = formatUserPromptForDisplay('1', quote(`<merged_messages>\n${quote('第一条')}\n${quote('第二条')}\n</merged_messages>`));
  assert(rendered.includes('第一条') && rendered.includes('第二条'));
  assert.doesNotMatch(rendered, /quoted_message|merged_messages/);
  assert.equal(rendered.split('**本次回复**').length, 2, 'merged children belong to one quote');
  const batched = formatUserPromptForDisplay(`${quote('原文甲')}\n\n回复甲\n\n${quote('原文乙')}\n\n回复乙`);
  assert.equal(batched.split('**本次回复**').length, 3);
  assert(batched.indexOf('回复甲') < batched.indexOf('原文乙'));
  assert.match(formatUserPromptForDisplay('1', quote('[无法读取被引用消息内容]')), /无法读取/);
  assert(formatUserPromptForDisplay('1', quote('长文本'.repeat(6000) + 'QUOTE_END')).includes('QUOTE_END'));
});

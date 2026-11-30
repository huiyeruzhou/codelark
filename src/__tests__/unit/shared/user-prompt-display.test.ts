import assert from 'node:assert/strict';
import { it } from 'node:test';
import { formatUserPromptForDisplay } from '../../../shared/user-prompt-display.js';

const quote = (body: string) => `<quoted_message platform="feishu" message_id="om_parent" message_type="text">\n${body}\n</quoted_message>`;

it('shows the quoted original above a short reply without changing unrelated context', () => {
  assert.equal(formatUserPromptForDisplay('1', quote('方舟迁移已通过\n第二行')), '**引用消息**：\n方舟迁移已通过\n第二行\n\n**本次回复**：\n\n1');
  assert.equal(formatUserPromptForDisplay(`${quote('原文')}\n\n1`), formatUserPromptForDisplay('1', quote('原文')));
  assert.equal(formatUserPromptForDisplay('hello', '<codelark_source>private metadata</codelark_source>'), 'hello');
  assert.equal(formatUserPromptForDisplay('解释 </quoted_message>'), '解释 </quoted_message>');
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

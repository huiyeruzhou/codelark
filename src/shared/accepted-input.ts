import { automatedInputDisplay } from './automated-input.js';

interface AcceptedInputMessageLike {
  messageId: string;
  text: string;
  contextText?: string;
  raw?: unknown;
}

// Transport identity survives delayed native consumption and transcript replay.
const RECEIPT = /\n<codelark_input message_id="(om_[A-Za-z0-9_.:-]+)" \/>(?=\n|$)/g;

export function humanInputMessageId(message: AcceptedInputMessageLike): string | undefined {
  if (!/^om_[A-Za-z0-9_.:-]+$/.test(message.messageId)
    || (message.raw as { manualIngress?: boolean } | undefined)?.manualIngress
    || automatedInputDisplay(message.text) !== null
    || (message.contextText && automatedInputDisplay(message.contextText) !== null)) return undefined;
  return message.messageId;
}

export function withInputReceipt(prompt: string, message: AcceptedInputMessageLike): string {
  const id = humanInputMessageId(message);
  // Native slash commands must retain their command grammar.
  if (!id || !prompt.trim() || prompt.trimStart().startsWith('/')) return prompt;
  return `${prompt}\n<codelark_input message_id="${id}" />`;
}

export function readInputReceipt(text: string): { text: string; messageId?: string } {
  const match = [...text.matchAll(RECEIPT)].at(-1);
  return match ? { text: text.slice(0, match.index) + text.slice(match.index! + match[0].length), messageId: match[1] } : { text };
}

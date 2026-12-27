import { proto } from 'baileys';

const buttonTypes = new Set([
  'interactiveMessage',
  'interactiveResponseMessage',
  'buttonsMessage',
  'buttonsResponseMessage',
  'templateButtonReplyMessage',
]);

export function isButtonType(type: string): boolean {
  return buttonTypes.has(type);
}

function label(raw?: string | null): string {
  if (!raw || raw.length > 16384) return '';
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return '';
    if ('display_text' in value && typeof value.display_text === 'string') return value.display_text;
    if ('title' in value && typeof value.title === 'string') return value.title;
  } catch {
    // The visible body remains useful even if a provider sent malformed button metadata.
  }
  return '';
}

export function receivedButtons(
  message: proto.IMessage,
  literal: (s?: string | null) => string,
): proto.IMessage | undefined {
  const interactive = message.interactiveMessage;
  const classic = message.buttonsMessage;
  const response = message.interactiveResponseMessage;
  const reply = message.buttonsResponseMessage ?? message.templateButtonReplyMessage;
  if (!interactive && !classic && !response && !reply) return;

  const buttons = interactive?.nativeFlowMessage?.buttons ?? [];
  if (buttons.some((button) => button.name === 'payment_info')) return;
  const contextInfo = interactive?.contextInfo ?? classic?.contextInfo ?? response?.contextInfo ?? reply?.contextInfo;
  const labels = [
    ...buttons.map((button) => label(button.buttonParamsJson)),
    ...(classic?.buttons ?? []).map((button) => button.buttonText?.displayText),
  ];
  const text = [
    interactive?.header?.title,
    interactive?.body?.text,
    classic?.text,
    classic?.contentText,
    ...labels,
    interactive?.footer?.text,
    classic?.footerText,
    reply?.selectedDisplayText,
    label(response?.nativeFlowResponseMessage?.paramsJson) || response?.body?.text,
  ]
    .map(literal)
    .filter(Boolean)
    .join('\n');
  const header = interactive?.header ?? classic;
  const image = header?.imageMessage;
  const video = header?.videoMessage;
  const document = header?.documentMessage;
  const caption = (existing?: string | null) => [literal(existing), text].filter(Boolean).join('\n');
  if (image)
    return {
      imageMessage: { ...image, caption: caption(image.caption), contextInfo: image.contextInfo ?? contextInfo },
    };
  if (video)
    return {
      videoMessage: { ...video, caption: caption(video.caption), contextInfo: video.contextInfo ?? contextInfo },
    };
  if (document)
    return {
      documentMessage: {
        ...document,
        caption: caption(document.caption),
        contextInfo: document.contextInfo ?? contextInfo,
      },
    };
  if (text) return { extendedTextMessage: { text, contextInfo } };
}

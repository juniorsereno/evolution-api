import i18next from '@utils/i18n';
import { proto } from 'baileys';

import { isButtonType, receivedButtons } from './received-buttons';

// Keep labels literal: received button text must not manufacture Markdown links or HTML.
function literal(value: string | null | undefined): string {
  return (typeof value === 'string' ? value : '').replace(/[\\`[\]<>]/g, '\\$&');
}

export function receivedContent(message: proto.IMessage): proto.IMessage {
  const convertedButtons = receivedButtons(message, literal);
  if (convertedButtons) return convertedButtons;
  const template = message?.templateMessage;
  const hydrated = template?.hydratedTemplate ?? template?.hydratedFourRowTemplate;
  if (hydrated) {
    const buttons = (hydrated.hydratedButtons ?? [])
      .map((button) => {
        if (button.quickReplyButton) return literal(button.quickReplyButton.displayText);
        if (button.urlButton) {
          const url = button.urlButton.url;
          return [literal(button.urlButton.displayText), /^https?:\/\//i.test(url ?? '') ? literal(url) : ''].filter(Boolean).join(' — ');
        }
        if (button.callButton) {
          return [literal(button.callButton.displayText), literal(button.callButton.phoneNumber)]
            .filter(Boolean)
            .join(' — ');
        }
        return '';
      })
      .filter(Boolean);
    const mediaCaption =
      hydrated.imageMessage?.caption ?? hydrated.videoMessage?.caption ?? hydrated.documentMessage?.caption;
    const sections = [
      hydrated.hydratedTitleText,
      hydrated.hydratedContentText,
      mediaCaption !== hydrated.hydratedContentText ? mediaCaption : undefined,
      hydrated.hydratedFooterText,
    ]
      .map(literal)
      .filter(Boolean);
    if (buttons.length)
      sections.push(
        i18next.t('cw.received.buttons') + '\n' + buttons.map((text, index) => `${index + 1}. ${text}`).join('\n'),
      );
    const text = sections.join('\n\n');
    if (hydrated.imageMessage)
      return {
        imageMessage: {
          ...hydrated.imageMessage,
          caption: text,
          contextInfo: hydrated.imageMessage.contextInfo ?? template.contextInfo,
        },
      };
    if (hydrated.videoMessage)
      return {
        videoMessage: {
          ...hydrated.videoMessage,
          caption: text,
          contextInfo: hydrated.videoMessage.contextInfo ?? template.contextInfo,
        },
      };
    if (hydrated.documentMessage)
      return {
        documentMessage: {
          ...hydrated.documentMessage,
          caption: text,
          contextInfo: hydrated.documentMessage.contextInfo ?? template.contextInfo,
        },
      };
    if (text) return { extendedTextMessage: { text, contextInfo: template.contextInfo } };
  }

  // The Evolution receive pipeline resolves votes to labels. Never display encrypted bytes or option hashes.
  const vote = message?.pollUpdateMessage?.vote;
  if (vote && 'selectedOptions' in vote) {
    const labels = vote.selectedOptions;
    if (Array.isArray(labels) && labels.length && labels.every((label) => typeof label === 'string' && label.trim())) {
      return { extendedTextMessage: { text: [i18next.t('cw.received.vote'), ...labels.map(literal)].join('\n') } };
    }
  }

  const poll = message?.pollCreationMessageV3 ?? message?.pollCreationMessageV2 ?? message?.pollCreationMessage;
  if (literal(poll?.name).trim() && Array.isArray(poll.options) && poll.options.length) {
    const options = poll.options.map((option) => literal(option?.optionName));
    if (options.every((text) => text.trim())) {
      return {
        extendedTextMessage: {
          text: [
            i18next.t('cw.received.poll'),
            literal(poll.name),
            ...options.map((text, index) => `${index + 1}. ${text}`),
          ].join('\n'),
          contextInfo: poll.contextInfo,
        },
      };
    }
  }
  return message;
}

// The cutoff stays fixed across restarts. Older records remain available for a separate historical import.
export function allowRichMessage(timestamp: unknown, type = ''): boolean {
  const start = Number(isButtonType(type) ? process.env.CHATWOOT_BUTTON_MESSAGES_SINCE : process.env.CHATWOOT_RICH_MESSAGES_SINCE);
  const sent = Number(timestamp);
  return Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(sent) && sent >= start;
}

import { jidDecode, WAMessageKey } from 'baileys';
import { parsePhoneNumberFromString } from 'libphonenumber-js';

import { phoneJid } from './history-contact';

export function groupSender(key: WAMessageKey, name?: string) {
  const jid = phoneJid(key.participant) ?? phoneJid(key.participantAlt);
  const number = jid && jidDecode(jid)?.user;
  const phone = number && parsePhoneNumberFromString('+' + number);
  const formatted = phone && phone.isValid() ? phone.formatInternational() : '';
  const displayName = typeof name === 'string' ? name.replace(/[\r\n*<>]/g, ' ').trim() : '';
  return {
    jid: formatted ? jid : null,
    number: formatted ? number : null,
    label: [formatted, displayName].filter(Boolean).join(' - '),
  };
}

export function groupContent(key: WAMessageKey, name: string | undefined, content: string | undefined) {
  const { label } = groupSender(key, name);
  return [!key.fromMe && label ? `**${label}:**` : '', content].filter(Boolean).join('\n\n');
}

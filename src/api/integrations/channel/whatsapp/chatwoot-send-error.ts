import { isBoom } from '@hapi/boom';
import { isAxiosError } from 'axios';

import { isRejectedPreKeyQuery } from './pre-key-query-error';

const sendStage = Symbol.for('evolution.chatwoot.sendStage');

export type ChatwootSendStage =
  | 'recipient_lookup'
  | 'group_lookup'
  | 'typing'
  | 'media_prepare'
  | 'register_origin'
  | 'relay'
  | 'after_relay';

export class ChatwootSendError extends Error {
  readonly [sendStage]: ChatwootSendStage;

  constructor(stage: ChatwootSendStage, cause: unknown) {
    super('WhatsApp send failed', { cause });
    this[sendStage] = stage;
  }
}

export function isChatwootSendError(error: unknown): error is ChatwootSendError {
  return error instanceof Error && sendStage in error;
}

export function describeChatwootSendError(error: unknown) {
  const tagged = isChatwootSendError(error);
  const stage = tagged ? error[sendStage] : undefined;
  const cause: unknown = tagged ? error.cause : error;
  const status = isBoom(cause)
    ? typeof cause.data === 'number'
      ? cause.data
      : cause.output.statusCode
    : isAxiosError(cause)
      ? cause.response?.status
      : undefined;
  const upstreamStatus =
    typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
  const upstream = { stage, upstreamStatus };

  if (isRejectedPreKeyQuery(cause)) {
    return { ...upstream, reason: 'pre_key_rejected', outboundError: 'WhatsApp rejected the encryption key request' };
  }

  if (stage === 'group_lookup') {
    return { ...upstream, reason: 'group_unavailable', outboundError: 'WhatsApp group is unavailable' };
  }

  if (
    stage === 'recipient_lookup' &&
    cause instanceof Error &&
    cause.message === 'Recipient is not registered on WhatsApp'
  ) {
    return { ...upstream, reason: 'recipient_unavailable', outboundError: 'WhatsApp recipient is unavailable' };
  }

  if (stage === 'media_prepare') {
    if (isAxiosError(cause) || (isBoom(cause) && cause.message.startsWith('Failed to fetch stream from '))) {
      return {
        ...upstream,
        reason: 'attachment_download',
        outboundError: 'WhatsApp attachment could not be downloaded',
      };
    }

    if (cause instanceof Error && cause.message === 'Media upload failed on all hosts') {
      return { ...upstream, reason: 'attachment_upload', outboundError: 'WhatsApp attachment could not be uploaded' };
    }

    return { ...upstream, reason: 'attachment_prepare', outboundError: 'WhatsApp attachment could not be prepared' };
  }

  return { ...upstream, reason: 'send_unconfirmed', outboundError: 'WhatsApp send could not be confirmed' };
}

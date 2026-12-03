const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { Boom } = require('@hapi/boom');
const { ChatwootService } = require('../dist/api/integrations/chatbot/chatwoot/services/chatwoot.service');
const { BaileysStartupService } = require('../dist/api/integrations/channel/whatsapp/whatsapp.baileys.service');
const { configService } = require('../dist/config/env.config');

const name = 'synthetic-outbound-error';
const recipient = '12025550100@s.whatsapp.net';
const provider = { accountId: '6', url: 'http://127.0.0.1:1', token: 'synthetic', signMsg: false };

const pdf = { data_url: 'https://example.invalid/attached.pdf' };
const group = '120363000000000000@g.us';
let pgClient;

after(() => pgClient?.end());

function outgoingPdf(attachments = [pdf], latestMessage = { id: 9001, attachments }) {
  return {
    id: 9001,
    event: 'message_created',
    message_type: 'outgoing',
    source_id: null,
    attachments,
    inbox: { id: 30 },
    conversation: { id: 42, meta: { sender: { identifier: group } }, messages: [latestMessage] },
  };
}

function attachmentService(t, mediaMessage) {
  const service = new ChatwootService({
    waInstances: { [name]: { instanceId: 'synthetic', findChatwoot: async () => provider, mediaMessage } },
  }, configService, {}, { has: async () => false, set() {} });
  service.getQuotedMessage = async () => undefined;
  service.onSendMessageError = async () => {};
  service.updateChatwootMessageId = t.mock.fn(async () => {});
  pgClient = service.pgClient;
  return service;
}

test('a rejected WhatsApp key query fails the outbound Vartana webhook', async () => {
  const channel = Object.assign(Object.create(BaileysStartupService.prototype), {
    instance: { id: 'synthetic' },
    logger: { verbose() {}, error() {} },
    client: { presenceSubscribe: async () => {}, sendPresenceUpdate: async () => {} },
    findChatwoot: async () => provider,
    whatsappNumber: async () => [{ exists: true, jid: recipient }],
    sendMessage: async () => { throw new Boom('not-acceptable', { data: 406 }); },
  });
  const service = new ChatwootService({ waInstances: { [name]: channel } }, configService, {}, {
    has: async () => false,
    set() {},
  });
  service.getQuotedMessage = async () => undefined;
  service.onSendMessageError = async () => {};
  pgClient = service.pgClient;
  const result = await service.receiveWebhook({ instanceName: name }, {
    id: 9001,
    event: 'message_created',
    message_type: 'outgoing',
    content: 'Synthetic',
    inbox: { id: 30 },
    conversation: { id: 42, meta: { sender: { identifier: recipient } }, messages: [{}] },
  });
  assert.deepEqual(result, { outboundError: 'WhatsApp rejected the encryption key request' });
});

test('the PDF from the webhook is sent even after a newer WhatsApp message arrives', async (t) => {
  const send = t.mock.fn(async () => ({ key: { id: 'accepted-pdf' } }));
  const service = attachmentService(t, send);
  const result = await service.receiveWebhook({ instanceName: name }, outgoingPdf([pdf], {
    id: 9002,
    source_id: 'WAID:unrelated',
    attachments: [{ data_url: 'https://example.invalid/unrelated.pdf' }],
  }));

  assert.deepEqual(send.mock.calls.map(({ arguments: [data] }) => [data.number, data.mediatype, data.media]), [
    [group, 'document', pdf.data_url],
  ]);
  assert.equal(service.updateChatwootMessageId.mock.calls[0].arguments[1].messageId, 9001);
  assert.deepEqual(result, { message: 'bot' });
});

test('an attachment send error is reported to Vartana instead of returning success', async (t) => {
  const service = attachmentService(t, async () => { throw Error('synthetic media download failure'); });

  const result = await service.receiveWebhook({ instanceName: name }, outgoingPdf());

  assert.deepEqual(result, { outboundError: 'WhatsApp send could not be confirmed' });
  assert.equal(service.updateChatwootMessageId.mock.callCount(), 0);
});

test('a missing WhatsApp message ID is treated as an attachment send failure', async (t) => {
  const service = attachmentService(t, async () => ({ key: {} }));

  const result = await service.receiveWebhook({ instanceName: name }, outgoingPdf());

  assert.deepEqual(result, { outboundError: 'WhatsApp send could not be confirmed' });
  assert.equal(service.updateChatwootMessageId.mock.callCount(), 0);
});

test('an attachment already mirrored from WhatsApp is never sent back', async (t) => {
  const send = t.mock.fn();
  const service = attachmentService(t, send);

  const result = await service.receiveWebhook({ instanceName: name }, {
    ...outgoingPdf(),
    source_id: 'WAID:already-linked',
  });

  assert.deepEqual(result, { message: 'bot' });
  assert.equal(send.mock.callCount(), 0);
});

test('a failed second attachment does not publish a partial send as confirmed', async (t) => {
  const second = { data_url: 'https://example.invalid/second.pdf' };
  const send = t.mock.fn(async ({ media }) => {
    if (media === second.data_url) throw Error('synthetic second attachment failure');
    return { key: { id: 'first-pdf' } };
  });
  const service = attachmentService(t, send);

  const result = await service.receiveWebhook({ instanceName: name }, outgoingPdf([pdf, second]));

  assert.deepEqual(send.mock.calls.map(call => call.arguments[0].media), [pdf.data_url, second.data_url]);
  assert.deepEqual(result, { outboundError: 'WhatsApp send could not be confirmed' });
  assert.equal(service.updateChatwootMessageId.mock.callCount(), 0);
});

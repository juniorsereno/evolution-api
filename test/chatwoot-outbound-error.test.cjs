const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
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

function groupWebhook(t, groupMetadata, client = {}) {
  const channel = Object.assign(Object.create(BaileysStartupService.prototype), {
    instance: { id: 'synthetic' },
    configService: {
      get(key) {
        if (key === 'DATABASE') return { SAVE_DATA: { NEW_MESSAGE: false } };
        if (key === 'CACHE') return { REDIS: { ENABLED: true }, LOCAL: { ENABLED: false } };
        return { ENABLED: false };
      },
    },
    localWebhook: { enabled: false },
    logger: { verbose() {}, warn: t.mock.fn(), error: t.mock.fn() },
    client: {
      user: { id: recipient },
      presenceSubscribe: async () => {},
      sendPresenceUpdate: async () => {},
      groupMetadata,
      ...client,
    },
    findChatwoot: async () => provider,
    whatsappNumber: async () => [{ exists: true, jid: group }],
    getGroupMetadataCache: groupMetadata,
    prepareMessage: message => message,
    sendMessage: t.mock.fn(async () => ({
      key: { id: 'sent-to-group', remoteJid: group, fromMe: true },
      message: { conversation: 'Synthetic' },
    })),
    sendDataWebhook() {},
  });
  const service = new ChatwootService({ waInstances: { [name]: channel } }, configService, {}, {
    has: async () => false,
    set() {},
  });
  service.logger.error = t.mock.fn();
  service.getQuotedMessage = async () => undefined;
  service.onSendMessageError = t.mock.fn(async () => {});
  service.updateChatwootMessageId = t.mock.fn(async () => {});
  pgClient = service.pgClient;
  return { channel, service };
}

test('a group that WhatsApp cannot find is reported as unavailable before relay', async (t) => {
  const { channel, service } = groupWebhook(t, async () => {
    throw new Boom('item-not-found', { data: 404 });
  });
  const result = await service.receiveWebhook({ instanceName: name }, { ...outgoingPdf([]), content: 'Synthetic' });

  assert.deepEqual(result, { outboundError: 'WhatsApp group is unavailable' });
  assert.equal(channel.sendMessage.mock.callCount(), 0);
  assert.equal(service.onSendMessageError.mock.callCount(), 1);
  const [log] = service.logger.error.mock.calls[0].arguments;
  assert.equal(log.stage, 'group_lookup');
  assert.equal(log.upstreamStatus, 404);
});

test('a failed typing notification still attempts the actual WhatsApp send once', async (t) => {
  const { channel, service } = groupWebhook(t, async () => ({ id: group, participants: [] }), {
    sendPresenceUpdate: async () => { throw new Boom('Connection Closed', { statusCode: 428 }); },
  });
  const result = await service.receiveWebhook({ instanceName: name }, { ...outgoingPdf([]), content: 'Synthetic' });

  assert.deepEqual(result, { message: 'bot' });
  assert.equal(channel.sendMessage.mock.callCount(), 1);
  assert.equal(channel.logger.warn.mock.calls[0].arguments[0].stage, 'typing');
  assert.equal(service.onSendMessageError.mock.callCount(), 0);
});

test('a failed relay after a typing error is reported without retrying the message', async (t) => {
  const connectionClosed = new Boom('Connection Closed', { statusCode: 428 });
  const { channel, service } = groupWebhook(t, async () => ({ id: group, participants: [] }), {
    presenceSubscribe: async () => { throw connectionClosed; },
  });
  channel.sendMessage = t.mock.fn(async () => { throw connectionClosed; });

  const result = await service.receiveWebhook({ instanceName: name }, { ...outgoingPdf([]), content: 'Synthetic' });

  assert.deepEqual(result, { outboundError: 'WhatsApp send could not be confirmed' });
  assert.equal(channel.sendMessage.mock.callCount(), 1);
  const [log] = service.logger.error.mock.calls[0].arguments;
  assert.equal(log.stage, 'relay');
  assert.equal(log.upstreamStatus, 428);
});

test('a PDF download failure retains the HTTP status without logging the signed URL', async (t) => {
  const server = createServer((_, response) => {
    response.writeHead(403).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const prior = process.env.CHATWOOT_STORAGE_ORIGIN;
  process.env.CHATWOOT_STORAGE_ORIGIN = origin;
  t.after(() => { if (prior) process.env.CHATWOOT_STORAGE_ORIGIN = prior; else delete process.env.CHATWOOT_STORAGE_ORIGIN; });
  const media = `${origin}/rails/active_storage/blobs/redirect/synthetic-signature/report.pdf`;
  const { channel, service } = groupWebhook(t, async () => ({ id: group, participants: [] }), {
    waUploadToServer: t.mock.fn(),
  });
  const result = await service.receiveWebhook({ instanceName: name }, outgoingPdf([{ data_url: media }]));

  assert.deepEqual(result, { outboundError: 'WhatsApp attachment could not be downloaded' });
  assert.equal(channel.sendMessage.mock.callCount(), 0);
  assert.equal(channel.client.waUploadToServer.mock.callCount(), 0);
  const [log] = service.logger.error.mock.calls[0].arguments;
  assert.equal(log.stage, 'media_prepare');
  assert.equal(log.upstreamStatus, 403);
  assert.doesNotMatch(JSON.stringify([log, channel.logger.error.mock.calls]), /synthetic-signature/);
});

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

test('retries a transient 404 only during PDF preparation and relays once', async (t) => {
  const { channel } = groupWebhook(t, async () => ({ id: group, participants: [] }));
  const { ChatwootSendError } = require('../dist/api/integrations/channel/whatsapp/chatwoot-send-error');
  let attempts = 0;
  channel.prepareMediaMessage = async () => {
    if (++attempts === 1) throw new ChatwootSendError('media_prepare', new Boom('Failed to fetch stream from test', { statusCode: 404 }));
    return { message: { documentMessage: {} } };
  };
  channel.sendMessageWithTyping = t.mock.fn(async () => ({ key: { id: 'only-once' } }));
  await channel.mediaMessage({ number: group, media: pdf.data_url }, null, true, { kind: 'chatwoot' });
  assert.equal(attempts, 2);
  assert.equal(channel.sendMessageWithTyping.mock.callCount(), 1);
});

test('a manual retry refuses partial delivery, stale accounts and ambiguous attempts', async (t) => {
  const send = t.mock.fn(async () => ({ key: { id: 'accepted' } }));
  const service = attachmentService(t, send);
  service.getProvider = async () => ({ ...provider, enabled: true });
  const retry = { ...outgoingPdf(), account: { id: 6 }, status: 'failed', evolution_retry: true };
  const existing = t.mock.fn(async () => ({ messageId: 'part-1' }));
  service.prismaRepository.messageOrigin = { findFirst: existing };
  const call = data => service.receiveWebhook({ instanceName: name }, data);
  assert.ok((await call({ ...retry, account: { id: 7 } })).outboundError);
  assert.ok((await call(retry)).outboundError);
  assert.equal(existing.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 0);
  existing.mock.mockImplementation(async () => null);
  assert.deepEqual(await call(retry), { message: 'bot' });
  assert.equal(send.mock.callCount(), 1);
});

test('a manual retry arriving while the original PDF is being prepared cannot relay a second copy', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const send = t.mock.fn(async () => {
    started.resolve();
    await release.promise;
    return { key: { id: 'original' } };
  });
  const service = attachmentService(t, send);
  const original = service.receiveWebhook({ instanceName: name }, outgoingPdf());
  await started.promise;
  try {
    const other = attachmentService(t, send);
    const result = await other.receiveWebhook({ instanceName: name }, {
      ...outgoingPdf(), account: { id: 6 }, status: 'failed', evolution_retry: true,
    });
    assert.deepEqual(result, { outboundError: 'WhatsApp delivery is still in progress' });
  } finally {
    release.resolve();
    await original;
  }
  assert.equal(send.mock.callCount(), 1);
});

test('only the configured storage path can use the internal route and redirects are checked afresh', async (t) => {
  const { downloadAttachment } = require('../dist/utils/downloadAttachment');
  const { isInternalAddress } = require('../dist/utils/outboundAddress');
  assert.equal(isInternalAddress('127.0.0.1'), true);
  assert.equal(isInternalAddress('::1'), true);
  assert.equal(isInternalAddress('::ffff:127.0.0.1'), true);
  assert.equal(isInternalAddress('8.8.8.8'), false);
  const paths = [];
  const server = createServer((req, response) => {
    paths.push(req.url);
    if (req.url.endsWith('/direct.pdf')) response.writeHead(200).end('synthetic');
    else response.writeHead(302, { Location: '/private' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const prior = process.env.CHATWOOT_STORAGE_ORIGIN;
  process.env.CHATWOOT_STORAGE_ORIGIN = origin;
  t.after(() => { if (prior) process.env.CHATWOOT_STORAGE_ORIGIN = prior; else delete process.env.CHATWOOT_STORAGE_ORIGIN; });
  const route = '/rails/active_storage/blobs/redirect/signed/';
  await assert.rejects(downloadAttachment(origin + route + 'direct.pdf', 'arraybuffer', false));
  await assert.rejects(downloadAttachment(origin + '/other', 'arraybuffer', true));
  await assert.rejects(downloadAttachment(origin + route + 'redirect.pdf', 'stream', true));
  const response = await downloadAttachment(origin + route + 'direct.pdf', 'arraybuffer', true);
  assert.equal(response.data.toString(), 'synthetic');
  assert.deepEqual(paths, [route + 'redirect.pdf', route + 'direct.pdf']);
});

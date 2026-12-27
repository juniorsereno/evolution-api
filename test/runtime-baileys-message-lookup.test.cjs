const assert = require('node:assert/strict');
const { after, test } = require('node:test');
const { PrismaClient } = require('@prisma/client');

if (new URL(process.env.DATABASE_CONNECTION_URI).pathname !== '/evolution_runtime_test') {
  throw new Error('Disposable runtime database required');
}

const { BaileysStartupService } = require('../dist/api/integrations/channel/whatsapp/whatsapp.baileys.service');
const prisma = new PrismaClient();

after(() => prisma.$disconnect());

test('the Baileys lookup respects the direction of a saved message', async () => {
  const instance = await prisma.instance.create({ data: { name: 'synthetic-baileys-lookup' } });
  const channel = Object.assign(Object.create(BaileysStartupService.prototype), {
    instance,
    prismaRepository: prisma,
  });
  const key = { id: 'synthetic-lookup', remoteJid: '12025550123@s.whatsapp.net' };
  const saveMessage = (fromMe, conversation) =>
    prisma.message.create({
      data: {
        instanceId: instance.id,
        key: { ...key, fromMe },
        message: { conversation },
        messageType: 'conversation',
        messageTimestamp: 1700000000,
        source: 'web',
      },
    });

  try {
    await saveMessage(false, 'Incoming');
    assert.equal(await channel.getMessage({ ...key, fromMe: true }), undefined);
    assert.deepEqual(await channel.getMessage({ ...key, fromMe: false }), { conversation: 'Incoming' });

    await saveMessage(true, 'Outgoing');
    assert.deepEqual(await channel.getMessage({ ...key, fromMe: true }), { conversation: 'Outgoing' });
    for (const remoteJid of ['12025550999@s.whatsapp.net', '123@g.us', 'status@broadcast']) {
      assert.equal(await channel.getMessage({ ...key, remoteJid, fromMe: true }), undefined);
    }
    assert.deepEqual(await channel.getMessage({ ...key, remoteJid: '12025550123:2@s.whatsapp.net', fromMe: true }), { conversation: 'Outgoing' });
    assert.equal(await channel.getMessage({ id: 'missing', fromMe: true }), undefined);
  } finally {
    await prisma.instance.delete({ where: { id: instance.id } });
  }
});

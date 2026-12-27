const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PrismaClient } = require('@prisma/client');
const EventEmitter2 = require('eventemitter2');
if (new URL(process.env.DATABASE_CONNECTION_URI).pathname !== '/evolution_runtime_test') throw Error('Disposable runtime database required');
test('dead socket logout and repeated deletion clean real records without touching a second tenant', async () => {
  await import('baileys');
const { BaileysStartupService } = require('../dist/api/integrations/channel/whatsapp/whatsapp.baileys.service');
const WAMonitoringService = require('../dist/api/server.module').waMonitor.constructor;
const { configService } = require('../dist/config/env.config');
  const prisma = new PrismaClient(), emitter = new EventEmitter2();
  const cache = { get: async () => null, has: async () => false, set: async () => {}, delete: async () => {} };
  const config = { get: name => name === 'CHATWOOT' ? { ENABLED: false } : configService.get(name) };
  const monitor = new WAMonitoringService(emitter, config, prisma, null, cache, cache, cache);
  const records = [];
  let subject;
  try {
    for (const suffix of ['a','b']) {
      const instance = await prisma.instance.create({ data: { name: 'synthetic-lifecycle-' + suffix, connectionStatus: 'open' } });
      records.push(instance);
      await prisma.session.create({ data: { sessionId: instance.id, creds: '{"synthetic":true}' } });
      await prisma.contact.create({ data: { instanceId: instance.id, remoteJid: suffix + '@s.whatsapp.net' } });
    }
    const [a,b] = records;
    subject = new BaileysStartupService(config, emitter, prisma, cache, cache, cache, null);
    subject.instance.id = a.id; subject.instance.name = a.name;
    subject.client = { logout: async () => { throw new Error('closed socket'); }, end: () => {} };
    subject.sendDataWebhook = async () => {};
    monitor.waInstances[a.name] = subject;
    await subject.logoutInstance();
    assert.equal((await prisma.instance.findUnique({ where: { id: a.id } })).connectionStatus, 'close');
    assert.equal(await prisma.session.count({ where: { sessionId: a.id } }), 0);
    await Promise.all([monitor.deleteInstance(a.name), monitor.deleteInstance(a.name)]);
    await monitor.deleteInstance(a.name);
    assert.equal(await prisma.instance.count({ where: { id: a.id } }), 0);
    assert.equal(await prisma.contact.count({ where: { instanceId: a.id } }), 0);
    assert.equal(await prisma.session.count({ where: { sessionId: b.id } }), 1);
    assert.equal(await prisma.contact.count({ where: { instanceId: b.id } }), 1);
    assert.equal((await prisma.instance.findUnique({ where: { id: b.id } })).connectionStatus, 'open');
  } finally {
    subject?.messageProcessor.onDestroy();
    await prisma.instance.deleteMany({ where: { id: { in: records.map(i => i.id) } } });
    await prisma.$disconnect();
  }
});

function retrySubject(t, failures) {
  const { BaileysStartupService } = require('../dist/api/integrations/channel/whatsapp/whatsapp.baileys.service');
  const s = Object.create(BaileysStartupService.prototype);
  const events = [];
  const original = { end() {} };
  Object.assign(s, {
    instance: { name: 'synthetic', id: 'test' }, client: original, reconnectGeneration: 0,
    messageProcessor: { mount() {} }, messageHandle: { 'messages.upsert'() {} },
    logger: { warn: e => events.push(e.event), error: e => events.push(e.event) },
    prismaRepository: { instance: { async update() { throw new Error('db unavailable'); } } },
    attempts: 0, async createClient() {
      if (++s.attempts <= failures) throw new Error('before socket');
      s.client = { end() {} };
      return s.client;
    },
    closeSession: async () => {},
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const close = () => s.connectionUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } }, original);
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  return { s, events, close, tick };
}

test('duplicate close schedules one retry loop and two failures recover without another socket event', async t => {
  const { s, close, tick } = retrySubject(t, 2);
  await Promise.all([close(), close()]);
  assert.equal(s.attempts, 1);
  await tick(2999);
  assert.equal(s.attempts, 1);
  await tick(1);
  assert.equal(s.attempts, 2);
  await tick(6000);
  assert.ok(s.client);
  await tick(60000);
  assert.equal(s.attempts, 3);
});
for (const action of ['restart', 'logoutInstance', 'prepareForRemoval']) {
  test(action + ' invalidates a pending retry', async t => {
    const { s, close, tick } = retrySubject(t, 1);
    await close();
    await s[action]();
    await tick(60000);
    assert.equal(s.attempts, action === 'restart' ? 2 : 1);
    assert.equal(s.reconnectTimer, undefined);
  });
}
test('retry exhaustion records closed state even if the database is unavailable', async t => {
  const { s, events, close, tick } = retrySubject(t, Infinity);
  await close();
  for (const ms of [3000, 6000, 12000, 60000]) await tick(ms);
  assert.equal(s.attempts, 4);
  assert.equal(s.connectionStatus.state, 'close');
  assert.deepEqual(events.slice(-2), ['connection.retry.exhausted', 'connection.retry.persistence.failed']);
});

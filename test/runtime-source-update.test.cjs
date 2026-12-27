const assert = require('node:assert/strict');
const { after, test } = require('node:test');
if (new URL(process.env.CHATWOOT_IMPORT_DATABASE_CONNECTION_URI).pathname !== '/evolution_import_test') throw Error('Disposable database required');
const { chatwootImport } = require('../dist/api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper');
const { postgresClient } = require('../dist/api/integrations/chatbot/chatwoot/libs/postgres.client');
const db = postgresClient.getChatwootConnection();
after(() => db.end());

test('saving a WhatsApp ID preserves read receipts, original time, tenant and first attachment', async () => {
  const { rows: [{ id }] } = await db.query("INSERT INTO messages (account_id,inbox_id,message_type,status,created_at) VALUES (6,30,1,2,'2025-01-01') RETURNING id");
  try {
    assert.equal((await chatwootImport.updateMessageSourceID(id, 'wrong', '7', 30)).rowCount, 0);
    assert.equal((await chatwootImport.updateMessageSourceID(id, 'wrong', '6', 31)).rowCount, 0);
    assert.equal((await chatwootImport.updateMessageSourceID(id, 'first', '6', 30)).rowCount, 1);
    assert.equal((await chatwootImport.updateMessageSourceID(id, 'second', '6', 30)).rowCount, 0);
    const { rows } = await db.query('SELECT status,source_id,created_at::date::text AS day FROM messages WHERE id=$1', [id]);
    assert.deepEqual(rows, [{ status: 2, source_id: 'WAID:first', day: '2025-01-01' }]);
  } finally {
    await db.query('DELETE FROM messages WHERE id=$1', [id]);
  }
});

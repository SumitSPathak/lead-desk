import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';
import { runDigest } from '../server/lib/digest.js';
import { migrate, openDb } from '../server/db.js';
import { readFileSync } from 'node:fs';

async function setup(t, clock) {
  const api = await startTestServer({ clock });
  t.after(async () => {
    await api.close();
    api.db.close();
  });
  return api;
}

function insert(db, team = 'sales', owner = null, time = '2026-12-23T18:29:59.999Z') {
  db.prepare(`INSERT INTO leads(name,email,message,team,owner_id,created_at)
              VALUES ('A','a@example.org','Hello',?,?,?)`).run(team, owner, time);
}

test('digest covers midnight through late evening in India on a UTC host', async t => {
  const previous = process.env.TZ;
  process.env.TZ = 'UTC';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const { db, request } = await setup(t, () => new Date('2026-12-24T03:30:00Z'));
  for (const time of ['22T18:29:59.999','22T18:30:00.000','23T18:29:59.999','23T18:30:00.000']) {
    insert(db, 'sales', null, '2026-12-' + time + 'Z');
  }
  const body = await runDigest(db, { send: async () => {} }, new Date('2026-12-24T03:30:00Z'));
  assert.equal(body.date, '2026-12-23');
  assert.deepEqual(body.leads.map(l => l.id), [2, 3]);
  const response = await request('/api/internal/digest', { method: 'POST' });
  assert.deepEqual(response.body, { date: body.date, count: 2 });
});

test('stats see persisted leads on cold start and roll over without a write', async t => {
  let now = new Date('2026-12-23T18:29:59.999Z');
  const { db, request } = await setup(t, () => now);
  insert(db);
  insert(db, 'sales', null, '2026-12-22T18:29:59.999Z');
  assert.equal((await request('/api/stats')).body.leadsToday, 1);
  now = new Date('2026-12-23T18:30:00Z');
  assert.equal((await request('/api/stats')).body.leadsToday, 0);
});

test('listing 400 leads uses two queries including authentication', async t => {
  const { db, request } = await setup(t);
  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  for (let i = 0; i < 400; i++) insert(db, 'sales', i % 2 || null);
  db.exec("INSERT INTO notes(lead_id,author_id,body) VALUES(2,1,'a'),(2,1,'b')");
  const prepare = db.prepare.bind(db);
  let queries = 0;
  db.prepare = sql => {
    const statement = prepare(sql);
    for (const method of ['all', 'get']) {
      const run = statement[method].bind(statement);
      statement[method] = (...args) => { queries++; return run(...args); };
    }
    return statement;
  };
  const { body } = await request('/api/leads', { userId: 1 });
  assert.equal(body.length, 400);
  const rows = new Map(body.map(row => [row.id, row]));
  assert.equal(rows.get(1).owner_name, null);
  assert.equal(rows.get(1).notes_count, 0);
  assert.equal(rows.get(2).owner_name, 'User 1');
  assert.equal(rows.get(2).notes_count, 2);
  assert.equal(queries, 2);
});

test('list, detail and note writes respect team and ownership', async t => {
  const { db, request } = await setup(t);
  for (const [id, role] of [[1,'manager'], [2,'member'], [3,'admin']]) {
    addUser(db, { id, role, team: 'sales' });
  }
  insert(db, 'accounts');
  insert(db, 'sales', 1);
  insert(db, 'sales', 2);
  insert(db);
  for (const [userId, ids] of [[1,[2,3,4]], [2,[3,4]], [3,[1,2,3,4]]]) {
    const { body } = await request('/api/leads', { userId });
    assert.deepEqual(body.map(l => l.id).sort(), ids);
    for (const id of [1,2,3,4]) {
      const path = '/api/leads/' + id;
      const allowed = ids.includes(id);
      assert.equal((await request(path, { userId })).status, allowed ? 200 : 404);
      const note = await request(path + '/notes', { userId, method: 'POST', body: { text: 'Hi' } });
      assert.equal(note.status, allowed ? 201 : 404);
    }
  }
});

test('upgrade from 003 restores legacy notes and preserves edited content', t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec('CREATE TABLE schema_migrations(name TEXT PRIMARY KEY, applied_at TEXT)');
  for (const name of ['001_init.sql','002_notes.sql','003_notes_content.sql']) {
    db.exec(readFileSync(new URL('../server/migrations/' + name, import.meta.url), 'utf8'));
    db.prepare("INSERT INTO schema_migrations VALUES (?, datetime('now'))").run(name);
    if (name === '002_notes.sql') {
      addUser(db, { id: 1, role: 'admin', team: 'sales' });
      insert(db);
      db.exec("INSERT INTO notes(lead_id,author_id,body) VALUES(1,1,'old'),(1,1,'original')");
    }
  }
  db.exec("UPDATE notes SET content='edited' WHERE id=2");
  migrate(db);
  assert.deepEqual(db.prepare('SELECT content FROM notes ORDER BY id').all().map(n => n.content), ['old','edited']);
  assert.deepEqual(migrate(db), []);
});

test('parallel submissions and later retries create one lead and one receipt per key', async t => {
  const { db, request } = await setup(t);
  const send = submission_id => request('/api/leads', {
    method: 'POST', body: { name: 'A', email: 'a@example.org', message: 'Hi', submission_id }
  });
  const replies = await Promise.all([send('abc'), send('abc')]);
  replies.push(await send('abc'));
  assert.equal(new Set(replies.map(r => r.body.id)).size, 1);
  for (const key of ['def', undefined, undefined]) assert.equal((await send(key)).status, 201);
  for (const table of ['leads','outbox']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 4);
  }
});

test('submission index upgrades existing duplicate keys without deleting leads', t => {
  const db = openDb();
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../server/migrations/001_init.sql', import.meta.url), 'utf8'));
  insert(db);
  insert(db);
  db.exec("UPDATE leads SET submission_id='retry'");
  db.exec(readFileSync(new URL('../server/migrations/007_submission_keys.sql', import.meta.url), 'utf8'));
  const keys = db.prepare('SELECT submission_id FROM leads ORDER BY id').all();
  assert.deepEqual(keys.map(row => row.submission_id), ['retry', null]);
  assert.throws(() => db.exec("UPDATE leads SET submission_id='retry' WHERE id=2"), /UNIQUE/);
});

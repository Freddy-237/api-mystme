// Integration tests (need the test database, run in CI).
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const app = require('../src/app');
const pool = require('../src/config/database');

let ipCounter = 0;
const nextIp = () => `203.0.113.${(ipCounter++ % 200) + 20}`;

const init = async (client) => {
  const res = await request(app)
    .post('/identity/init')
    .set('x-forwarded-for', nextIp())
    .send(client ? { client } : {})
    .expect(201);
  return { token: res.body.token, user: res.body.user };
};

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const openConversation = async (owner, visitor) => {
  const link = await request(app).post('/link').set(auth(owner.token)).expect(201);
  const resolved = await request(app)
    .post('/conversation/resolve-link')
    .set(auth(visitor.token))
    .send({ inviteCode: link.body.code })
    .expect(200);
  return { link: link.body, conversationId: resolved.body.conversationId };
};

test('identity origin: PWA → web with expiry, default → app', async () => {
  const web = await init('web');
  const appUser = await init();
  assert.equal(web.user.origin, 'web');
  assert.equal(typeof web.user.web_expires_at, 'string');
  assert.equal(web.user.web_locked, false);
  assert.equal(appUser.user.origin, 'app');
  assert.equal(appUser.user.web_expires_at, null);
});

test('POST /link is idempotent: one active link per user', async () => {
  const owner = await init();
  const first = await request(app).post('/link').set(auth(owner.token)).expect(201);
  const second = await request(app).post('/link').set(auth(owner.token)).expect(200);
  assert.equal(second.body.id, first.body.id);

  const mine = await request(app).get('/link/mine').set(auth(owner.token)).expect(200);
  assert.equal(mine.body.filter((l) => l.is_active).length, 1);
});

test('web identities cannot create a link', async () => {
  const web = await init('web');
  const res = await request(app).post('/link').set(auth(web.token)).expect(403);
  assert.equal(res.body.code, 'APP_REQUIRED');
});

test('owner only sees a conversation after the first message', async () => {
  const owner = await init();
  const visitor = await init('web');
  const { conversationId } = await openConversation(owner, visitor);

  const before = await request(app).get('/conversation/mine').set(auth(owner.token)).expect(200);
  assert.ok(!before.body.items.some((c) => c.id === conversationId));

  await request(app)
    .post('/message')
    .set(auth(visitor.token))
    .send({ conversationId, content: 'coucou' })
    .expect(201);

  const after = await request(app).get('/conversation/mine').set(auth(owner.token)).expect(200);
  const conv = after.body.items.find((c) => c.id === conversationId);
  assert.ok(conv, 'conversation visible after first message');
  assert.equal(typeof conv.started_at, 'string');
});

test('a web visitor has no message limit', async () => {
  const owner = await init();
  const visitor = await init('web');
  const { conversationId } = await openConversation(owner, visitor);

  for (let i = 0; i < 10; i += 1) {
    await request(app)
      .post('/message')
      .set(auth(visitor.token))
      .send({ conversationId, content: `msg ${i}` })
      .expect(201);
  }
});

test('the 7 days count per conversation, from its first message', async () => {
  const owner = await init();
  const visitor = await init('web');
  const { conversationId } = await openConversation(owner, visitor);
  await request(app)
    .post('/message')
    .set(auth(visitor.token))
    .send({ conversationId, content: 'avant' })
    .expect(201);

  // The first message pushed the identity's window to started_at + 7 days.
  const { rows: [u] } = await pool.query(
    `SELECT web_expires_at > c.started_at + INTERVAL '6 days' AS extended
       FROM users, conversations c WHERE users.id = $1 AND c.id = $2`,
    [visitor.user.id, conversationId],
  );
  assert.equal(u.extended, true);

  // 8 days later: this conversation is blocked on the web, but can be read.
  await pool.query(
    "UPDATE conversations SET started_at = NOW() - INTERVAL '8 days' WHERE id = $1",
    [conversationId],
  );
  const res = await request(app)
    .post('/message')
    .set(auth(visitor.token))
    .send({ conversationId, content: 'après' })
    .expect(403);
  assert.equal(res.body.code, 'WEB_TRIAL_EXPIRED');
  await request(app).get(`/message/${conversationId}`).set(auth(visitor.token)).expect(200);

  // A new link still works for the same old visitor.
  await pool.query(
    "UPDATE users SET web_expires_at = NOW() - INTERVAL '1 day' WHERE id = $1",
    [visitor.user.id],
  );
  const other = await init();
  const second = await openConversation(other, visitor);
  await request(app)
    .post('/message')
    .set(auth(visitor.token))
    .send({ conversationId: second.conversationId, content: 'nouveau lien' })
    .expect(201);
});

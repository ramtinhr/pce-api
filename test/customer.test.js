import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { CustomerAuth } from "../src/customers/services/auth.js";
import { exchangeDb } from "./pglite.js";
import { migrateFinancialSchema } from "../src/shared/infrastructure/migrations.js";

test("customer and backoffice namespaces reject each other's credentials; old namespace is absent", async () => {
  const pg = await exchangeDb();
  await pg.query("INSERT INTO exchange.users(username,display_name,phone) VALUES('existing_customer','Existing Customer','+989121234567')");
  let code;
  const customerAuth = new CustomerAuth(pg, {
    secret: "a".repeat(32),
    sms: {
      configured: true,
      async sendCode(_phone, value) {
        code = value;
      },
    },
  });
  const app = await buildApp({
    pg,
    redis: {},
    customerAuth,
    auth: {
      authenticate: async (token) =>
        token === "operator" ? { id: 1, username: "ops" } : null,
    },
    logger: false,
  });
  try {
    assert.equal((await app.inject("/v1/me")).statusCode, 401);
    assert.equal(
      (
        await app.inject({
          url: "/v1/me",
          headers: { cookie: "mb_backoffice_session=operator" },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/auth/web/send",
          payload: {},
        })
      ).statusCode,
      404,
    );
    let response = await app.inject({
      method: "POST",
      url: "/v1/auth/web/send",
      payload: { phone: "09121234567" },
    });
    assert.equal(response.statusCode, 200, response.body);
    const challenge = response.json().challenge_id;
    response = await app.inject({
      method: "POST",
      url: "/v1/auth/web/verify",
      payload: {
        challenge_id: challenge,
        code: code === "000000" ? "111111" : "000000",
      },
    });
    assert.equal(response.json().code, "otp_wrong");
    response = await app.inject({
      method: "POST",
      url: "/v1/auth/web/verify",
      payload: { challenge_id: challenge, code },
    });
    assert.equal(response.statusCode, 200, response.body);
    const { token, user } = response.json();
    const headers = { authorization: `Bearer ${token}` };
    response = await app.inject({ url: "/v1/me", headers });
    assert.equal(response.json().user.id, user.id);
    assert.equal(
      (await app.inject({ url: "/backoffice/v1/users", headers })).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/auth/web/verify",
          payload: { challenge_id: challenge, code },
        })
      ).json().code,
      "otp_missing",
    );
    assert.equal(
      (await app.inject({ method: "POST", url: "/v1/auth/logout", headers }))
        .statusCode,
      204,
    );
    assert.equal(
      (await app.inject({ url: "/v1/me", headers })).statusCode,
      401,
    );
  } finally {
    await app.close();
    await pg.end();
  }
});
test("customer SMS configuration is required, without querying the database", async () => {
  const pg = {
    async query() {
      throw new Error("database must not be used");
    },
  };
  const app = await buildApp({ pg, redis: {}, logger: false });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/web/send",
      payload: { phone: "09121234567" },
    });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, "not_configured");
  } finally {
    await app.close();
  }
});

test('signup separates login and signup codes, binds the verified phone, and consumes proofs once', async (t) => {
  const pg = await exchangeDb();
  const sms = new Map();
  const auth = new CustomerAuth(pg, {
    secret: 'a'.repeat(32),
    sms: { configured: true, async sendCode(to, code) { sms.set(to, code); } },
  });
  const app = await buildApp({ pg, redis: {}, customerAuth: auth, logger: false,
    auth: { authenticate: async (token) => token === 'staff' ? { id: 1, role: 'admin', username: 'ops' } : null },
  });
  t.after(async () => { await app.close(); await pg.end(); });
  const post = (path, payload) => app.inject({ method: 'POST', url: `/v1/auth/${path}`, payload });
  const phone = '+989121234567';
  const profile = { first_name: 'Sara', last_name: 'Ahmadi', national_id: '0012345679' };

  const login = await post('web/send', { phone });
  const loginProof = { challenge_id: login.json().challenge_id, code: sms.get(phone) };
  assert.equal((await post('signup/phone/verify', loginProof)).json().code, 'otp_missing');
  assert.equal((await post('web/verify', loginProof)).json().code, 'signup_required');
  assert.equal((await post('signup/phone/send', { phone })).statusCode, 429);
  assert.equal((await pg.query('SELECT count(*) AS total FROM exchange.users')).rows[0].total, 0);
  await pg.query("UPDATE public.marketbot_customer_challenges SET created_at=now()-interval '61 seconds'");

  async function verifyPhone(destination) {
    const sent = await post('signup/phone/send', { phone: destination });
    assert.equal(sent.statusCode, 200, sent.body);
    const proof = { challenge_id: sent.json().challenge_id, code: sms.get(destination) };
    assert.equal((await post('web/verify', proof)).json().code, 'otp_missing');
    const verified = await post('signup/phone/verify', proof);
    assert.equal(verified.statusCode, 200, verified.body);
    assert.equal((await post('signup/phone/verify', proof)).json().code, 'otp_missing');
    return verified.json().signup_token;
  }

  const { rows: [owner] } = await pg.query("INSERT INTO exchange.users(username,display_name) VALUES('inviter','Inviter') RETURNING id");
  const staffHeaders = { cookie: 'mb_backoffice_session=staff', 'x-marketbot-intent': 'backoffice-operation' };
  const created = await app.inject({
    method: 'POST', url: '/backoffice/v1/referrals', headers: staffHeaders,
    payload: { owner_id: owner.id, signup_goal: 3, label: 'Campaign' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const campaign = created.json().referral;
  assert.match(campaign.code, /^[A-Z0-9]{6}$/);
  const signup_token = await verifyPhone(phone);
  assert.equal((await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${signup_token}` } })).statusCode, 401);
  assert.equal((await post('signup/complete', { ...profile, signup_token, first_name: ' ' })).statusCode, 400);
  assert.equal((await post('signup/email/send', { signup_token, email: 'sara@example.com' })).statusCode, 404);
  assert.equal((await post('signup/complete', { ...profile, signup_token, referral_id: 'unknown' })).json().code, 'referral_invalid');
  const completed = await post('signup/complete', { ...profile, signup_token, email: 'Sara@example.com', referral_id: campaign.code.toLowerCase() });
  assert.equal(completed.statusCode, 201, completed.body);
  const { token, user } = completed.json();
  const { rows: [stored] } = await pg.query('SELECT phone,email,referral_id,signup_completed_at FROM exchange.users WHERE id=$1', [user.id]);
  assert.equal(stored.phone, phone);
  assert.equal(stored.email, 'sara@example.com');
  assert.equal(stored.referral_id, campaign.code);
  const own = await app.inject({ url: '/v1/referrals', headers: { authorization: `Bearer ${token}` } });
  assert.equal(own.statusCode, 200, own.body);
  assert.match(own.json().referrals[0].code, /^[A-Z0-9]{6}$/);
  assert.deepEqual(own.json().referrals.map(r => [r.is_default, r.signup_goal, r.completed_signups]), [[true, 5, 0]]);
  const tracked = await app.inject({ url: `/backoffice/v1/referrals?owner_id=${owner.id}`, headers: staffHeaders });
  assert.equal(tracked.statusCode, 200, tracked.body);
  assert.equal(tracked.json().referrals.length, 2);
  assert.equal(tracked.json().referrals.find(r => r.id === campaign.id).completed_signups, 1);
  assert.ok(stored.signup_completed_at);
  assert.equal((await app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${token}` } })).statusCode, 200);
  assert.equal((await post('signup/complete', { ...profile, signup_token })).json().code, 'signup_invalid');

  const secondToken = await verifyPhone('+989121234568');
  const withoutEmail = await post('signup/complete', { ...profile, national_id: '0012345687', signup_token: secondToken });
  assert.equal(withoutEmail.statusCode, 201, withoutEmail.body);
  const { rows: [optional] } = await pg.query('SELECT email,referral_id FROM exchange.users WHERE id=$1', [withoutEmail.json().user.id]);
  assert.deepEqual(optional, { email: null, referral_id: null });

  const thirdToken = await verifyPhone('+989121234569');
  await pg.query("UPDATE public.marketbot_customer_challenges SET expires_at=now()-interval '1 second' WHERE phone=$1", ['+989121234569']);
  assert.equal((await post('signup/complete', { ...profile, signup_token: thirdToken })).json().code, 'signup_invalid');
});

test('failed delivery still counts toward signup throttles', async (t) => {
  const pg = await exchangeDb();
  t.after(() => pg.end());
  const phone = '+989121234567';
  const ip = '127.0.0.1';
  let code;
  let failSms = true;
  const auth = new CustomerAuth(pg, {
    secret: 'a'.repeat(32),
    sms: { configured: true, async sendCode(_to, value) { if (failSms) throw new Error('test delivery failed'); code = value; } },
  });
  await assert.rejects(auth.sendSignupPhone(phone, ip), { code: 'sms_failed' });
  await assert.rejects(auth.sendSignupPhone(phone, ip), { code: 'otp_too_soon' });
  await pg.query("UPDATE public.marketbot_customer_challenges SET created_at=now()-interval '61 seconds'");
  failSms = false;
  const { challenge_id } = await auth.sendSignupPhone(phone, ip);
  const proof = await auth.verifySignupPhone(challenge_id, code);
  assert.ok(proof.signup_token);
});

test('referral migration backfills one default code per existing user', async (t) => {
  const pg = await exchangeDb({ migrate: false });
  t.after(() => pg.end());
  const { rows: [user] } = await pg.query(
    "INSERT INTO exchange.users(username,display_name) VALUES('existing','Existing') RETURNING id",
  );
  await migrateFinancialSchema(pg);
  await migrateFinancialSchema(pg);
  const { rows } = await pg.query(
    'SELECT is_default,signup_goal FROM public.marketbot_referral_codes WHERE owner_id=$1',
    [user.id],
  );
  assert.deepEqual(rows, [{ is_default: true, signup_goal: 5 }]);
});

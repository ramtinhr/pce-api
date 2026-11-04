import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { CustomerAuth } from "../src/customers/services/auth.js";
import { exchangeDb } from "./pglite.js";

test("customer and backoffice namespaces reject each other's credentials; old namespace is absent", async () => {
  const pg = await exchangeDb();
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

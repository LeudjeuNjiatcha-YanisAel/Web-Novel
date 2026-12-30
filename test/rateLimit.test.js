"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { limiter } = require("../src/rateLimit");

test("rate limiter exposes standard response headers", () => {
  const middleware = limiter({ windowMs: 60_000, max: 1 });
  const calls = [];
  const makeRequest = (ip) => ({
    ip,
    socket: { remoteAddress: ip },
  });
  const makeResponse = () => {
    const headers = {};
    return {
      headers,
      setHeader(name, value) { headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
  };

  const firstRes = makeResponse();
  middleware(makeRequest("192.0.2.10"), firstRes, () => calls.push("next"));
  assert.equal(firstRes.headers["X-RateLimit-Limit"], "1");
  assert.equal(firstRes.headers["X-RateLimit-Remaining"], "0");
  assert.equal(typeof firstRes.headers["X-RateLimit-Reset"], "string");

  const secondRes = makeResponse();
  middleware(makeRequest("192.0.2.10"), secondRes, () => calls.push("next"));
  assert.equal(secondRes.statusCode, 429);
  assert.equal(secondRes.headers["Retry-After"], "60");
  assert.equal(calls.length, 1);
});

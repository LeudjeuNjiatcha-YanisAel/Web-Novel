"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");

async function withServer(run) {
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("health responds with security headers", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/health`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.uptime, "number");
    assert.equal(typeof body.time, "string");
    assert.equal(typeof body.version, "string");
    assert.equal(body.node, process.version);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  });
});

test("same-origin and configured CORS origins are allowed", async () => {
  const previous = process.env.CORS_ORIGINS;
  process.env.CORS_ORIGINS = "https://client.example";
  try {
    await withServer(async (baseUrl) => {
      let response = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: "https://client.example" },
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), "https://client.example");

      response = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: "https://blocked.example" },
      });
      assert.equal(response.status, 403);
    });
  } finally {
    if (previous === undefined) delete process.env.CORS_ORIGINS;
    else process.env.CORS_ORIGINS = previous;
  }
});

test("search rejects unsupported sort values", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/search?q=test&sort=unknown`);
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error, "Tri invalide");
  });
});

test("state rejects prototype property names in progress", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/state`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        progress: {
          __proto__: { read: ["1"] },
          constructor: { read: ["2"] },
          "manga-1": { read: ["3"], words: 12 },
        },
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.progress["manga-1"].words, 12);
    assert.equal(Object.hasOwn(body.progress, "__proto__"), false);
    assert.equal(Object.hasOwn(body.progress, "constructor"), false);
  });
});

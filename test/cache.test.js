"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const cache = require("../src/cache");

test("cache stores, deduplicates and clears values", async () => {
  cache.clear();
  let calls = 0;
  const producer = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { ok: true };
  };

  const [first, second] = await Promise.all([
    cache.wrap("test-key", 1000, producer),
    cache.wrap("test-key", 1000, producer),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(first, { ok: true });
  assert.deepEqual(second, { ok: true });
  assert.deepEqual(cache.get("test-key"), { ok: true });

  cache.clear("test");
  assert.equal(cache.get("test-key"), undefined);
});

test("cache normalizes invalid TTL values", () => {
  cache.clear();
  cache.set("negative", "ok", -100, -50);
  assert.equal(cache.get("negative"), undefined);

  cache.set("defaults", "ok", Number.NaN, Number.NaN);
  assert.equal(cache.get("defaults"), "ok");
});

test("stale-while-revalidate serves stale data once and refreshes", async () => {
  cache.clear();
  let calls = 0;
  const producer = async () => ({ call: ++calls });

  cache.set("stale-test", { call: 1 }, 1, 100);
  await new Promise((resolve) => setTimeout(resolve, 5));

  const stale = await cache.staleWrap("stale-test", 1, 100, producer);
  assert.deepEqual(stale, { call: 1 });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const refreshed = await cache.staleWrap("stale-test", 100, 100, producer);
  assert.deepEqual(refreshed, { call: 1 });
});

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

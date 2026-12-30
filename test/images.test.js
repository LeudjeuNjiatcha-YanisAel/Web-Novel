"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const images = require("../extension/images");

test("image proxy rejects credentials and unapproved hosts", () => {
  assert.equal(images.isProxiable("https://user:pass@uploads.mangadex.org/covers/x.jpg"), false);
  assert.equal(images.isProxiable("http://127.0.0.1/private.jpg"), false);
  assert.equal(images.isProxiable("file:///tmp/private.jpg"), false);
});

test("image proxy accepts approved CDN hosts", () => {
  assert.equal(images.isProxiable("https://uploads.mangadex.org/covers/x.jpg"), true);
  assert.equal(images.isProxiable("https://cdn.comick.pictures/covers/x.jpg"), true);
});

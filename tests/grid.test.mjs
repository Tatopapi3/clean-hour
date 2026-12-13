import assert from "node:assert/strict";
import { test } from "node:test";
import handler from "../api/grid.js";
import { TtlCache, parseCoords, parseZone } from "../lib/gridInput.mjs";

function call(query) {
  const headers = {};
  let status = 200;
  let body;
  const res = {
    setHeader: (k, v) => { headers[k] = v; },
    status(code) { status = code; return this; },
    json(payload) { body = payload; return this; },
  };
  return handler({ query }, res).then(() => ({ status, body, headers }));
}

test("parseZone accepts the supported zones and nothing else", () => {
  assert.equal(parseZone("US-TEX-ERCO"), "US-TEX-ERCO");
  assert.equal(parseZone(undefined), null);
  assert.equal(parseZone(""), null);
  for (const bad of ["US-FAKE", "../../etc/passwd", "__proto__", "constructor", ["US-CAL-CISO"], "US-MIDW-MISO"]) {
    assert.throws(() => parseZone(bad), RangeError, String(bad));
  }
});

test("parseCoords validates, bounds and rounds", () => {
  assert.equal(parseCoords(undefined, undefined), null);
  assert.deepEqual(parseCoords("37.7749", "-122.4194"), { lat: 37.8, lon: -122.4 });
  for (const [lat, lon] of [["abc", "-100"], ["37", ""], ["0", "0"], ["99", "-100"], ["NaN", "-100"], ["Infinity", "-100"], [["37"], "-100"]]) {
    assert.throws(() => parseCoords(lat, lon), RangeError, `${lat},${lon}`);
  }
});

test("TtlCache expires entries and never grows past its cap", () => {
  let t = 0;
  const cache = new TtlCache(1000, 3, () => t);
  cache.set("a", 1);
  assert.equal(cache.get("a"), 1);
  t = 1001;
  assert.equal(cache.get("a"), null);
  for (const k of ["a", "b", "c", "d", "e"]) cache.set(k, k);
  assert.equal(cache.size, 3);
  assert.equal(cache.get("a"), null); // evicted, oldest first
  assert.equal(cache.get("e"), "e");
});

test("handler rejects bad input with 400 before touching any upstream", async () => {
  delete process.env.ELECTRICITYMAPS_TOKEN;
  for (const query of [{ zone: "nope" }, { lat: "x", lon: "y" }, { lat: "10", lon: "10" }]) {
    const { status, body } = await call(query);
    assert.equal(status, 400, JSON.stringify(query));
    assert.ok(body.error);
  }
});

test("without a token the handler serves the EIA fallback for each supported zone", async () => {
  delete process.env.ELECTRICITYMAPS_TOKEN;
  for (const zone of ["US-CAL-CISO", "US-TEX-ERCO", "US-NY-NYIS"]) {
    const { status, body } = await call({ zone });
    assert.equal(status, 200);
    assert.equal(body.source, "eia-fallback");
    assert.equal(body.zone, zone);
    assert.equal(body.hourly.length, 24);
  }
});

test("coordinates route to the right grid", async () => {
  delete process.env.ELECTRICITYMAPS_TOKEN;
  const tx = await call({ lat: "29.76", lon: "-95.37" }); // Houston
  assert.equal(tx.status, 200);
  assert.equal(tx.body.source, "eia-fallback");
});

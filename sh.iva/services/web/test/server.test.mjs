// node --test sh.iva/services/web/test/server.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { verifyInitData } from "../server.mjs";

const TOKEN = "123456:TEST-token";

function sign(fields, token = TOKEN) {
  const p = new URLSearchParams(fields);
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  p.set("hash", crypto.createHmac("sha256", secret).update(dcs).digest("hex"));
  return p.toString();
}

const now = () => String(Math.floor(Date.now() / 1000));

test("accepts a valid owner", () => {
  const init = sign({ auth_date: now(), query_id: "q1", user: JSON.stringify({ id: 42, first_name: "Макс" }), signature: "abc" });
  const r = verifyInitData(init, TOKEN, ["42"], 86400);
  assert.equal(r.ok, true);
  assert.equal(r.user.id, 42);
});

test("rejects another user", () => {
  const init = sign({ auth_date: now(), user: JSON.stringify({ id: 7 }) });
  assert.equal(verifyInitData(init, TOKEN, ["42"], 86400).reason, "not-allowed");
});

test("rejects a forged hash", () => {
  const init = sign({ auth_date: now(), user: JSON.stringify({ id: 42 }) }, "999:other");
  assert.equal(verifyInitData(init, TOKEN, ["42"], 86400).reason, "bad-hash");
});

test("rejects tampered data", () => {
  const init = sign({ auth_date: now(), user: JSON.stringify({ id: 7 }) }).replace("%3A7", "%3A42");
  assert.equal(verifyInitData(init, TOKEN, ["42"], 86400).ok, false);
});

test("rejects stale initData", () => {
  const init = sign({ auth_date: String(Math.floor(Date.now() / 1000) - 3 * 86400), user: JSON.stringify({ id: 42 }) });
  assert.equal(verifyInitData(init, TOKEN, ["42"], 86400).reason, "expired");
});

test("rejects empty", () => {
  assert.equal(verifyInitData("", TOKEN, ["42"], 86400).ok, false);
  assert.equal(verifyInitData("a=1", "", ["42"], 86400).ok, false);
});

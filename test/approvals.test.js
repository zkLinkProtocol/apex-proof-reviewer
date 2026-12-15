"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { replay } = require("../verify");
const rows = require("../examples/approved-36865-36886.json");

test("22 public approvals bind 40 deposits and 14 transfers to the actual proof inputs", () => {
  const runs = replay(rows);
  const ops = runs.flatMap((r) => r.operations.map((i) => i.op.type));
  assert.equal(runs.length, 22);
  assert.equal(ops.length, 54);
  assert.equal(ops.filter((op) => op === "Deposit").length, 40);
  assert.equal(ops.filter((op) => op === "Transfer").length, 14);
});

test("rejects altered commit, signature, approval event, prove input hash or nonce", () => {
  for (const alter of [
    (r) => (r.request.commitInputs[0] = rows[1].request.commitInputs[0]),
    (r) => (r.reply.sig = rows[1].reply.sig),
    (r) => (r.public.approvalLog.topics[1] = rows[1].reply.digest),
    (r) => (r.public.proveInputHash = rows[1].public.proveInputHash),
    (r) => r.request.nonce++,
  ]) {
    const sample = structuredClone(rows);
    alter(sample[0]);
    assert.throws(() => replay(sample));
  }
});

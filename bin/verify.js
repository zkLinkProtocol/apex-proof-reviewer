"use strict";
const assert = require("node:assert/strict");
const sample = require("../examples/approval-example.json");
const trusted = require("../examples/public-context.json");
const { inspect, verifyReply, domain, types } = require("../src/protocol");

// Replay this historical signature at its capture time. Never pass a message's
// timestamp as the clock to the Kafka worker.
function verify() {
  const { request, reply } = sample;
  const then = Math.floor(Date.parse(trusted.capturedAt) / 1000);
  const b = inspect(request, trusted, then);
  assert.deepEqual(b.value, sample.signedFields);
  assert.deepEqual(b.selected, sample.decoded);
  assert.deepEqual([b.value.parentHash, ...b.hashes], trusted.onchainHashes);
  assert.equal(reply.kind, "APPROVED");
  assert.equal(b.digest, reply.id);
  assert.equal(b.digest, trusted.digest);
  const result = verifyReply(request, reply.body, trusted, then);
  return {
    historicalOnly: true,
    typedData: { domain: domain(trusted), types, primaryType: "ProofApproval", message: b.value },
    operations: b.selected.flatMap((block) =>
      block.operations.map((op) => ({ blockNumber: block.blockNumber, ...op }))
    ),
    reply,
    verified: result,
  };
}
if (require.main === module) console.log(JSON.stringify(verify(), null, 2));
module.exports = { verify };

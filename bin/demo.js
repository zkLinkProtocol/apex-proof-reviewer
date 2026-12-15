"use strict";
const e = require("ethers");
const assert = require("node:assert/strict");
const { request: historical } = require("../examples/approval-example.json");
const { chainId, proxy, submitter } = require("../examples/public-context.json");
const { inspect, verifyReply } = require("../src/protocol");
const { IndependentReviewer, MemoryJournal, mockRecords } = require("../src/independent");
const { reviewerWorker } = require("../src/workers");

// Exercise both business decisions without network access or configured keys.
async function demo(deny = false) {
  const signer = e.Wallet.createRandom();
  const cfg = { chainId, proxy, submitter, approver: signer.address };
  const now = Math.floor(Date.now() / 1000);
  const body = { ...historical, deadline: now + 900 };
  const { digest, selected } = inspect(body, cfg, now);
  const records = mockRecords(
    deny ? { risk: async (item) => ({ record: item.key, decision: "BLOCK" }) } : {}
  );
  const reviewer = new IndependentReviewer(cfg, signer, records, new MemoryJournal());
  let reply;
  const handle = reviewerWorker({
    reviewer,
    clock: () => now,
    publish: (id, kind, body) => {
      reply = { id, kind, body };
    },
  });
  await handle({ id: digest, kind: "REQUEST", body });
  assert.equal(reply.kind, deny ? "DENIED" : "APPROVED");
  if (deny) assert(!Object.hasOwn(reply.body, "sig"));
  else verifyReply(body, reply.body, cfg, now);
  return {
    demoOnly: true,
    temporaryApprover: cfg.approver,
    blocks: selected.map((b) => ({ height: b.blockNumber, operations: b.counts })),
    reply,
  };
}
if (require.main === module)
  demo(process.argv.includes("--deny")).then((result) => console.log(JSON.stringify(result, null, 2)));
module.exports = { demo };

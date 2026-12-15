"use strict";
const e = require("ethers");
const assert = require("node:assert/strict");
const { domain, types, inspect, packSig, verifyReply } = require("./protocol");

// These are the only two substitutions for partner systems. Neither grants
// permission for an unknown operation, callback, or unverified exception.
function mockRecords(overrides = {}) {
  return {
    async apex(item) {
      return { matched: true, record: item.key, source: "MOCK_APEX_DB" };
    },
    async risk(item) {
      return { decision: "ALLOW", record: item.key, source: "MOCK_RISK_DB" };
    },
    ...overrides,
  };
}
async function review(batch, records) {
  const checklist = [];
  for (const b of batch.selected) {
    for (const op of b.operations) {
      assert(!op.reviewFlags.length, "manual review required " + op.reviewFlags.join(","));
      const key = [b.blockNumber, op.index, e.keccak256(op.rawPubData)].join("/");
      const item = Object.freeze({
        key,
        blockNumber: b.blockNumber,
        storedBlockHash: b.storedBlockHash,
        op: Object.freeze(op),
      });
      const order = await records.apex(item);
      assert(order && order.matched === true && order.record === key, "missing or inconsistent order");
      const risk = await records.risk(item);
      assert(risk && risk.decision === "ALLOW" && risk.record === key, "risk denied");
      checklist.push({ key, type: op.type, apex: order.source, risk: risk.source });
    }
  }
  return checklist;
}
// No provider or RPC input. The wallet is supplied by the independent service.
class IndependentReviewer {
  constructor(config, signer, records, journal) {
    assert.equal(config.chainId, 421614, "testnet signing only");
    this.config = Object.freeze({ ...config });
    this.signer = signer;
    this.records = records;
    this.journal = journal;
    assert(this.signer.address === e.getAddress(config.approver));
    assert(this.signer.address !== e.getAddress(config.submitter), "independent roles required");
  }
  async approve(req, now, expectedId) {
    const b = inspect(req, this.config, now);
    if (expectedId !== undefined) assert.equal(b.digest, expectedId, "incorrect request key");
    const slot = [
      this.config.chainId,
      this.config.proxy,
      this.config.approver,
      req.epoch,
      req.nonce,
    ].join("-");
    const cached = this.journal.get(slot);
    if (cached && cached.deadline > now) {
      assert.equal(b.digest, cached.reply.digest, "conflicting approval for active nonce");
      verifyReply(req, cached.reply, this.config, now);
      return cached;
    }
    // This service runs with a single Kafka partition and one signing process.
    assert(!this.busy, "concurrent signing request");
    this.busy = true;
    try {
      const checks = await review(b, this.records);
      const sig = await this.signer.signTypedData(domain(this.config), types, b.value);
      const entry = {
        deadline: req.deadline,
        first: b.value.firstBlock,
        last: b.value.lastBlock,
        checks,
        reply: { digest: b.digest, sig: packSig(req.deadline, sig) },
      };
      verifyReply(req, entry.reply, this.config, now);
      return this.journal.reserve(slot, entry, now);
    } finally {
      this.busy = false;
    }
  }
}
class MemoryJournal extends Map {
  reserve(k, v, now) {
    const old = this.get(k);
    if (old && old.deadline > now) {
      assert.equal(old.reply.digest, v.reply.digest, "competing approval");
      return old;
    }
    this.set(k, v);
    return v;
  }
}
module.exports = { IndependentReviewer, mockRecords, MemoryJournal, review };

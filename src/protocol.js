"use strict";
const assert = require("node:assert/strict");
const e = require("ethers");
const { decodeCommit } = require("./decoder/commit");
const coder = e.AbiCoder.defaultAbiCoder();
const STORED = "(uint32,uint64,bytes32,uint256,bytes32,bytes32,(uint8,bytes32)[])";
const PROOF = "(uint256[],uint256[],uint256[],uint8[],uint256[16])";
const oldABI = new e.Interface(["function proveBlocks(" + STORED + "[]," + PROOF + ")"]);
const fields = {
  zkChainId: "uint8",
  firstBlock: "uint32",
  lastBlock: "uint32",
  parentHash: "bytes32",
  blocksHash: "bytes32",
  proofHash: "bytes32",
  submitter: "address",
  epoch: "uint64",
  nonce: "uint64",
  deadline: "uint64",
};
const types = { ProofApproval: Object.entries(fields).map(([name, type]) => ({ name, type })) };
const domain = (cfg) => ({
  name: "ApeX Proof Approval",
  version: "1",
  chainId: cfg.chainId,
  verifyingContract: cfg.proxy,
});
const hash = (type, data) => e.keccak256(coder.encode([type], [data]));
const blockHash = (b) => hash(STORED, b);
const mask = (1n << 253n) - 1n;
const maps = {
  42161: { 3: 56, 4: 1, 9: 42161, 11: 8453, 12: 5000 },
  421614: { 3: 97, 4: 11155111, 9: 421614, 11: 84532, 12: 5003 },
};
function checkKeys(x, keys) {
  assert(x && typeof x === "object" && !Array.isArray(x), "object expected");
  assert.deepEqual(Object.keys(x).sort(), keys.split(" ").sort(), "unexpected fields");
}
function legacy(input) {
  assert(
    typeof input === "string" && e.isHexString(input) && input.length < 1900000,
    "invalid proof bytes"
  );
  const [blocks, proof] = oldABI.decodeFunctionData("proveBlocks", input);
  assert.equal(
    oldABI.encodeFunctionData("proveBlocks", [blocks, proof]),
    input.toLowerCase(),
    "noncanonical proof"
  );
  assert(
    blocks.length &&
      blocks[0][0] > 0n &&
      proof[2].length === blocks.length &&
      proof[3].length === blocks.length,
    "proof cardinality"
  );
  assert(proof[0].length && proof[1].length, "empty proof");
  for (let i = 0; i < blocks.length; i++) {
    assert.equal(blocks[i][0], blocks[0][0] + BigInt(i), "block order");
    assert.equal(proof[2][i], BigInt(blocks[i][5]) & mask, "proof commitment");
  }
  return { blocks, proof, first: Number(blocks[0][0]), last: Number(blocks.at(-1)[0]) };
}
function inspect(req, cfg, now) {
  // The request carries no authoritative hash, decoded transaction or destination.
  checkKeys(req, "version chainId proxy submitter epoch nonce deadline commitInputs proofInput");
  assert.equal(req.version, 1);
  assert.equal(req.chainId, cfg.chainId, "wrong chain");
  assert.equal(e.getAddress(req.proxy), e.getAddress(cfg.proxy), "wrong proxy");
  assert.equal(e.getAddress(req.submitter), e.getAddress(cfg.submitter), "wrong submitter");
  assert(maps[cfg.chainId], "unsupported source chain");
  for (const k of ["nonce", "epoch", "deadline"])
    assert(Number.isSafeInteger(req[k]) && req[k] >= 0, "invalid " + k);
  assert(req.epoch > 0 && req.deadline > now && req.deadline <= now + 3600, "approval expiry");
  assert(Array.isArray(req.commitInputs) && req.commitInputs.length > 0, "no commit");
  const { blocks, proof, first, last } = legacy(req.proofInput);
  let prior,
    priorNumber,
    parent,
    covered = first - 1;
  const selected = [];
  for (const input of req.commitInputs) {
    assert(
      typeof input === "string" && e.isHexString(input) && input.length < 1900000,
      "invalid commit bytes"
    );
    const d = decodeCommit(input);
    if (prior !== undefined) {
      assert.equal(d.parent.blockNumber, priorNumber, "missing or overlapping commit");
      assert.equal(d.parent.storedBlockHash, prior, "bad parent link");
    }
    assert(d.first <= last && d.last >= first, "unrelated commit");
    prior = d.parent.storedBlockHash;
    for (const b of d.blocks) {
      if (b.blockNumber === first) parent = prior;
      prior = b.storedBlockHash;
      priorNumber = b.blockNumber;
      if (b.blockNumber < first || b.blockNumber > last) continue;
      assert.equal(b.blockNumber, ++covered, "noncontiguous coverage");
      assert.equal(b.storedBlockHash, blockHash(blocks[selected.length]), "commit / prove mismatch");
      for (const op of b.operations) if (op.onchain) op.evmChainId = maps[cfg.chainId][op.zkChainId];
      selected.push(b);
    }
  }
  assert(covered === last && parent && selected.length === blocks.length, "incomplete coverage");
  const hashes = selected.map((b) => b.storedBlockHash);
  const value = {
    zkChainId: 9,
    firstBlock: first,
    lastBlock: last,
    parentHash: parent,
    blocksHash: hash("bytes32[]", hashes),
    proofHash: hash(PROOF, proof),
    submitter: e.getAddress(cfg.submitter),
    epoch: req.epoch,
    nonce: req.nonce,
    deadline: req.deadline,
  };
  const digest = e.TypedDataEncoder.hash(domain(cfg), types, value);
  return { value, digest, hashes, selected, blocks, proof };
}
function packSig(deadline, signature) {
  assert(e.isHexString(signature, 65), "bad signature length");
  return e.concat([e.toBeHex(deadline, 8), signature]);
}
function verifyReply(req, reply, cfg, now) {
  checkKeys(reply, "digest sig");
  const batch = inspect(req, cfg, now);
  assert.equal(batch.digest, reply.digest, "reply for different batch");
  assert(e.isHexString(reply.sig, 73), "invalid sig length");
  assert.equal(BigInt(e.dataSlice(reply.sig, 0, 8)), BigInt(req.deadline), "wrong deadline");
  assert.equal(
    e.verifyTypedData(domain(cfg), types, batch.value, e.dataSlice(reply.sig, 8)),
    e.getAddress(cfg.approver),
    "wrong approver"
  );
  return { digest: batch.digest, signer: e.getAddress(cfg.approver) };
}
module.exports = {
  packSig,
  oldABI,
  domain,
  types,
  inspect,
  legacy,
  verifyReply,
  hash,
  blockHash,
  STORED,
  PROOF,
  checkKeys,
};

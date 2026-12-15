"use strict";
const assert = require("node:assert/strict");
const e = require("ethers");
const path = require("node:path");
const { checkKeys } = require("./protocol");

// The mock signer may only process requests for the agreed testnet deployment.
function validate(config) {
  checkKeys(config, "cfg peers topic run broker stateDir");
  const { cfg, peers, topic, run, broker, stateDir } = config;
  checkKeys(cfg, "chainId proxy submitter approver");
  checkKeys(peers, "zklink reviewer");
  assert.equal(cfg.chainId, 421614);
  assert.equal(e.getAddress(cfg.proxy), "0x0849E9861E506D6295B4c6A2e5a9A35435989721");
  assert.equal(e.getAddress(cfg.submitter), "0x526212fBD41080B455aE81014B5B6bF859c30094");
  const distinct = [
    cfg.proxy,
    cfg.submitter,
    cfg.approver,
    peers.zklink,
    peers.reviewer,
    e.ZeroAddress,
  ].map((a) => e.getAddress(a));
  assert.equal(new Set(distinct).size, distinct.length, "use separate identities");
  assert(/^apex-test-proof-approval-[A-Za-z0-9-]{1,80}$/.test(topic));
  assert(/^[A-Za-z0-9-]{8,50}$/.test(run));
  assert(/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(broker) && Number(broker.split(":")[1]) <= 65535);
  assert(path.isAbsolute(stateDir));
  return config;
}
module.exports = { validate };

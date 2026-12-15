"use strict";
const fs = require("node:fs");
const e = require("ethers");
const assert = require("node:assert/strict");
const { validate } = require("../src/config");
const { FileJournal } = require("../src/journal");
const { IndependentReviewer, mockRecords } = require("../src/independent");
const { connect } = require("../src/transport");

function wallet(fd, expected) {
  const bytes = fs.readFileSync(fd);
  try {
    const w = new e.Wallet("0x" + bytes.toString("utf8").trim().replace(/^0x/, ""));
    assert.equal(w.address, e.getAddress(expected));
    return w;
  } finally {
    bytes.fill(0);
  }
}

async function main() {
  if (process.env.APEX_TEST_MOCK !== "1" || process.argv.length !== 3) {
    console.error(
      "Usage: APEX_TEST_MOCK=1 node bin/reviewer.js /path/to/config.json (transport FD 3, approval FD 4)"
    );
    process.exitCode = 1;
    return;
  }
  const config = validate(JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
  const transport = wallet(3, config.peers.reviewer);
  const approver = wallet(4, config.cfg.approver);
  const reviewer = new IndependentReviewer(
    config.cfg,
    approver,
    mockRecords(),
    new FileJournal(config.stateDir)
  );
  const service = await connect(config, reviewer, transport);
  async function stop() {
    await service.close();
    process.exit(0);
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  console.log("Testnet mock reviewer ready", service.groupId);
}
main().catch(() => {
  console.error("Reviewer startup failed. Check config, key descriptors, private journal and Kafka.");
  process.exitCode = 1;
});

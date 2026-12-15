"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  path = require("node:path");
const e = require("ethers");
const { verify } = require("../bin/verify");
const { demo } = require("../bin/demo");
const { ABI } = require("../src/decoder/commit");
const { inspect, oldABI, verifyReply } = require("../src/protocol");
const { FileJournal } = require("../src/journal");
const { IndependentReviewer, mockRecords, MemoryJournal, review } = require("../src/independent");
const { validate } = require("../src/config");
const { messageHandler, readRequest } = require("../src/transport");
const { request: sample } = require("../examples/approval-example.json");
const approver = e.Wallet.createRandom(),
  zklink = e.Wallet.createRandom(),
  wallet = e.Wallet.createRandom();
const config = require("../examples/config.example.json");
config.cfg.approver = approver.address;
config.peers = { zklink: zklink.address, reviewer: wallet.address };
const { cfg, topic, run } = validate(config);
const now = 1000,
  body = { ...sample, deadline: 1900 };
const batch = inspect(body, cfg, now);
const service = (overrides = {}, journal = new MemoryJournal()) =>
  new IndependentReviewer(cfg, approver, mockRecords(overrides), journal);
const digest = (s) => e.getBytes(e.keccak256(e.toUtf8Bytes(s)));

async function request(fields = {}, signer = zklink) {
  const inner = { v: 2, topic, run, kind: "REQUEST", id: batch.digest, body, ...fields };
  const payload = JSON.stringify(inner);
  const signature = await signer.signMessage(digest(payload));
  return {
    topic,
    partition: 0,
    message: {
      offset: "16",
      key: Buffer.from(inner.id),
      value: Buffer.from(JSON.stringify({ payload, signature })),
    },
  };
}

function harness(reviewer, failSend = false) {
  const events = [];
  const handle = messageHandler({
    config,
    reviewer,
    wallet,
    clock: () => now,
    producer: {
      send: async ({ topic: dst, acks, messages }) => {
        assert.equal(dst, topic);
        assert.equal(acks, -1);
        if (failSend) throw Error("broker unavailable");
        const outer = JSON.parse(messages[0].value);
        assert.equal(e.verifyMessage(digest(outer.payload), outer.signature), wallet.address);
        const inner = JSON.parse(outer.payload);
        assert.equal(messages[0].key, inner.id);
        events.push(inner);
      },
    },
    consumer: {
      commitOffsets: async (offsets) => {
        assert.deepEqual(offsets, [{ topic, partition: 0, offset: "17" }]);
        events.push("ACK");
      },
    },
  });
  return { events, handle };
}

test("historical sample matches public hashes, typed data and signature", () => {
  const { operations, verified } = verify();
  assert.equal(operations.length, 1);
  assert.equal(operations[0].type, "Withdraw");
  assert.equal(operations[0].evmChainId, 421614);
  assert.equal(verified.digest, require("../examples/public-context.json").digest);
});

test("fresh mock approval and risk denial run offline", async () => {
  assert.equal((await demo()).reply.kind, "APPROVED");
  assert.equal((await demo(true)).reply.kind, "DENIED");
});

test("invalid domain, malformed ABI, missing and duplicate commits fail", () => {
  for (const changes of [
    { chainId: 42161 },
    { proxy: e.ZeroAddress },
    { submitter: wallet.address },
    { deadline: now },
    { deadline: now + 3601 },
    { epoch: 0 },
    { nonce: -1 },
    { commitInputs: [] },
    { commitInputs: [...body.commitInputs, ...body.commitInputs] },
    { operations: [] },
    { proofInput: body.proofInput + "00" },
  ])
    assert.throws(() => inspect({ ...body, ...changes }, cfg, now));
});

test("a changed withdrawal amount does not match the block in the proof", () => {
  const [parent, blocks] = ABI.decodeFunctionData("commitBlocks", body.commitInputs[0]).toArray(true);
  const bytes = e.getBytes(blocks[0][1]);
  bytes[24] ^= 1;
  blocks[0][1] = e.hexlify(bytes);
  const modified = ABI.encodeFunctionData("commitBlocks", [parent, blocks]);
  assert.throws(() => inspect({ ...body, commitInputs: [modified] }, cfg, now), /mismatch/);
});

test("the proof and nonce are bound to the signature", async () => {
  const { reply } = await service().approve(body, now);
  const [blocks, p] = oldABI.decodeFunctionData("proveBlocks", body.proofInput).toArray(true);
  p[1][0] ^= 1n;
  const proofInput = oldABI.encodeFunctionData("proveBlocks", [blocks, p]);
  assert.throws(() => verifyReply({ ...body, proofInput }, reply, cfg, now), /different batch/);
  assert.throws(() => verifyReply({ ...body, nonce: 1 }, reply, cfg, now), /different batch/);
  assert.throws(() => verifyReply(body, { ...reply, sig: "0x" }, cfg, now));
  assert.throws(() => verifyReply(body, reply, cfg, body.deadline));
  assert.throws(() => verifyReply(body, reply, { ...cfg, approver: wallet.address }, now));
});

test("approve after both checks, sign the message separately, then commit the offset", async () => {
  const ids = [];
  const { events, handle } = harness(
    service({
      apex: async (item) => {
        ids.push(item.key);
        return { record: item.key, matched: true, source: "A" };
      },
      risk: async (item) => {
        ids.push(item.key);
        return { record: item.key, decision: "ALLOW", source: "B" };
      },
    })
  );
  await handle(await request());
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(events[0].kind, "APPROVED");
  assert.equal(events[1], "ACK");
  assert.equal(events[0].id, batch.digest);
  assert.equal(e.dataLength(events[0].body.sig), 73);
  assert.equal(verifyReply(body, events[0].body, cfg, now).signer, approver.address);
});

test("unavailable or mismatched business records and risk decisions never yield a signature", async () => {
  for (const records of [
    { apex: async () => null },
    { apex: async () => ({ matched: true, record: "wrong" }) },
    {
      risk: async () => {
        throw Error("offline");
      },
    },
    { risk: async (item) => ({ decision: "BLOCK", record: item.key }) },
  ]) {
    const { events, handle } = harness(service(records));
    await handle(await request());
    assert.equal(events[0].kind, "DENIED");
    assert(!Object.hasOwn(events[0].body, "sig"));
    assert.equal(events[1], "ACK");
  }
  const flagged = { selected: [{ operations: [{ reviewFlags: ["manual"] }] }] };
  await assert.rejects(() => review(flagged, mockRecords()), /manual/);
});

test("wrong request key is denied and untrusted traffic is ignored", async () => {
  const { events, handle } = harness(service());
  await handle(await request({ id: e.ZeroHash }));
  assert.equal(events[0].kind, "DENIED");
  for (const msg of [
    await request({ run: "different-run" }),
    await request({ kind: "APPROVED" }),
    await request({ topic: "other" }),
  ]) {
    assert.equal(readRequest(msg.message, config), null);
  }
  const forged = await request({}, wallet);
  assert.throws(() => readRequest(forged.message, config), /untrusted/);
  const modified = await request();
  modified.message.value = Buffer.from(
    modified.message.value.toString().replace('"payload":', '"bad":')
  );
  assert.throws(() => readRequest(modified.message, config));
});

test("a failed broker send leaves the offset open and retry uses a durable approval", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-reviewer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = () => service({}, new FileJournal(dir));
  const first = harness(make(), true);
  await assert.rejects(async () => first.handle(await request()), /broker unavailable/);
  assert.deepEqual(first.events, []);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8"));
  const second = harness(make());
  await second.handle(await request());
  assert.deepEqual(second.events[0].body, stored.reply);
  await assert.rejects(() => make().approve({ ...body, deadline: 2000 }, now), /conflicting/);
  const later = await make().approve({ ...body, deadline: 2900 }, 1902);
  assert.notEqual(later.reply.sig, stored.reply.sig);
});

test("mock service rejects shared identities, production chain and arbitrary topics", () => {
  for (const changes of [
    { cfg: { ...cfg, chainId: 42161 } },
    { cfg: { ...cfg, approver: cfg.submitter } },
    { topic: "existing-queue" },
    { broker: "remote:9092" },
    { run: "123" },
  ]) {
    assert.throws(() => validate({ ...config, ...changes }));
  }
  assert.throws(
    () =>
      new IndependentReviewer({ ...cfg, chainId: 42161 }, approver, mockRecords(), new MemoryJournal())
  );
});

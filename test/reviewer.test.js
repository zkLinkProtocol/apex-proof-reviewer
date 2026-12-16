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
const { createCallback } = require("../src/callback");
const { messageHandler, readRequest } = require("../src/transport");
const { request: sample } = require("../examples/approval-example.json");
const approver = e.Wallet.createRandom();
const other = e.Wallet.createRandom();
const config = require("../examples/config.example.json");
config.cfg.approver = approver.address;
const { cfg, topic, run } = validate(config);
const now = 1000,
  body = { ...sample, deadline: 1900 };
const batch = inspect(body, cfg, now);
const service = (overrides = {}, journal = new MemoryJournal()) =>
  new IndependentReviewer(cfg, approver, mockRecords(overrides), journal);

function request(fields = {}) {
  const item = { v: 3, topic, run, kind: "REQUEST", id: batch.digest, body, ...fields };
  return {
    topic,
    partition: 0,
    message: { offset: "16", key: Buffer.from(item.id), value: Buffer.from(JSON.stringify(item)) },
  };
}

function harness(reviewer, failSend = false) {
  const events = [];
  const handle = messageHandler({
    config,
    reviewer,
    clock: () => now,
    producer: {
      send: async ({ topic: dst, acks, messages }) => {
        assert.equal(dst, topic);
        assert.equal(acks, -1);
        if (failSend) throw Error("broker unavailable");
        const inner = JSON.parse(messages[0].value);
        assert.deepEqual(Object.keys(inner).sort(), ["body", "id", "kind", "run", "topic", "v"]);
        assert.equal(inner.v, 3);
        assert.equal(inner.topic, topic);
        assert.equal(inner.run, run);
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
    { submitter: other.address },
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
  assert.throws(() => verifyReply(body, reply, { ...cfg, approver: other.address }, now));
});

test("v3 reply has only the approval signature and is published before ack", async () => {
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
  await handle(request());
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
    await handle(request());
    assert.equal(events[0].kind, "DENIED");
    assert(!Object.hasOwn(events[0].body, "sig"));
    assert.equal(events[1], "ACK");
  }
  const flagged = { selected: [{ operations: [{ reviewFlags: ["manual"] }] }] };
  await assert.rejects(() => review(flagged, mockRecords()), /manual/);
});

test("digest mismatches are denied and misrouted messages never reach the signer", async () => {
  const { events, handle } = harness(service());
  await handle(request({ id: e.ZeroHash }));
  assert.equal(events[0].kind, "DENIED");
  for (const msg of [
    request({ run: "different-run" }),
    request({ kind: "APPROVED" }),
    request({ topic: "other" }),
  ]) {
    assert.equal(readRequest(msg.message, config), null);
  }
  assert.equal(readRequest(request({ v: 2 }).message, config), null);
  const mismatch = request();
  mismatch.message.key = Buffer.from(e.ZeroHash);
  assert.throws(() => readRequest(mismatch.message, config), /wrong message key/);
  const wrapped = request();
  wrapped.message.value = Buffer.from(JSON.stringify({payload:"{}",signature:"0x"}));
  assert.throws(() => readRequest(wrapped.message, config));
  assert.throws(() => readRequest(request({ extra: true }).message, config));
  assert.equal(events.length, 2);
});

test("a failed broker send leaves the offset open and retry uses a durable approval", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-reviewer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = () => service({}, new FileJournal(dir));
  const first = harness(make(), true);
  await assert.rejects(async () => first.handle(request()), /broker unavailable/);
  assert.deepEqual(first.events, []);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8"));
  const second = harness(make());
  await second.handle(request());
  assert.deepEqual(second.events[0].body, stored.reply);
  await assert.rejects(() => make().approve({ ...body, deadline: 2000 }, now), /conflicting/);
  const later = await make().approve({ ...body, deadline: 2900 }, 1902);
  assert.notEqual(later.reply.sig, stored.reply.sig);
});

test("catch-up skips expired requests without signing or denying and handles the next live one", async () => {
  const seen = [];
  const verifier = service();
  const { events, handle } = harness({
    approve: (...args) => {
      seen.push(args[2]);
      return verifier.approve(...args);
    },
  });
  for (const deadline of [now - 1, now]) {
    const expired = { ...body, deadline };
    await handle(request({ id: inspect(expired, cfg, now - 2).digest, body: expired }));
  }
  assert.deepEqual(events, ["ACK", "ACK"]);
  assert.deepEqual(seen, []);
  await handle(request());
  assert.deepEqual(seen, [batch.digest]);
  assert.equal(events[2].kind, "APPROVED");
  assert.equal(events[3], "ACK");
});

test("mock service rejects shared identities, production chain and arbitrary topics", () => {
  for (const changes of [
    { peers: {} },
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

const remote = {
  ...config,
  broker: "apex-test-kafka-0123456789abcdef.elb.ap-southeast-1.amazonaws.com:9092",
  rpcUrl: "https://d0123456789abc.cloudfront.net/rpc",
};
test("external Kafka requires HTTPS and a separate RPC credential, with no direct write fallback", () => {
  validate(remote);
  assert.throws(() => validate({ ...config, broker: remote.broker }));
  assert.throws(() => validate({ ...remote, broker: "other:9092" }));
  for (const rpcUrl of ["", "http://d0123456789abc.cloudfront.net/rpc", remote.rpcUrl+"?t=1",
    remote.rpcUrl+"/extra", "https://bad.invalid/rpc", "https://user@d0123456789abc.cloudfront.net/rpc"])
    assert.throws(() => validate({ ...remote, rpcUrl }));
  assert.throws(() => createCallback(remote, ""));
  assert.throws(() => messageHandler({config:remote}));
});

test("HTTPS approves or denies before committing, and a failed POST reuses its signed receipt", async () => {
  const events = [];
  const frames = [];
  const callback = createCallback(remote, "Bearer test-only\n", async (url, options) => {
    assert.equal(url, remote.rpcUrl + "/proof-approval");
    assert.equal(options.redirect, "error");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.authorization, "Bearer test-only");
    assert(!options.body.includes("test-only"));
    const rpc = JSON.parse(options.body);
    const [frame] = rpc.params;
    assert.deepEqual(rpc,{jsonrpc:"2.0",method:"submitProofApproval",params:[frame],id:frame.id});
    frames.push(frame);
    events.push(frame.kind);
    if (frames.length === 1) return {status:503};
    return {status:200,json:async()=>({jsonrpc:"2.0",id:frame.id,result:{status:"published",digest:frame.id}})};
  });
  const handle = messageHandler({
    config:remote, clock:()=>now, reviewer:service(), callback,
    consumer:{commitOffsets:async()=>events.push("ACK")},
  });
  await assert.rejects(handle(request()), /503/);
  await handle(request());
  assert.deepEqual(frames[0],frames[1]);
  assert.equal(verifyReply(body,frames[1].body,cfg,now).signer,approver.address);
  await handle(request({id:e.ZeroHash}));
  assert.deepEqual(frames[2].body,{reason:"INDEPENDENT_CHECK_FAILED"});
  assert.deepEqual(events,["APPROVED","APPROVED","ACK","DENIED","ACK"]);
});

test("wrong credentials, wrong digest and RPC errors do not advance the consumer", async () => {
  for (const response of [
    {status:401},
    {status:200,json:async()=>({jsonrpc:"2.0",id:batch.digest,error:{code:-32602}})},
    {status:200,json:async()=>({jsonrpc:"2.0",id:batch.digest,result:{status:"published",digest:e.ZeroHash}})},
  ]) {
    const callback = createCallback(remote,"test-only",async()=>response);
    let advanced = false;
    const handle = messageHandler({
      config:remote, reviewer:service(), clock:()=>now, callback,
      consumer:{commitOffsets:async()=>{advanced=true;}},
    });
    await assert.rejects(handle(request()), /callback/);
    assert.equal(advanced,false);
  }
});

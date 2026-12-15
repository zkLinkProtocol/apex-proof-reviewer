"use strict";

const assert = require("node:assert/strict");
const e = require("ethers");
const { Kafka, logLevel } = require("kafkajs");
const { checkKeys } = require("./protocol");
const { reviewerWorker } = require("./workers");

const maxBytes = 930000;
const messageDigest = (payload) => e.getBytes(e.keccak256(e.toUtf8Bytes(payload)));

function readRequest(message, { topic, run, peers }) {
  assert(message.value && message.value.length <= maxBytes, "record too large");
  const outer = JSON.parse(message.value.toString("utf8"));
  checkKeys(outer, "payload signature");
  const inner = JSON.parse(outer.payload);
  checkKeys(inner, "v topic run id kind body");
  if (inner.kind !== "REQUEST" || inner.v !== 2 || inner.topic !== topic || inner.run !== run)
    return null;
  assert(e.isHexString(inner.id, 32) && inner.id === message.key?.toString(), "wrong message key");
  assert.equal(
    e.verifyMessage(messageDigest(outer.payload), outer.signature),
    e.getAddress(peers.zklink),
    "untrusted publisher"
  );
  return inner;
}

async function wrapReply({ topic, run }, wallet, id, kind, body) {
  assert(kind === "APPROVED" || kind === "DENIED");
  checkKeys(body, kind === "APPROVED" ? "digest sig" : "reason");
  assert(e.isHexString(id, 32));
  if (kind === "APPROVED") assert(body.digest === id && e.isHexString(body.sig, 73));
  const payload = JSON.stringify({ v: 2, topic, run, id, kind, body });
  const signature = await wallet.signMessage(messageDigest(payload));
  const value = JSON.stringify({ payload, signature });
  assert(Buffer.byteLength(value) <= maxBytes);
  return { key: id, value };
}

// KafkaJS processes a partition serially. We consume only the dedicated topic,
// ignore our own replies, and ack a valid request only after its reply is durable.
function messageHandler({ config, reviewer, wallet, clock, producer, consumer }) {
  const { topic } = config;
  const publish = async (id, kind, body) => {
    const record = await wrapReply(config, wallet, id, kind, body);
    await producer.send({ topic, acks: -1, messages: [record] });
  };
  const handle = reviewerWorker({ reviewer, clock, publish });
  return async ({ topic: source, partition, message }) => {
    assert.equal(source, topic);
    let request;
    try {
      request = readRequest(message, config);
    } catch (_) {
      console.warn("Discarded malformed or unauthenticated Kafka record", partition, message.offset);
    }
    if (request) await handle(request);
    await consumer.commitOffsets([
      { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
    ]);
  };
}

async function connect(config, reviewer, wallet) {
  const { topic, run, broker } = config;
  const kafka = new Kafka({
    brokers: [broker],
    clientId: "apex-proof-reviewer",
    logLevel: logLevel.NOTHING,
    retry: { retries: 3 },
    connectionTimeout: 7000,
    requestTimeout: 15000,
  });
  const groupId = topic + "-" + run + "-reviewer";
  const producer = kafka.producer({ allowAutoTopicCreation: false, maxInFlightRequests: 1 });
  const consumer = kafka.consumer({
    groupId,
    allowAutoTopicCreation: false,
    sessionTimeout: 30000,
    heartbeatInterval: 2000,
  });
  const close = async () => {
    await consumer.disconnect();
    await producer.disconnect();
  };
  try {
    await producer.connect();
    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: true });
    consumer.on(consumer.events.CRASH, () => {
      console.error("Kafka consumer stopped");
      process.exit(1);
    });
    const eachMessage = messageHandler({
      config,
      reviewer,
      wallet,
      clock: () => Math.floor(Date.now() / 1000),
      producer,
      consumer,
    });
    await consumer.run({ autoCommit: false, partitionsConsumedConcurrently: 1, eachMessage });
    return { groupId, close };
  } catch (err) {
    await close();
    throw err;
  }
}
module.exports = { readRequest, wrapReply, messageHandler, connect };

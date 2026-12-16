"use strict";

const assert = require("node:assert/strict");
const e = require("ethers");
const { Kafka, logLevel } = require("kafkajs");
const { checkKeys } = require("./protocol");
const { reviewerWorker } = require("./workers");

const maxBytes = 930000;

// Kafka access is controlled by the broker. The business approval stays in body.sig.
function readRequest(message, { topic, run }) {
  assert(message.value && message.value.length <= maxBytes, "record too large");
  const item = JSON.parse(message.value.toString("utf8"));
  checkKeys(item, "v topic run id kind body");
  if (item.v !== 3 || item.topic !== topic || item.run !== run || item.kind !== "REQUEST")
    return null;
  assert(e.isHexString(item.id, 32) && item.id === message.key?.toString(), "wrong message key");
  return item;
}

function wrapReply({ topic, run }, id, kind, body) {
  assert(kind === "APPROVED" || kind === "DENIED");
  checkKeys(body, kind === "APPROVED" ? "digest sig" : "reason");
  assert(e.isHexString(id, 32));
  if (kind === "APPROVED") assert(body.digest === id && e.isHexString(body.sig, 73));
  const value = JSON.stringify({ v: 3, topic, run, id, kind, body });
  assert(Buffer.byteLength(value) <= maxBytes);
  return { key: id, value };
}

// KafkaJS processes a partition serially. We consume only the dedicated topic,
// ignore our own replies, and ack a valid request only after its reply is durable.
function messageHandler({ config, reviewer, clock, producer, consumer, callback }) {
  const { topic } = config;
  assert.equal(typeof callback === "function", Boolean(config.rpcUrl), "callback configuration mismatch");
  const publish = async (id, kind, body) => {
    const record = wrapReply(config, id, kind, body);
    if (callback) return callback(JSON.parse(record.value));
    await producer.send({ topic, acks: -1, messages: [record] });
  };
  const handle = reviewerWorker({ reviewer, clock, publish });
  return async ({ topic: source, partition, message }) => {
    assert.equal(source, topic);
    let request;
    try {
      request = readRequest(message, config);
    } catch (_) {
      console.warn("Discarded malformed Kafka record", partition, message.offset);
    }
    if (request) {
      // Catch-up can encounter many retries for expired approvals. The gateway
      // no longer accepts those IDs, so acknowledge them without posting DENIED.
      const deadline = request.body?.deadline;
      const expired = Number.isSafeInteger(deadline) && deadline >= 0 && deadline <= (await clock());
      if (!expired) await handle(request);
    }
    await consumer.commitOffsets([
      { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
    ]);
  };
}

async function connect(config, reviewer, callback) {
  const { topic, run, broker } = config;
  assert.equal(typeof callback === "function", Boolean(config.rpcUrl), "callback configuration mismatch");
  const kafka = new Kafka({
    brokers: [broker],
    clientId: "apex-proof-reviewer",
    logLevel: logLevel.NOTHING,
    retry: { retries: 3 },
    connectionTimeout: 7000,
    requestTimeout: 15000,
  });
  const groupId = topic + "-" + run + "-reviewer";
  const producer = callback ? null : kafka.producer({ allowAutoTopicCreation: false, maxInFlightRequests: 1 });
  const consumer = kafka.consumer({
    groupId,
    allowAutoTopicCreation: false,
    sessionTimeout: 30000,
    heartbeatInterval: 2000,
  });
  const close = async () => {
    await consumer.disconnect();
    await producer?.disconnect();
  };
  try {
    await producer?.connect();
    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: true });
    consumer.on(consumer.events.CRASH, () => {
      console.error("Kafka consumer stopped");
      process.exit(1);
    });
    const eachMessage = messageHandler({
      config,
      reviewer,
      clock: () => Math.floor(Date.now() / 1000),
      producer,
      consumer,
      callback,
    });
    await consumer.run({ autoCommit: false, partitionsConsumedConcurrently: 1, eachMessage });
    return { groupId, close };
  } catch (err) {
    await close();
    throw err;
  }
}
module.exports = { readRequest, wrapReply, messageHandler, connect };

"use strict";
const { checkKeys } = require("./protocol");

// A failed review produces a denial. A failed Kafka send must propagate so
// the request offset remains uncommitted and the same approval can be replayed.
function reviewerWorker({ reviewer, clock, publish }) {
  return async ({ kind, id, body }) => {
    if (kind !== "REQUEST") return;
    let entry;
    try {
      entry = await reviewer.approve(body, await clock(), id);
      checkKeys(entry.reply, "digest sig");
      if (entry.deadline <= (await clock())) throw new Error("expired during review");
    } catch (_) {
      return publish(id, "DENIED", { reason: "INDEPENDENT_CHECK_FAILED" });
    }
    await publish(id, "APPROVED", entry.reply);
  };
}
module.exports = { reviewerWorker };

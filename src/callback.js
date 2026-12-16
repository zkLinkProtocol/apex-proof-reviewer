"use strict";
const assert = require("node:assert/strict");

// The operator supplies the same private bearer credential used for QA deposits.
// Never put it in the Kafka record, process arguments, JSON config or logs.
function createCallback(config, credential, post = globalThis.fetch) {
  const { rpcUrl } = require("./config").validate(config);
  assert(rpcUrl && typeof post === "function", "missing test RPC configuration");
  const token = credential.trim().replace(/^Bearer +/i, "");
  if (!token || /\s/.test(token)) throw new Error("invalid RPC credential");
  return async (frame) => {
    const response = await post(rpcUrl + "/proof-approval", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json", authorization: "Bearer " + token },
      body: JSON.stringify({ jsonrpc: "2.0", method: "submitProofApproval", id: frame.id, params: [frame] }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("Approval callback HTTP " + response.status);
    }
    const result = await response.json();
    if (result?.jsonrpc !== "2.0" || result.id !== frame.id || result.error ||
        result.result?.digest !== frame.id || !["published", "duplicate", "inactive"].includes(result.result.status))
      throw new Error("Approval callback was not acknowledged");
    return result.result.status;
  };
}
module.exports = { createCallback };

// Adapted from apex-commit-decoder. Keep the original bytes for hash reconstruction.
"use strict";
const {
  AbiCoder,
  Interface,
  dataLength,
  keccak256,
  concat,
  sha256,
  solidityPackedKeccak256,
  solidityPacked,
} = require("ethers");
const { check, decodeOperations, EXITS } = require("./operations");

const STORED = "(uint32,uint64,bytes32,uint256,bytes32,bytes32,(uint8,bytes32)[])";
const ABI = new Interface([
  "function commitBlocks(" + STORED + ",(bytes32,bytes,uint256,(bytes,uint32)[],uint32)[])",
]);
const empty = keccak256("0x");
const append = (prev, pub) => keccak256(concat([prev, pub]));
const hashStored = (info) => keccak256(AbiCoder.defaultAbiCoder().encode([STORED], [info]));
function describe(info) {
  const [n, priority, pending, timestamp, stateHash, commitment, sync] = info;
  return {
    blockNumber: Number(n),
    priorityOperations: priority.toString(),
    pendingOnchainOperationsHash: pending,
    timestamp: Number(timestamp),
    stateHash,
    commitment,
    syncHashs: sync.map(([id, hash]) => ({ zkChainId: Number(id), syncHash: hash })),
    storedBlockHash: hashStored(info),
  };
}

function decodeCommit(input) {
  check(
    typeof input === "string" &&
      input.slice(0, 10).toLowerCase() === ABI.getFunction("commitBlocks").selector,
    "交易方法不是 commitBlocks"
  );
  let args;
  try {
    args = ABI.decodeFunctionData("commitBlocks", input);
    check(ABI.encodeFunctionData("commitBlocks", args) === input.toLowerCase(), "非标准编码");
  } catch {
    throw Error("commitBlocks ABI 编码异常");
  }
  let [prev, news] = args;
  check(news.length > 0, "提交批次为空");
  const parent = describe(prev);
  check(parent.syncHashs.map((s) => s.zkChainId).join(",") === "3,4,11,12", "父块与当前五链配置不一致");
  const blocks = [];
  for (const [state, data, ts, refs, n] of news) {
    check(n === prev[0] + 1n && ts >= prev[3] && ts <= 8640000000000n, "块号或时间异常");
    const { operations, marks, paddingBytes } = decodeOperations(data, refs);
    const groups = {},
      counts = {};
    let priority = 0n,
      pending = empty;
    for (const op of operations) {
      counts[op.type] = (counts[op.type] || 0) + 1;
      if (!op.onchain) continue;
      const id = op.zkChainId;
      if (id !== 9) groups[id] = append(groups[id] || empty, op.rawPubData);
      else {
        if (op.type === "Deposit" || op.type === "FullExit") priority++;
        if (EXITS.has(op.type)) pending = append(pending, op.rawPubData);
      }
    }
    const sync = prev[6].map(([id, old]) => [
      id,
      groups[id]
        ? solidityPackedKeccak256(
            ["bytes32", "uint32", "bytes32", "bytes32"],
            [old, n, state, groups[id]]
          )
        : old,
    ]);
    const publicDataHash = sha256(data),
      offsetsHash = sha256(marks);
    const commitment = sha256(
      solidityPacked(
        ["uint256", "uint256", "bytes32", "bytes32", "uint256", "bytes32", "bytes32"],
        [n, 0, prev[4], state, ts, publicDataHash, offsetsHash]
      )
    );
    const info = [n, priority, pending, ts, state, commitment, sync];
    const { stateHash: newStateHash, ...fields } = describe(info);
    blocks.push({
      ...fields,
      newStateHash,
      timeUTC: new Date(Number(ts) * 1000).toISOString(),
      previousStateHash: prev[4],
      publicDataBytes: dataLength(data),
      publicDataHash,
      offsetsHash,
      paddingBytes,
      onchainCount: refs.length,
      operationCount: operations.length,
      counts,
      operations,
      publicData: data,
    });
    prev = info;
  }
  return {
    parent,
    first: blocks[0].blockNumber,
    last: blocks.at(-1).blockNumber,
    calldataHash: keccak256(input),
    blocks,
  };
}

module.exports = { ABI, decodeCommit };

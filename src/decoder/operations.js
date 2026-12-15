"use strict";

const {
  getAddress,
  hexlify,
  toBigInt,
  verifyMessage,
  dataSlice,
  formatUnits,
  ZeroHash,
} = require("ethers");

const CHUNK_BYTES = 23;
const CHAINS = {
  3: ["BSC", 56],
  4: ["Ethereum", 1],
  9: ["Arbitrum", 42161],
  11: ["Base", 8453],
  12: ["Mantle", 5000],
};
// opcode -> [name, number of chunks, listed in onchainOperations]
const TYPES = {
  1: ["Deposit", 3, true],
  2: ["TransferToNew", 3, false],
  3: ["Withdraw", 5, true],
  4: ["Transfer", 2, false],
  5: ["FullExit", 3, true],
  6: ["ChangePubKey", 3, true],
  7: ["ForcedExit", 3, true],
  8: ["OrderMatching", 4, false],
  12: ["UpdateGlobalVar", 7, false],
};
const EXITS = new Set(["Withdraw", "FullExit", "ForcedExit"]);

function check(condition, message) {
  if (!condition) throw Error(message);
}

// Encoded amounts and fees share a 5-bit base-10 exponent in the low bits.
function unpack(bytes) {
  const packed = toBigInt(bytes);
  const value = (packed >> 5n) * 10n ** (packed & 31n);
  check(value < 1n << 128n, "压缩数值超出 uint128");
  return value;
}

function decodeFields(op, data) {
  let p = 1;
  const take = (n) => {
    check(p + n <= data.length, "操作字段被截断");
    const value = data.subarray(p, p + n);
    p += n;
    return value;
  };
  const uint = (n) => take(n).readUIntBE(0, n);
  const amount = (key, width = 16, packed = false) => {
    const raw = take(width);
    const n = packed ? unpack(raw) : toBigInt(raw);
    op[key] = n.toString();
    op[key + "Display"] = formatUnits(n, 18);
    if (packed) op[key + "Packed"] = hexlify(raw);
  };
  const fee = () => amount("fee", 2, true);
  const address = (key) => {
    const raw = take(32);
    op[key + "Bytes32"] = hexlify(raw);
    const evm = raw.subarray(0, 12).every((b) => b === 0);
    op[key] = evm ? getAddress(hexlify(raw.subarray(12))) : op[key + "Bytes32"];
    if (!evm && (EXITS.has(op.type) || op.type === "ChangePubKey")) {
      op[key + "Evm"] = getAddress(hexlify(raw.subarray(12)));
      op.reviewFlags.push("NONZERO_ADDRESS_PREFIX");
    }
  };
  const account = () => {
    op.accountId = uint(4);
    op.subAccountId = uint(1);
  };
  const targetTokens = () => {
    op.l1TargetTokenId = uint(2);
    op.l2SourceTokenId = uint(2);
  };
  const route = () => {
    op.withdrawToL1 = uint(1);
    if (op.withdrawToL1 > 1) op.reviewFlags.push("UNKNOWN_WITHDRAW_ROUTE");
  };

  if (op.onchain) {
    const id = uint(1);
    check(CHAINS[id], "无法识别的 zkLink 链号 " + id);
    op.zkChainId = id;
    [op.chain, op.evmChainId] = CHAINS[id];
  }
  switch (op.type) {
    case "Deposit":
      op.subAccountId = uint(1);
      op.l1SourceTokenId = uint(2);
      op.l2TargetTokenId = uint(2);
      amount("amount");
      address("to");
      op.accountId = uint(4);
      break;
    case "Transfer":
    case "TransferToNew":
      op.fromAccountId = uint(4);
      op.fromSubAccountId = uint(1);
      op.tokenId = uint(2);
      if (op.type === "TransferToNew") {
        amount("amount", 5, true);
        address("to");
      }
      op.toAccountId = uint(4);
      op.toSubAccountId = uint(1);
      if (op.type === "Transfer") amount("amount", 5, true);
      fee();
      op.nonce = null;
      break;
    case "Withdraw":
      account();
      targetTokens();
      amount("amount");
      fee();
      address("to");
      op.nonce = uint(4);
      op.fastWithdrawFeeRate = uint(2);
      route();
      op.dataHash = hexlify(take(32));
      if (op.dataHash !== ZeroHash) op.reviewFlags.push("NONZERO_CALLDATA_HASH");
      break;
    case "FullExit":
      account();
      address("to");
      targetTokens();
      amount("amount");
      op.reviewFlags.push("CHECK_FULL_EXIT_AMOUNT");
      break;
    case "ForcedExit":
      op.initiatorAccountId = uint(4);
      op.initiatorSubAccountId = uint(1);
      op.initiatorNonce = uint(4);
      op.targetAccountId = uint(4);
      op.targetSubAccountId = uint(1);
      targetTokens();
      amount("amount");
      route();
      address("to");
      op.reviewFlags.push("CHECK_FORCED_EXIT_AUTHORIZATION");
      break;
    case "ChangePubKey":
      account();
      op.newPubKeyHash = hexlify(take(20));
      address("owner");
      op.nonce = uint(4);
      op.feeTokenId = uint(2);
      fee();
      checkWitness(op);
      break;
    case "OrderMatching":
      op.subAccountId = uint(1);
      op.makerAccountId = uint(4);
      op.takerAccountId = uint(4);
      op.submitterAccountId = uint(4);
      op.makerSlotId = uint(2);
      op.takerSlotId = uint(2);
      op.makerSellTokenId = uint(2);
      op.takerSellTokenId = uint(2);
      op.feeTokenId = uint(2);
      amount("makerAmount", 5, true);
      amount("takerAmount", 5, true);
      fee();
      op.makerFeeRatio = uint(1);
      op.takerFeeRatio = uint(1);
      op.hasSubsidy = uint(1);
      amount("makerSellAmount");
      amount("takerSellAmount");
      op.makerNonce = uint(3);
      op.takerNonce = uint(3);
      op.makerIsSell = uint(1);
      break;
    case "UpdateGlobalVar":
      op.subAccountId = uint(1);
      op.parameterType = uint(1);
      op.parameter = [
        "FeeAccount",
        "InsuranceFundAccount",
        "MarginInfo",
        "ContractInfo",
        "FundingInfos",
      ][op.parameterType];
      switch (op.parameter) {
        case "FeeAccount":
        case "InsuranceFundAccount":
          op.accountId = uint(4);
          break;
        case "MarginInfo":
          op.marginId = uint(1);
          op.tokenId = uint(2);
          op.ratio = uint(1);
          break;
        case "ContractInfo":
          op.pairId = uint(1);
          op.symbol = take(15).toString("utf8").replace(/^\0+/, "");
          op.initialMarginRate = uint(2);
          op.maintenanceMarginRate = uint(2);
          break;
        case "FundingInfos":
          op.infos = Array.from({ length: 4 }, () => {
            const pairId = uint(1),
              price = toBigInt(take(15)).toString(),
              val = uint(2);
            const fundingRate = val === 32768 ? -32768 : val > 32768 ? -(val & 32767) : val;
            return { pairId, price, fundingRate };
          });
          break;
        default:
          throw Error("未知的全局参数类型 " + op.parameterType);
      }
      op.reviewFlags.push("CHECK_GLOBAL_CONFIGURATION");
      break;
  }
  check(
    data.subarray(p).every((b) => b === 0),
    op.type + " 末尾存在非零填充"
  );
}

function checkWitness(op) {
  const w = op.ethWitness;
  if (w === "0x") {
    op.authType = "AuthFacts";
    op.reviewFlags.push("CHECK_AUTH_FACTS");
    return;
  }
  if (w.startsWith("0x01")) {
    op.authType = "CREATE2";
    op.reviewFlags.push("CHECK_CREATE2");
    return;
  }
  check(w.startsWith("0x00") && w.length === 134, "无法识别的换钥见证");
  op.authType = "ECDSA";
  const msg =
    "ChangePubKey\nPubKeyHash: " +
    op.newPubKeyHash +
    "\nNonce: " +
    op.nonce +
    "\nAccountId: " +
    op.accountId;
  op.recoveredSigner = verifyMessage(msg, dataSlice(w, 1));
  op.matchesEncodedOwner = op.recoveredSigner === (op.ownerEvm || op.owner);
  if (!op.matchesEncodedOwner) op.reviewFlags.push("KEY_CHANGE_OWNER_MISMATCH");
}

// Walk every operation, including L2-only transfers. Never use refs as the list of all transactions.
function decodeOperations(publicData, refs) {
  const bytes = Buffer.from(publicData.slice(2), "hex");
  check(bytes.length > 0 && bytes.length % CHUNK_BYTES === 0, "publicData 长度无法按 23 字节对齐");
  const marks = Buffer.alloc(bytes.length / CHUNK_BYTES);
  const operations = [];
  let offset = 0,
    onchainIndex = 0;
  while (offset < bytes.length) {
    const code = bytes[offset];
    if (code === 0) {
      check(
        bytes.subarray(offset).every((x) => x === 0),
        "Noop 后有未解释的非零数据"
      );
      break;
    }
    check(TYPES[code], "未知操作码 " + code + "，字节偏移 " + offset);
    const [type, chunks, onchain] = TYPES[code];
    const end = offset + chunks * CHUNK_BYTES;
    check(end <= bytes.length, type + " 数据不足");
    const data = bytes.subarray(offset, end);
    const op = {
      index: operations.length,
      type,
      opCode: code,
      publicDataOffset: offset,
      onchain,
      reviewFlags: [],
    };
    if (onchain) {
      const ref = refs[onchainIndex++];
      check(ref && Number(ref[1]) === offset, "onchainOperations 顺序或偏移不匹配，预期 " + offset);
      marks[offset / CHUNK_BYTES] = 1;
      op.ethWitness = ref[0];
      if (code !== 6 && ref[0] !== "0x") op.reviewFlags.push("UNEXPECTED_WITNESS");
    }
    decodeFields(op, data);
    op.rawPubData = hexlify(data);
    operations.push(op);
    offset = end;
  }
  check(onchainIndex === refs.length, "onchainOperations 存在额外记录");
  return { operations, marks, paddingBytes: bytes.length - offset };
}

module.exports = { check, decodeOperations, EXITS, unpack };

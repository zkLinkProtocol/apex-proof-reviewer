# ApeX 独立审批服务

zkLink 准备提交 `proveBlocks` 时，通过 Kafka 提供完整的 commit 与 proof 输入。ApeX 侧从原始字节重建交易和批次摘要，核查后用测试网 deposit 已有的 HTTPS 入口和 Bearer 凭据回传结果。zkLink validator 把签名作为第三个参数提交给[测试合约](https://github.com/zkLinkProtocol/zklink-contracts/commit/c092f75963bfe03f31712d2b4025e59d09949b85)。本服务不连接链上 RPC，也不发送链上交易。

**当前为 Arbitrum Sepolia 演练版。** 数据解码、摘要计算、签名、幂等存储、Kafka 消费和 HTTPS 回传均已实现。ApeX 业务记录和风控决策使用 mock，默认对可解析且无复核标记的操作返回匹配和允许。禁止将此版本用于真实资金审批。

**Kafka v3** 使用单层 JSON。外部审批程序只消费 Kafka，向 zkLink 提交 JSON-RPC 请求。网关验签后写回同一测试主题。审批私钥由 FD 4 提供，现有 deposit API 的 Bearer 凭据由 FD 5 提供，无需额外的消息签名密钥。

## 快速复核

在 Node.js 18.18 上验证过。首次安装依赖后，以下命令可离线运行，不需要任何凭据。

```sh
npm ci --ignore-scripts
npm test
npm run verify
node verify.js 36865
node verify.js --items
npm run demo
npm run demo -- --deny
```

* `verify` 重放 [36865–36886 的 22 组公网测试证明](examples/approved-36865-36886.json)，检查原始输入、父块链接、摘要、签名地址、nonce 0–21、合约事件及带签名的调用数据哈希。含 40 笔充值、14 笔转账。按链上交易时间核验历史签名。可用 [第一笔](https://sepolia.arbiscan.io/tx/0xa0bdc0ab4e0bbdb9bbfdebd0b81498e709429702b053e822d287281d888d7470) 和 [最后一笔](https://sepolia.arbiscan.io/tx/0x8e089d524c1878c4a3bd5f88d8920dae1a47b4c7b3376da9287a8174dd6345f8) 自行复查链上收录。这些历史数据来自升级后的合约，采集于 Kafka v3 切换前。
* `node verify.js 36865` 展示该批次的签名、摘要与交易清单。`--items` 输出全部 54 笔交易。复制 [核查适配器模板](examples/records.example.cjs) 到仓库外，完成两个查询后运行 `node verify.js --records /path/to/records.cjs`。模板默认拒绝。此命令独立于运行中的 Kafka 服务，不发送审批。
* `verify:legacy` 读取 [36864 样本](examples/approval-example.json) 和[固定的公开上下文](examples/public-context.json)。它从原始输入重算哈希，核对逐笔清单和 EIP-712 域，并按采集时间验证样本签名。原始 [commit](https://sepolia.arbiscan.io/tx/0x306749e90a8b8c4ce8e18327910ca468a70eb56bc238fdd1b476f9079080f0e1) 和 [prove](https://sepolia.arbiscan.io/tx/0xd623b42d3318c050d7c3c531cabe2e038c7d64056d677704e0f02165c37f1dfa) 来自升级前的公开交易。新签名由临时测试账户在演练中生成。
* `demo` 在内存中生成一次性身份，用同一批次和新的截止时间演示通过。`--deny` 模拟风控拒绝。两种模式都不会向 Kafka 写入消息。
* `test` 覆盖篡改金额、证明替换、错误签名人、域校验、记录缺失、拒绝、消息格式和路由、发送失败后重试及重启后的幂等性。

## 请求和签名

| 消息 | 方向 | body |
|---|---|---|
| REQUEST | zkLink → ApeX | `version, chainId, proxy, submitter, epoch, nonce, deadline, commitInputs[], proofInput` |
| APPROVED | ApeX → zkLink | `digest` 和 `sig` |
| DENIED | ApeX → zkLink | `reason`，无业务签名 |

`commitInputs` 包含按高度排序的原始 `commitBlocks` calldata。`proofInput` 使用已有二参数 `proveBlocks` 编码传递完整证明和已存区块。样本中的 `decoded`、`signedFields` 供实现对照，线上请求无需提供。Kafka key、消息顶层的 `id` 和通过时的 `body.digest` 都必须等于独立复算的摘要。

1. [解码器](src/decoder/commit.js) 源自 [apex-commit-decoder](https://github.com/Evan-zkLinkLabs/apex-commit-decoder)。按 23 字节 chunk 解码 publicData，检查链上操作偏移，重算 commitment、待执行操作哈希和同步哈希。
2. [协议校验](src/protocol.js) 按 prove 首尾块取交集，检查连续性、父块链接、每个 StoredBlockInfo 的 ABI 哈希和证明承诺的低 253 位。一次 prove 可跨多笔 commit，也可仅覆盖首尾 commit 的一部分。
3. 计算 `blocksHash = keccak256(abi.encode(bytes32[] orderedBlockHashes))` 和 `proofHash = keccak256(abi.encode(ProofInput))`。签名域为 `ApeX Proof Approval`、版本 `1`、EVM chainId 和 proxy。结构体按下列顺序编码，其中 `zkChainId=9`。

```text
ProofApproval(uint8 zkChainId,uint32 firstBlock,uint32 lastBlock,bytes32 parentHash,bytes32 blocksHash,bytes32 proofHash,address submitter,uint64 epoch,uint64 nonce,uint64 deadline)
```

4. [独立核查](src/independent.js) 对每个操作分别查业务记录和风控。核查通过才签名。`sig` 是 8 字节大端 Unix 秒数 deadline 拼接 65 字节 ECDSA 签名 r、s、v，共 73 字节。发送前在本地恢复并核对签名人。
5. 合约根据实际调用者、链上已提交区块和 proof 输入重新计算摘要，验证审批人，随后调用原有证明验证器。签名不能单独证明链上收录、最终性或订单真实性。依赖原始授权、状态树或承诺之外的见证数据时，需要额外的可信校验来源。

## 接入业务记录

在 [src/independent.js](src/independent.js) 查看 `review(batch, records)` 和 `mockRecords`。真实适配器要按操作类型查询业务系统。`item.key` 是区块号、操作下标与原始操作哈希构成的本次核查编号。实际匹配需要检查账户、子账户、币种、原始数量、费用、目的链、收款地址、nonce、原始订单、授权状态及是否已重复处理。

| 接口 | 允许条件 |
|---|---|
| `records.apex(item)` | `matched === true` 且返回的 `record` 与本次 key 相符 |
| `records.risk(item)` | `decision === "ALLOW"` 且返回的 `record` 与本次 key 相符 |

缺记录、异常、拒绝或带 `reviewFlags` 的操作都会阻止签名。多个来源应保留各自的业务凭据和审核日志。正式接入需替换模拟实现，独立托管签名权限并评审策略。

## 测试网接入

1. 把 [配置模板](examples/config.example.json) 复制到仓库外。使用交接配置指定的 `cfg`、`topic`、`run`，不要复用充值业务消费组。`broker` 填与测试网充值相同的 Kafka 域名及端口 9092。另加 `rpcUrl` 字段，值为已有的测试网 deposit HTTPS 地址，路径以 `/rpc` 结尾。不要把凭据写入配置。
2. 服务用户独占的持久化 `stateDir` 目录权限设为 0700。确保时钟同步，同一审批地址只运行一个签名实例。FD 4 读取审批私钥，FD 5 读取原测试网 API Bearer 凭据的单行文本，可含 `Bearer ` 前缀。启用自动重启以便在 Kafka 或 HTTP 故障后从原位点重试。
3. 从程序根目录执行下列命令。正式核验前须将 `bin/reviewer.js` 中的 `mockRecords()` 换成真实查询。离线 `--records` 参数不会自动改变在线服务。

```sh
APEX_TEST_MOCK=1 node bin/reviewer.js /path/to/reviewer.qa.json 4</path/to/approval.key 5</path/to/deposit-bearer
```

### HTTPS 回传

客户端向 `rpcUrl` 后追加 `/proof-approval` 的地址发送 POST。复用 deposit 的 `Authorization: Bearer …`，方法为 `submitProofApproval`。`params` 为只含一条 v3 回包的数组，JSON-RPC `id` 与回包 `id` 相同。请勿调用充值用的 `sendTransaction` 提交审批。

```json
{
  "jsonrpc": "2.0",
  "method": "submitProofApproval",
  "id": "0x…",
  "params": [{
    "v": 3, "topic": "<topic>", "run": "<run>", "id": "0x…",
    "kind": "APPROVED", "body": {"digest": "0x…", "sig": "0x…"}
  }]
}
```

网关在 `result.digest` 返回对应摘要。`result.status` 为 `published` 表示已写入测试 Kafka，`duplicate` 表示同一回包已收到，`inactive` 表示当前没有等待该摘要的请求，未写入。三种情况均可继续消费。尚未获批的有效批次由 zkLink 继续申请。鉴权失败、网络错误、回复不匹配或 JSON-RPC 错误时不提交请求位点。审批通过后的链上结果以 zkLink 提交的交易收据为准。

仅在受控本机联调中可省略 `rpcUrl` 和 FD 5，使用已获写权限的回环 broker 双向收发。公网 Kafka 无需写权限。两种模式都不使用 `peers` 或外层消息签名。

[Kafka 传输](src/transport.js) 使用 `<topic>-<run>-reviewer` 消费组。消息 key 为 0x 开头的 32 字节摘要字符串，value 为 UTF-8 JSON，字段为 `v: 3, topic, run, id, kind, body`，没有外层 payload 或 signature。id 等于 key。APPROVED 的 body 只含 digest 和 73 字节 sig。DENIED 的 body 只含 reason。

下例是通过时 Kafka value 的结构。省略号代表十六进制数据，实际接入时从请求沿用 `topic`、`run` 和核对过的 `id`。拒绝时将 `kind` 改成 `DENIED`，将整个 `body` 换为 `{"reason":"INDEPENDENT_CHECK_FAILED"}`。

```json
{
  "v": 3,
  "topic": "apex-test-proof-approval-example",
  "run": "replace-with-shared-run-id",
  "id": "0x…",
  "kind": "APPROVED",
  "body": { "digest": "0x…", "sig": "0x…" }
}
```

服务忽略其他会话、自己的回包和格式不符的消息。HTTPS 模式收到匹配的确认后提交位点。本地模式等待 Kafka 写入成功。审批结果先落盘，重试时复用。在同一链、代理、审批人、epoch、nonce 的有效期内仅接受同一摘要。演练使用单分区、单实例及 930000 字节消息上限。

## 审批中断

停掉 reviewer 后，未获批准的批次不能提交证明。zkLink 网关单次等待 22 秒，超时后由聚合器重试。有效期内复用同一摘要，已有签名的批次仍有可能完成。默认截止时间为申请后 900 秒，最后 60 秒停止使用旧签名，过期后重新申请。明确拒绝的申请会缓存到过期。

恢复时沿用原消费组和位点。多条请求可能对应同一批次。服务对收到时已过期的请求只提交消费位点，跳过业务查询、签名和回复。仍有效的请求按正常流程处理，回传失败时保留该请求供重试。恢复后检查最早未证明批次、审批 nonce 及执行进度。

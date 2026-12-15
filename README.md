# ApeX 独立审批服务

zkLink 准备提交 `proveBlocks` 时，通过 Kafka 提供完整的 commit 与 proof 输入。ApeX 侧从原始字节重建交易和批次摘要，核查后回传签名。zkLink validator 把签名作为第三个参数提交给[候选合约](https://github.com/zkLinkProtocol/zklink-contracts/commit/c092f75963bfe03f31712d2b4025e59d09949b85)。本服务不连接链上 RPC，也不发送链上交易。

**当前为 Arbitrum Sepolia 演练版。** 数据解码、摘要计算、签名、幂等存储和 Kafka 收发均已实现。ApeX 业务记录和风控决策使用 mock，默认对可解析且无复核标记的操作返回匹配和允许。禁止将此版本用于真实资金审批。

## 快速复核

在 Node.js 18.18 上验证过。首次安装依赖后，以下命令可离线运行，不需要任何凭据。

```sh
npm ci --ignore-scripts
npm test
npm run verify
npm run demo
npm run demo -- --deny
```

* `verify` 读取 [36864 样本](examples/approval-example.json) 和[固定的公开上下文](examples/public-context.json)。它从原始输入重算哈希，核对逐笔清单和 EIP-712 域，并按采集时间验证样本签名。原始 [commit](https://sepolia.arbiscan.io/tx/0x306749e90a8b8c4ce8e18327910ca468a70eb56bc238fdd1b476f9079080f0e1) 和 [prove](https://sepolia.arbiscan.io/tx/0xd623b42d3318c050d7c3c531cabe2e038c7d64056d677704e0f02165c37f1dfa) 来自升级前的公开交易。新签名由临时测试账户在演练中生成。
* `demo` 在内存中生成一次性身份，用同一批次和新的截止时间演示通过。`--deny` 模拟风控拒绝。两种模式都不会向 Kafka 写入消息。
* `test` 覆盖篡改金额、证明替换、错误签名人、域校验、记录缺失、拒绝、消息认证、发送失败后重试及重启后的幂等性。

## 请求和签名

| 消息 | 方向 | body |
|---|---|---|
| REQUEST | zkLink → ApeX | `version, chainId, proxy, submitter, epoch, nonce, deadline, commitInputs[], proofInput` |
| APPROVED | ApeX → zkLink | `digest` 和 `sig` |
| DENIED | ApeX → zkLink | `reason`，无业务签名 |

`commitInputs` 包含按高度排序的原始 `commitBlocks` calldata。`proofInput` 使用已有二参数 `proveBlocks` 编码传递完整证明和已存区块。样本中的 `decoded`、`signedFields` 供实现对照，线上请求无需提供。Kafka key 和 payload.id 均须等于独立复算的 digest。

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

## 启动 Kafka 演练

1. 在 Linux 上复制 [配置模板](examples/config.example.json) 到仓库外的私有路径。双方使用相同的 topic 和 run。仅允许专用的 `apex-test-proof-approval-` 前缀、预先创建的隔离测试主题和本机回环 broker 地址。远程连接须使用受控的加密通道和适配的 broker advertised listener。
2. 配置双方独立的传输地址、审批地址及 zkLink 提交人。核对测试网合约地址和允许的提交人。通过受控的进程文件描述符注入十六进制账户材料，FD 3 为审批侧 Kafka 传输身份，FD 4 为独立业务签名人。禁止把密钥放入代码、JSON、参数或应用日志。
3. 设定单实例独占的持久化 `stateDir`，由当前服务账户持有，权限 0700。确保服务器时钟同步。进程管理器配置好上述文件描述符后运行以下入口。

```sh
APEX_TEST_MOCK=1 node bin/reviewer.js /path/to/config.json
```

[Kafka 传输](src/transport.js) 使用 `<topic>-<run>-reviewer` 消费组。消息 value 是 UTF-8 JSON，含 `payload` 原字符串和 `signature`。payload 的 JSON 字段为 `v=2, topic, run, id, kind, body`。传输方使用 `signMessage(getBytes(keccak256(toUtf8Bytes(payload))))` 签名。接收时必须对原字符串验签。外层 signature 用于识别消息发送人，只有 APPROVED 的 `body.sig` 能传给合约。

服务忽略其他会话、自己的回包和无法认证的消息。认证通过的请求只有在回复成功后才提交消费位点。签名结果先落盘。同一链、代理、审批人、epoch、nonce 在有效期内只接受同一摘要。此演练配置使用单分区、单实例及 930000 字节消息上限。多副本部署需要共享的事务型幂等存储、适当的 Kafka 权限隔离和故障恢复测试。

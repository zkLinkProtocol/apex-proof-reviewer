"use strict";
// Read-only replay of public Arbitrum Sepolia approvals. No signing or network calls.
const e = require("ethers");
const assert = require("node:assert/strict");
const cfg = require("./examples/approved-context.json");
const { STORED, PROOF, inspect, verifyReply } = require("./src/protocol");
const { review } = require("./src/independent");
const abi = new e.Interface([
  "function proveBlocks(" + STORED + "[]," + PROOF + ",bytes)",
  "event ProofApproved(bytes32 indexed digest,address indexed signer,address indexed submitter,uint64 epoch,uint64 nonce)"
]);
function replay(rows) {
  assert.equal(cfg.chainId,421614);
  assert.equal(cfg.proxy,"0x0849E9861E506D6295B4c6A2e5a9A35435989721");
  assert.equal(cfg.submitter,"0x526212fBD41080B455aE81014B5B6bF859c30094");
  assert.equal(cfg.approver,"0x378743258A0338AFb5255D1741dde2724b494819");
  assert.equal(rows.length,22);
  let parent="0x9958ca5e2800ffaf93bbb0bb73124efe7dd7761ad83a8d13de9c432b827d62aa";
  return rows.map(({height,request,reply,public:receipt},i)=>{
    assert.equal(height,36865+i);
    assert.equal(request.nonce,i);
    assert.equal(request.epoch,1);
    const at=receipt.proveTime;
    assert(Number.isSafeInteger(at) && at>0);
    const batch=inspect(request,cfg,at);
    assert.equal(batch.value.parentHash,parent);
    assert.equal(batch.value.firstBlock,height);
    assert.equal(batch.value.lastBlock,height);
    assert.deepEqual(batch.hashes,[receipt.storedBlockHash]);
    parent=receipt.storedBlockHash;
    const { signer,digest }=verifyReply(request,reply,cfg,at);
    const log=receipt.approvalLog;
    assert.equal(log.address,cfg.proxy);
    const decoded=abi.parseLog(log);
    assert.equal(decoded.name,"ProofApproved");
    const args=decoded.args;
    assert.equal(args.digest,digest);
    assert.equal(args.signer,signer);
    assert.equal(args.submitter,cfg.submitter);
    assert.equal(args.epoch,1n);
    assert.equal(args.nonce,BigInt(i));
    const input=abi.encodeFunctionData("proveBlocks",[batch.blocks,batch.proof,reply.sig]);
    assert.equal(input.slice(0,10),"0x5e2cc6ea");
    assert.equal(e.keccak256(input),receipt.proveInputHash);
    const operations=batch.selected[0].operations.map(op=>({
      key:[height,op.index,e.keccak256(op.rawPubData)].join("/"),
      blockNumber:height,storedBlockHash:parent,op
    }));
    return {height,signer,digest,reply,fields:batch.value,proveTx:receipt.proveTx,operations,batch};
  });
}
async function main(args) {
  const runs=replay(require("./examples/approved-36865-36886.json"));
  const items=runs.flatMap(x=>x.operations);
  const totals={};
  for (const {op} of items) totals[op.type]=(totals[op.type]||0)+1;
  assert.deepEqual(totals,{Deposit:40,Transfer:14});
  const print=x=>console.log(JSON.stringify(x,null,2));
  if (args.length===0) return print({
    network:"Arbitrum Sepolia",verified:runs.length,first:36865,last:36886,
    nonceRange:[0,21],epoch:1,signer:cfg.approver,signatureBytes:73,
    operations:items.length,totals,businessChecks:"not run",broadcast:false
  });
  if(args.length===1 && args[0]==="--items") return print(items);
  if(args.length===1 && /^\d+$/.test(args[0])){
    const x=runs.find(v=>v.height===Number(args[0]));
    assert(x,"选择 36865 至 36886 之间的区块");
    const {batch,...detail}=x;
    return print(detail);
  }
  if(args.length===2 && args[0]==="--records"){
    const records=require(require("node:path").resolve(args[1]));
    assert.equal(typeof records.apex,"function");
    assert.equal(typeof records.risk,"function");
    let checked=0;
    for(const x of runs) checked+=(await review(x.batch,records)).length;
    assert.equal(checked,items.length);
    return print({verified:runs.length,checked,adapter:"provided",broadcast:false});
  }
  throw new Error("node verify.js [36865 | --items | --records ./records.cjs]");
}
if(require.main===module)main(process.argv.slice(2)).catch(err=>{
  console.error("核验失败",err.code||err.name);
  process.exitCode=1;
});
module.exports={replay};

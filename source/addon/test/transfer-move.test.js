/* MCP for Thunderbird - Paulo Edition.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, fetchFrom } from "./mocks/messenger.js";
import { save } from "../src/settings.js";
import { executeVerifiedCopy, executeVerifiedMove, COPY } from "../src/transfer-copy.js";
import { fingerprintMessage, sameFingerprint } from "../src/transfer-integrity.js";
import { findUniqueMessage, encodeId, clearIdCache } from "../src/ids.js";
import { listTransfers, checkTransferConflicts } from "../src/transfer-journal.js";
import { reconcileTransfer } from "../src/transfer-reconcile.js";
import { getAccessibleTransfer } from "../src/transfer-access.js";
import { assertMessageUnreserved, assertHierarchyUnreserved } from "../src/transfer-reservations.js";
import { nativeTransfersPending } from "../src/transfer-native.js";
import { dispatch } from "../src/rpc.js";
import "../src/handlers/organise.js";
import "../src/handlers/transfers.js";

const source = {account: "a1", folder: "/Original"};
const destination = {account: "a2", folder: "/Archive"};
const retention = {account: "a1", folder: "/Retained"};
const message_id = "retirement-test@example.invalid";
const raw = Buffer.from([
  `Message-ID: <${message_id}>`, "Subject: Retirement test",
  "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="part"', "",
  "--part", "Content-Type: text/plain", "", "Historical message", "--part",
  "Content-Type: application/octet-stream", "Content-Transfer-Encoding: base64", "",
  Buffer.from([1, 0, 255, 7]).toString("base64"), "--part--", ""
].join("\r\n"));
let mock, original, request;
const locate = e => findUniqueMessage(e.account, e.folder, message_id);
const call = (tool,args) => dispatch({type:"call", id:"c1", tool,args,client:"test"});
const input = () => ({ids:[encodeId(source.account,source.folder,message_id)], folder:destination.folder,
  destination_account:destination.account, retention_folder:retention.folder});
const record = async () => (await listTransfers())[0];

beforeEach(async () => {
  COPY.visibilityRetryDelaysMs = [2, 4, 8];
  clearIdCache();
  mock = install({accounts:[
    {id:"a1", name:"Source", type:"none", folders:["/Original","/Retained","/Trash","/Trash/Nested","/Inbox"], specialUse:{"/Trash":["trash"],"/Inbox":["inbox"]}},
    {id:"a2", name:"Destination", type:"imap", folders:["/Archive"]}
  ]});
  globalThis.fetch=fetchFrom({});
  await save({accounts:{a1:true,a2:true},groups:{read:true,organise:true},paused:false,excludedFolders:[],knownFolders:{},allowedFolderTrees:{}});
  original=mock.addMessage(source.account, source.folder,{headerMessageId:message_id,rawSource:raw});
  request=structuredClone({source,destination,retention,message_id});
});
afterEach(() => {
  COPY.preparationBudgetMs=10000;
  COPY.nativeBudgetMs=15000;
  assert.equal(mock.calls.delete.length,0);
  assert.equal(nativeTransfersPending(),0);
});

async function checkCopies() {
  assert.equal(await locate(source),null);
  for(const endpoint of [retention,destination]) {
    const h=await locate(endpoint);
    assert.ok(h);
    assert.ok(sameFingerprint(await fingerprintMessage(h.id),(await record()).fingerprint));
  }
}

test("Verified move copies first and records durable retirement intent before native move",async()=>{
  const move=messenger.messages.move;
  messenger.messages.move=async (ids,target)=>{
    const r=await record();
    assert.equal(r.state,"removal_started");
    assert.equal(r.native_outcome,"acknowledged");
    assert.deepEqual(r.retention,retention);
    assert.equal(mock.calls.copy.length,1);
    assert.ok(await locate(destination));
    return move(ids,target);
  };
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"completed");
  assert.equal(r.source_retained_at_inspection,true);
  assert.equal(mock.calls.move.length,1);
  await checkCopies();
  assert.deepEqual((await record()).history.map(h=>h.state),["prepared","copy_started","pending_verification","copy_verified","removal_started","removal_verified","completed"]);
});

test("Explicit MCP retention argument enables verified movement",async()=>{
  const r=await call("mail_move",input());
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.deepEqual(r.content.done,input().ids);
  assert.equal(r.content.moved[0].to,encodeId(destination.account,destination.folder,message_id));
  assert.equal(r.content.transfers[0].integrity_verified,true);
  await checkCopies();
  const journal=await call("mail_transfer_list",{unresolved_only:false});
  assert.deepEqual(journal.content.transfers[0].retention,retention);
});

test("Old MCP clients cannot implicitly retire source",async()=>{
  const {retention_folder,...args}=input();
  const r=await call("mail_move",args);
  assert.equal(r.ok,false);
  assert.equal(r.error.code,"refused");
  assert.equal(mock.calls.copy.length,0);
  assert.equal(mock.calls.move.length,0);
});

test("Retention cannot be supplied on copy or same-account move",async()=>{
  for(const args of [{...input(),copy:true},{...input(),destination_account:"a1"}]){
    const r=await call("mail_move",args);
    assert.equal(r.ok,false);
    assert.equal(r.error.code,"invalid_argument");
  }
  await assert.rejects(executeVerifiedCopy(request));
  assert.equal(mock.calls.copy.length,0);
  assert.equal(mock.calls.move.length,0);
});

for(const folder of ["/Original","/Missing","/Trash","/Trash/Nested","/Inbox"]){
  test(`Retention ${folder} refused before copying`,async()=>{
    request.retention.folder=folder;
    await assert.rejects(executeVerifiedMove(request));
    assert.equal(mock.calls.copy.length,0);
    assert.equal(mock.calls.move.length,0);
    assert.deepEqual(await listTransfers(),[]);
  });
}

test("Existing Message-ID in retention prevents copy",async()=>{
  mock.addMessage(retention.account,retention.folder,{headerMessageId:message_id,rawSource:raw});
  await assert.rejects(executeVerifiedMove(request));
  assert.equal(mock.calls.copy.length,0);
  assert.equal(mock.calls.move.length,0);
});

test("Source without deletion capability cannot start move",async()=>{
  const caps=messenger.folders.getFolderCapabilities;
  messenger.folders.getFolderCapabilities=async id=>({...await caps(id),canDeleteMessages:false});
  await assert.rejects(executeVerifiedMove(request));
  assert.equal(mock.calls.copy.length,0);
});

test("Copy with damaged destination never retires source",async()=>{
  messenger.messages.copy=async()=>{
    mock.addMessage(destination.account,destination.folder,{headerMessageId:message_id,rawSource:Buffer.concat([raw,Buffer.from("bad")])});
  };
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"pending");
  assert.equal(r.journal_state,"needs_review");
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Lost copy acknowledgement does not cause source retirement, even after reconciliation",async()=>{
  const copy=messenger.messages.copy;
  messenger.messages.copy=async(...args)=>{await copy(...args);throw new Error("lost copy response");};
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"pending");
  assert.equal((await reconcileTransfer(r.transfer_id)).status,"manual_review");
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Retention collision appearing after copy prevents retirement",async()=>{
  const copy=messenger.messages.copy;
  messenger.messages.copy=async(...args)=>{await copy(...args);mock.addMessage(retention.account,retention.folder,{headerMessageId:message_id,rawSource:raw});};
  const r=await executeVerifiedMove(request);
  assert.equal(r.journal_state,"copy_verified");
  assert.equal(r.status,"pending");
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Lost retirement acknowledgement reconciles only with positive retained and destination content",async()=>{
  const move=messenger.messages.move;
  messenger.messages.move=async(...args)=>{await move(...args);throw new Error("lost move response");};
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"pending");
  assert.equal(r.journal_state,"removal_uncertain");
  await checkCopies();
  const recovered=await reconcileTransfer(r.transfer_id);
  assert.equal(recovered.status,"completed");
  assert.equal(recovered.integrity_verified,true);
  assert.equal(mock.calls.move.length,1);
  assert.equal(mock.calls.copy.length,1);
});

test("Source disappearance without retention is never treated as completed",async()=>{
  messenger.messages.move=async()=>{mock.removeMessage(original.id);};
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"pending");
  assert.equal(r.journal_state,"removal_uncertain");
  const recovered=await reconcileTransfer(r.transfer_id);
  assert.equal(recovered.status,"manual_review");
  assert.equal(recovered.inspection.retention.state,"not_found");
});

test("Retention reservations block metadata, hierarchy and overlapping new transfers",async()=>{
  messenger.messages.move=async()=>{throw new Error("failed move");};
  const r=await executeVerifiedMove(request);
  assert.equal(r.journal_state,"removal_uncertain");
  await assert.rejects(assertMessageUnreserved(message_id,[retention]),{code:"refused"});
  await assert.rejects(assertHierarchyUnreserved([retention]),{code:"refused"});
  await assert.rejects(checkTransferConflicts({source:{account:"a1",folder:"/retained"},destination:{account:"a2",folder:"/Other"},message_id}),{kind:"unresolved"});
  await save({excludedFolders:[{accountId:"a1",path:retention.folder}]});
  await assert.rejects(getAccessibleTransfer(r.transfer_id));
  const journal=await call("mail_transfer_list",{});
  assert.equal(journal.content.total,0);
  await assert.rejects(assertHierarchyUnreserved([retention]),{code:"refused"});
});

test("Revoking retention permission after copy prevents retirement",async()=>{
  const copy=messenger.messages.copy;
  messenger.messages.copy=async(...args)=>{await copy(...args);await save({excludedFolders:[{accountId:"a1",path:retention.folder}]});};
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"pending");
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Retirement timeout is not retried and holds reservation until native settlement",async()=>{
  COPY.nativeBudgetMs=100;
  const move=messenger.messages.move;
  let release, native;
  const gate=new Promise(resolve=>{release=resolve;});
  messenger.messages.move=(...args)=>{native=gate.then(()=>move(...args));return native;};
  let r;
  try{
    r=await executeVerifiedMove(request);
    assert.equal(r.journal_state,"removal_uncertain");
    assert.equal(nativeTransfersPending(),1);
    const recovered=await reconcileTransfer(r.transfer_id);
    assert.equal(recovered.reason,"native_operation_running");
    assert.ok(await locate(source));
  }finally{
    release();if(native)await native;
    for(let i=0;i<200&&nativeTransfersPending();i++)await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.equal((await reconcileTransfer(r.transfer_id)).status,"completed");
  assert.equal(mock.calls.move.length,1);
});

test("Revoked retention suppresses protected transfer identifier in MCP response",async()=>{
  const copy=messenger.messages.copy;
  messenger.messages.copy=async(...args)=>{await copy(...args);await save({excludedFolders:[{accountId:"a1",path:retention.folder}]});};
  const r=await call("mail_move",input());
  assert.equal(r.ok,true);
  assert.deepEqual(r.content.failed,[{id:input().ids[0],code:"refused",mayHaveCompleted:true}]);
  assert.deepEqual(r.content.transfers,[]);
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Changed destination after retirement intent prevents native movement",async()=>{
  const getRaw=messenger.messages.getRaw;
  messenger.messages.getRaw=async(id,opts)=>{
    const r=await record();
    const h=mock.store.get(id);
    if(r?.state==="removal_started" && h?.folder.accountId===destination.account){
      return new Blob([raw,Buffer.from("corruption")]);
    }
    return getRaw(id,opts);
  };
  const r=await executeVerifiedMove(request);
  assert.equal(r.journal_state,"removal_uncertain");
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Late retirement preparation cannot invoke move after timeout",async()=>{
  COPY.nativeBudgetMs=100;
  const getRaw=messenger.messages.getRaw;
  let release, entered=false;
  const gate=new Promise(resolve=>{release=resolve;});
  messenger.messages.getRaw=async(id,opts)=>{
    const r=await record();
    if(r?.state==="removal_started"){
      entered=true;
      await gate;
    }
    return getRaw(id,opts);
  };
  try{
    const r=await executeVerifiedMove(request);
    assert.equal(entered,true);
    assert.equal(r.journal_state,"removal_uncertain");
    assert.equal(nativeTransfersPending(),1);
    assert.equal(mock.calls.move.length,0);
  }finally{
    release();
    for(let i=0;i<200&&nativeTransfersPending();i++)await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.ok(await locate(source));
  assert.equal(mock.calls.move.length,0);
});

test("Completed retention remains collision evidence for later copies",async()=>{
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"completed");
  await assert.rejects(checkTransferConflicts({source:destination,destination:retention,message_id}),{kind:"completed"});
});

test("Delayed destination visibility does not retire until verified", async()=>{
  let hidden=0;
  const move=messenger.messages.move;
  mock.behaviour.queryBlind=h=>h.folder.accountId==="a2" && ++hidden<=2;
  messenger.messages.move=async(...args)=>{
    assert.ok(hidden>=3);
    assert.equal((await record()).state,"removal_started");
    return move(...args);
  };
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"completed");
  await checkCopies();
  assert.equal(mock.calls.copy.length,1);
  assert.equal(mock.calls.move.length,1);
});

test("Delayed retention visibility resolves without repeating retirement", async()=>{
  let hidden=0;
  mock.behaviour.queryBlind=h=>h.folder.path===retention.folder && ++hidden<=2;
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"completed");
  await checkCopies();
  assert.equal(mock.calls.move.length,1);
  assert.equal(mock.calls.copy.length,1);
});

test("Permanently invisible destination never retires original", async()=>{
  mock.behaviour.queryBlind=h=>h.folder.accountId==="a2";
  const r=await executeVerifiedMove(request);
  assert.equal(r.status,"pending");
  assert.equal(r.reason,"destination_not_found");
  assert.ok(await locate(source));
  assert.equal(mock.calls.copy.length,1);
  assert.equal(mock.calls.move.length,0);
});

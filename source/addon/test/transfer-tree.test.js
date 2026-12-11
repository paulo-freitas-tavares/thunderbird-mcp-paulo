/* MCP for Thunderbird - Paulo Edition.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, fetchFrom } from "./mocks/messenger.js";
import { save } from "../src/settings.js";
import { dispatch } from "../src/rpc.js";
import { listTransfers } from "../src/transfer-journal.js";
import { COPY } from "../src/transfer-copy.js";
import { TREE, TREE_KEY } from "../src/transfer-tree.js";
import { findUniqueMessage } from "../src/ids.js";
import { fingerprintMessage, sameFingerprint } from "../src/transfer-integrity.js";
import { reconcileTransfer } from "../src/transfer-reconcile.js";
import { nativeOrganisationPending } from "../src/transfer-native.js";
import { withTransferLock } from "../src/transfer-lock.js";
import "../src/handlers/folders.js";
let mock, creates, args;
const call = (tool, args) => dispatch({type:"call",id:"tree",tool,args,client:"test"});
const copy = extra => call("folder_copy",{...args,...extra});
const move = extra => call("folder_move",{...args,retention_folder:"/Retain",...extra});
const get = (a,p,id) => findUniqueMessage(a,p,id);
const msg = (p,id,body="Test") => mock.addMessage("a1",p,{headerMessageId:id,rawSource:Buffer.from(`Message-ID: <${id}>\r\nSubject: Test\r\n\r\n${body}`)});
const first = "first@example.invalid", second = "second@example.invalid";
function content(r) { assert.equal(r.ok,true,JSON.stringify(r)); return r.content; }
async function folderExists(a,p) { return (await messenger.folders.query({accountId:a,path:p})).length===1; }
beforeEach(async()=>{
  COPY.visibilityRetryDelaysMs = [2, 4, 8];
  mock=install({accounts:[
    {id:"a1",name:"Source",type:"none",folders:["/Original","/Original/Sub","/Original/Empty","/Retain","/Other"]},
    {id:"a2",name:"Destination",type:"imap",folders:["/Target"]}
  ]});
  globalThis.fetch=fetchFrom({});
  await save({accounts:{a1:true,a2:true},groups:{read:true,organise:true},paused:false,excludedFolders:[],knownFolders:{},allowedFolderTrees:{}});
  creates=[];
  messenger.folders.create=async (id,name)=>{
    const p=await messenger.folders.get(id);
    const path=p.path.replace(/\/+$/,"")+"/"+name;
    creates.push({account:p.accountId,path});
    mock.createFolder(p.accountId,path);
    return (await messenger.folders.query({accountId:p.accountId,path}))[0];
  };
  // Native recursive operations must not be used by verified mode.
  messenger.folders.copy=messenger.folders.move=async()=>assert.fail("Native hierarchy operation invoked");
  msg("/Original",first);
  msg("/Original/Sub",second);
  args={account:"a1",folder:"/Original",destination_account:"a2",destination:"/Target",verified:true,batch_limit:1};
});
afterEach(()=>{ TREE.budgetMs=45000; TREE.maxCreates=10; assert.equal(mock.calls.delete.length,0); assert.equal(nativeOrganisationPending(),0); });

test("Verified recursive copy retains originals, empty folders and resumes without duplicates",async()=>{
  const a=content(await copy());
  assert.equal(a.status,"partial"); assert.equal(a.messages_verified,1); assert.equal(a.folders_created,3);
  assert.equal(a.success,false); assert.equal(mock.calls.copy.length,1);
  const b=content(await copy({resume:true}));
  assert.equal(b.status,"completed"); assert.equal(b.messages_verified,2); assert.equal(b.integrity_verified,true);
  assert.ok(await folderExists("a2","/Target/Original/Empty"));
  for(const [path,id] of [["/Original",first],["/Original/Sub",second]]){
    const h=await get("a1",path,id), d=await get("a2","/Target"+path,id);
    assert.ok(h&&d); assert.ok(sameFingerprint(await fingerprintMessage(h.id),await fingerprintMessage(d.id)));
  }
  assert.equal(mock.calls.copy.length,2); assert.equal(mock.calls.move.length,0);
  const c=content(await copy({resume:true})); assert.equal(c.status,"completed");
  assert.equal(mock.calls.copy.length,2); assert.equal(creates.length,3);
});

test("Verified recursive move mirrors retention and preserves source folders",async()=>{
  const a=content(await move()); assert.equal(a.status,"partial");
  const b=content(await move({resume:true})); assert.equal(b.status,"completed");
  assert.equal(b.retention_path,"/Retain/Original"); assert.equal(b.folders_created,6);
  for(const [path,id] of [["/Original",first],["/Original/Sub",second]]){
    assert.equal(await get("a1",path,id),null);
    const h=await get("a1","/Retain"+path,id),d=await get("a2","/Target"+path,id);
    assert.ok(h&&d); assert.ok(sameFingerprint(await fingerprintMessage(h.id),await fingerprintMessage(d.id)));
    assert.ok(await folderExists("a1",path));
  }
  assert.equal(mock.calls.copy.length,2); assert.equal(mock.calls.move.length,2);
});

test("Same Message-ID in different source folders is preserved in mirrored retention",async()=>{
  msg("/Original/Sub",first,"Different content");
  const r=content(await move({batch_limit:10})); assert.equal(r.status,"completed");
  assert.equal(r.messages_verified,3); assert.ok(await get("a1","/Retain/Original",first));
  assert.ok(await get("a1","/Retain/Original/Sub",first));
});

test("Duplicate Message-ID within one folder is refused before writes",async()=>{
  msg("/Original",first,"Other content");
  assert.equal((await copy()).ok,false); assert.equal(creates.length,0); assert.equal(mock.calls.copy.length,0);
});

test("Initial destination must not exist, even if empty",async()=>{
  mock.createFolder("a2","/Target/Original");
  assert.equal((await copy()).ok,false); assert.equal(creates.length,0);
});

test("Resume cannot adopt an unrelated existing hierarchy or change the request",async()=>{
  assert.equal((await copy({resume:true})).ok,false);
  assert.equal(content(await copy()).status,"partial");
  assert.equal((await copy({resume:true,destination:"/Wrong"})).ok,false);
  assert.equal((await copy()).ok,false); assert.equal(mock.calls.copy.length,1);
});

test("Interrupted native copy is not repeated; reconcile then resume",async()=>{
  const native=messenger.messages.copy;
  messenger.messages.copy=async(...a)=>{await native(...a);throw Error("Lost acknowledgement");};
  const r=content(await copy()); assert.equal(r.status,"blocked"); assert.equal(r.messages_verified,0);
  assert.equal((await copy({resume:true})).ok,false); assert.equal(mock.calls.copy.length,1);
  const rec=(await listTransfers())[0]; assert.equal(rec.state,"pending_verification");
  assert.equal((await reconcileTransfer(rec.id)).status,"completed");
  messenger.messages.copy=native;
  const resumed=content(await copy({resume:true,batch_limit:10}));
  assert.equal(resumed.status,"completed"); assert.equal(mock.calls.copy.length,2);
});

test("Lost retirement acknowledgement is reconciled without repeating a move",async()=>{
  const native=messenger.messages.move;
  messenger.messages.move=async(...a)=>{await native(...a);throw Error("Lost retirement acknowledgement");};
  const r=content(await move()); assert.equal(r.status,"blocked"); assert.equal(r.messages_verified,0);
  assert.equal((await move({resume:true})).ok,false);
  const rec=(await listTransfers())[0]; assert.equal(rec.state,"removal_uncertain");
  assert.equal((await reconcileTransfer(rec.id)).status,"completed");
  messenger.messages.move=native;
  const resumed=content(await move({resume:true,batch_limit:10}));
  assert.equal(resumed.status,"completed"); assert.equal(mock.calls.move.length,2);
});

test("Folder creation is bounded separately from message batches",async()=>{
  TREE.maxCreates=1;
  const a=content(await copy()); assert.equal(a.status,"partial"); assert.equal(a.folders_created,1);
  assert.equal(mock.calls.copy.length,0);
  const b=content(await copy({resume:true})); assert.equal(b.folders_created,2);
  const c=content(await copy({resume:true,batch_limit:10})); assert.equal(c.status,"completed");
  assert.equal(creates.length,3);
});

test("Lost create acknowledgement is adopted only for durable intent and empty folder",async()=>{
  const native=messenger.folders.create;
  messenger.folders.create=async(...a)=>{await native(...a);throw Error("Lost create acknowledgement");};
  const r=content(await copy()); assert.equal(r.status,"blocked"); assert.equal(r.folders_created,0);
  assert.equal(creates.length,1);
  messenger.folders.create=native;
  const resumed=content(await copy({resume:true,batch_limit:10}));
  assert.equal(resumed.status,"completed"); assert.equal(creates.length,3);
});

test("Lost create acknowledgement with nonempty folder requires review",async()=>{
  const native=messenger.folders.create;
  messenger.folders.create=async(...a)=>{await native(...a);mock.addMessage("a2","/Target/Original",{headerMessageId:"unexpected"});throw Error("Lost acknowledgement");};
  assert.equal(content(await copy()).status,"blocked");
  messenger.folders.create=native;
  assert.equal(content(await copy({resume:true})).status,"blocked"); assert.equal(mock.calls.copy.length,0);
});

test("Unexpected source folder added after plan blocks resumption",async()=>{
  assert.equal(content(await copy()).status,"partial");
  mock.createFolder("a1","/Original/New");
  assert.equal((await copy({resume:true})).ok,false); assert.equal(mock.calls.copy.length,1);
});

test("New mail outside snapshot prevents completed hierarchy result",async()=>{
  assert.equal(content(await copy()).status,"partial");
  msg("/Original","new@example.invalid");
  const r=content(await copy({resume:true}));
  assert.equal(r.status,"blocked"); assert.equal(r.integrity_verified,false);
  assert.equal(r.messages_verified,2); assert.equal(mock.calls.copy.length,2);
});

test("Unexpected destination message prevents completed hierarchy result",async()=>{
  assert.equal(content(await copy()).status,"partial");
  mock.addMessage("a2","/Target/Original",{headerMessageId:"extra@example.invalid"});
  const r=content(await copy({resume:true})); assert.equal(r.status,"blocked"); assert.equal(r.integrity_verified,false);
});

test("Revoked permission for planned source descendant prevents resumed writes",async()=>{
  assert.equal(content(await copy()).status,"partial");
  await save({excludedFolders:[{accountId:"a1",path:"/Original/Sub"}]});
  assert.equal((await copy({resume:true})).ok,false); assert.equal(mock.calls.copy.length,1);
});

test("Invalid parameters and implicit retention are refused",async()=>{
  for(const extra of [{verified:false,batch_limit:1},{batch_limit:0},{batch_limit:11},{resume:"true"},{retention_folder:"/Retain"}]){
    assert.equal((await copy(extra)).ok,false);
  }
  assert.equal((await call("folder_move",args)).ok,false);
  assert.equal((await move({retention_folder:"/Original"})).ok,false);
  assert.equal(creates.length,0);
});

test("Verified hierarchy refuses overlapping transfer lock",async()=>{
  await withTransferLock(async()=>{assert.equal((await copy()).ok,false);});
  assert.equal(creates.length,0);
});

test("Unreadable or invalid durable plan fails closed",async()=>{
  await messenger.storage.local.set({[TREE_KEY]:{version:1}});
  assert.equal((await copy()).ok,false); assert.equal(creates.length,0);
});

test("Invisible source mail detected by count prevents starting plan",async()=>{
  mock.behaviour.queryBlind=h=>h.headerMessageId===second;
  assert.equal((await copy()).ok,false); assert.equal(creates.length,0);
});

test("Corrupted destination message never retires original",async()=>{
  messenger.messages.copy=async()=>{mock.addMessage("a2","/Target/Original",{headerMessageId:first,rawSource:Buffer.from("Subject: corrupt\r\n\r\nDifferent")});};
  const r=content(await move()); assert.equal(r.status,"blocked");
  assert.ok(await get("a1","/Original",first)); assert.equal(mock.calls.move.length,0);
});

test("Uncertain folder creation is never repeated when the folder is not visible",async()=>{
  let attempts=0;
  const native=messenger.folders.create;
  messenger.folders.create=async()=>{attempts++;throw Error("Uncertain native result");};
  assert.equal(content(await copy()).status,"blocked");
  messenger.folders.create=native;
  assert.equal(content(await copy({resume:true})).status,"blocked");
  assert.equal(attempts,1); assert.equal(creates.length,0); assert.equal(mock.calls.copy.length,0);
});

test("Lost cursor persistence after a completed move is recovered from the journal",async()=>{
  const set=messenger.storage.local.set;
  let failed=false;
  messenger.storage.local.set=async data=>{
    if (!failed && data[TREE_KEY]?.cursor===1) { failed=true; throw Error("Cursor write failed"); }
    return set(data);
  };
  const a=content(await move()); assert.equal(a.status,"blocked"); assert.equal(a.messages_verified,0);
  assert.equal(mock.calls.move.length,1);
  assert.equal((await listTransfers())[0].state,"completed");
  messenger.storage.local.set=set;
  const b=content(await move({resume:true,batch_limit:10})); assert.equal(b.status,"completed");
  assert.equal(mock.calls.copy.length,2); assert.equal(mock.calls.move.length,2);
});

test("Abandoning a plan is explicit and preserves all messages and journal entries",async()=>{
  assert.equal(content(await move()).status,"partial");
  const before=await listTransfers();
  const a=content(await move({resume:true,abandon_plan:true})); assert.equal(a.status,"abandoned"); assert.equal(a.plan_abandoned,true);
  assert.deepEqual(await listTransfers(),before); assert.equal(mock.calls.move.length,1);
  assert.equal((await move({resume:true})).ok,false);
  msg("/Other","other@example.invalid");
  const b=content(await copy({folder:"/Other"})); assert.equal(b.status,"completed");
  assert.equal(mock.calls.move.length,1);
});

test("Verified same-account copy uses individual copies and preserves source",async()=>{
  const r=content(await copy({destination_account:"a1",destination:"/Other",batch_limit:10}));
  assert.equal(r.status,"completed"); assert.ok(await get("a1","/Other/Original",first)); assert.ok(await get("a1","/Original",first));
  assert.equal(mock.calls.copy.length,2); assert.equal(mock.calls.move.length,0);
});

test("Expired folder preparation cannot start a late native creation",async()=>{
  TREE.budgetMs=500;
  const caps=messenger.folders.getFolderCapabilities;
  let release, entered=false;
  const gate=new Promise(resolve=>{release=resolve;});
  messenger.folders.getFolderCapabilities=async(...a)=>{entered=true;await gate;return caps(...a);};
  try {
    const r=content(await copy()); assert.equal(r.status,"blocked"); assert.equal(entered,true);
    assert.equal(nativeOrganisationPending(),1); assert.equal(creates.length,0);
    assert.equal((await copy({resume:true})).ok,false);
  } finally {
    release();
    for(let i=0;i<100 && nativeOrganisationPending();i++) await new Promise(resolve=>setImmediate(resolve));
    messenger.folders.getFolderCapabilities=caps;
  }
  assert.equal(creates.length,0); assert.equal(mock.calls.copy.length,0);
});

test("Recursive copy tolerates delayed visibility in each destination folder", async()=>{
  const hidden=new Map();
  mock.behaviour.queryBlind=h=>{
    if(h.folder.accountId!=="a2") return false;
    const n=(hidden.get(h.id)||0)+1;
    hidden.set(h.id,n);
    return n<=2;
  };
  const r=content(await copy({batch_limit:10}));
  assert.equal(r.status,"completed");
  assert.equal(r.messages_verified,2);
  assert.equal(mock.calls.copy.length,2);
});

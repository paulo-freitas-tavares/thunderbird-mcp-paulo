/* MCP for Thunderbird - Paulo Edition.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { install, fetchFrom } from "./mocks/messenger.js";
import { save } from "../src/settings.js";
import { HANDLERS, dispatch } from "../src/rpc.js";
import { withTransferLock } from "../src/transfer-lock.js";
import { nativeOrganisationPending } from "../src/transfer-native.js";
import "../src/handlers/filters.js";

const args = { account: "a1", name: "Synthetic filter", confirm: true };
let filter, calls;
beforeEach(async () => {
  install({accounts: [{id:"a1",name:"Local Folders",type:"none",folders:["/Test"]}]});
  globalThis.fetch = fetchFrom({});
  await save({accounts:{a1:true}, groups:{read:true,organise:true}, paused:false,
    allowedFolderTrees:{},excludedFolders:[],knownFolders:{}});
  filter = {account:"a1",name:args.name,position:1,enabled:false,temporary:false,
    unparseable:false,warnings:[],conditions:[],actions:[]};
  calls = [];
  messenger.pauloFilters = {
    read: async () => structuredClone(filter),
    delete: async (...a) => { calls.push(a); return {deleted:true,backup:{name:"test.dat",bytes:10}}; }
  };
});
const del = (patch={}) => HANDLERS.filter_delete({...args,...patch});
const refused = e => ["refused", "excluded", "not_enabled"].includes(e.code);

test("deletion passes exact native snapshot and returns backup", async () => {
  const r = await del();
  assert.equal(r.deleted,true);
  assert.deepEqual(calls,[["a1",args.name,JSON.stringify(filter)]]);
  assert.equal(r.backup.name,"test.dat");
});
test("confirmation must be literal true", async () => {
  for(const confirm of [undefined,false,"true",1,null]) await assert.rejects(del({confirm}),refused);
  assert.equal(calls.length,0);
});
test("enabled, temporary, unparseable, incomplete or changed identity refused", async () => {
  for(const patch of [{enabled:true},{temporary:true},{unparseable:true},{warnings:["bad"]},
    {warnings:undefined},{name:"Other"},{account:"a2"},{enabled:undefined}]) {
    const old = filter; filter = {...filter,...patch};
    await assert.rejects(del(),refused); filter=old;
  }
  assert.equal(calls.length,0);
});
test("permission restrictions refuse deletion before native write", async () => {
  for(const [patch,reset] of [[{paused:true},{paused:false}],
    [{groups:{organise:false}},{groups:{organise:true}}],
    [{groups:{read:false}},{groups:{read:true}}],
    [{accounts:{a1:false}},{accounts:{a1:true}}],
    [{allowedFolderTrees:{a1:["/Test"]}},{allowedFolderTrees:{}}],
    [{excludedFolders:[{accountId:"a1",path:"/Test"}]},{excludedFolders:[]}],
    [{knownFolders:{a1:{"/Test":true}}},{knownFolders:{}}]]) {
    await save(patch); await assert.rejects(del(),refused); await save(reset);
  }
  assert.equal(calls.length,0);
});
test("permissions revoked during inspection refuse deletion", async () => {
  messenger.pauloFilters.read = async () => {await save({groups:{organise:false}}); return filter;};
  await assert.rejects(del(),refused); assert.equal(calls.length,0);
});
test("shared transfer lock refuses simultaneous filter deletion", async () => {
  await withTransferLock(async () => {await assert.rejects(del(),refused);});
  assert.equal(calls.length,0);
});
test("native operation is tracked and cannot be invoked concurrently", async () => {
  let release, enter; const started=new Promise(r=>enter=r), gate=new Promise(r=>release=r);
  messenger.pauloFilters.delete=async()=>{enter(); await gate; return {deleted:true};};
  const work=del(); await started;
  try {assert.equal(nativeOrganisationPending(),1);await assert.rejects(del(),refused);}
  finally {release();await work;}
  assert.equal(nativeOrganisationPending(),0);
});
test("native failure is surfaced without automatic retry", async () => {
  messenger.pauloFilters.delete=async(...a)=>{calls.push(a);throw new Error("save failed");};
  await assert.rejects(del(), e=>e.code==="thunderbird_error" && /inspect/i.test(e.message));
  assert.equal(calls.length,1);
});
test("RPC feature gate and permission policy recognise new tool", async () => {
  const r=await dispatch({id:"d1",tool:"filter_delete",args});
  assert.equal(r.ok,true);assert.equal(r.content.deleted,true);
  delete messenger.pauloFilters.delete;
  const r2=await dispatch({id:"d2",tool:"filter_delete",args});
  assert.equal(r2.error.code,"not_supported");
});

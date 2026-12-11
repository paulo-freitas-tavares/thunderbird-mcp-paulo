/* MCP for Thunderbird - Paulo Edition.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../api/pauloFilters/implementation.js", import.meta.url), "utf8");
const flags = { Trash: 1, Junk: 2, Queue: 4, Virtual: 8 };

function fixture() {
  const server = { key: "server1", type: "none" };
  const root = { isServer: true, server, subFolders: [], name: "root", URI: "mailbox://root" };
  server.rootFolder = root;
  const folders = new Map();
  function folder(parent, name, bits = 0, canFileMessages = true) {
    const f = { parent, name, flags: bits, canFileMessages, server, subFolders: [], URI: parent.URI + "/" + name };
    parent.subFolders.push(f);
    folders.set(f.URI, f);
    return f;
  }
  const trash = folder(root, "Trash", flags.Trash);
  const junk = folder(root, "Spam", flags.Junk);
  const queue = folder(root, "Outbox", flags.Queue);
  const virtual = folder(root, "Virtual", flags.Virtual);
  folder(trash, "Child"); folder(junk, "Child"); folder(queue, "Child"); folder(virtual, "Child");
  folder(root, "NoFile", 0, false);
  const account = { key: "a1", incomingServer: server };
  const accounts = [account];
  const filters = [];
  server.canHaveFilters = true;
  server.getFilterList = () => ({ get filterCount(){return filters.length;}, getFilterAt:i=>filters[i] });
  const sandbox = { ChromeUtils: { importESModule(uri) {
    if (uri.includes("ExtensionCommon")) return { ExtensionCommon: { ExtensionAPI: class {} } };
    if (uri.includes("MailServices")) return { MailServices: { accounts: { accounts, getAccount: id => id === "a1" ? account : null } } };
    return { MailUtils: { getExistingFolder: uri => folders.get(uri) } };
  } }, Components: { interfaces: { nsMsgFolderFlags: flags, nsMsgFilterAction: { MoveToFolder: 1, CopyToFolder: 16, MarkRead: 4, MarkFlagged: 7, AddTag: 17, Custom: 21 } } } };
  vm.runInNewContext(source, sandbox);
  const api = new sandbox.pauloFilters().getAPI({}).pauloFilters;
  function append(path, type) {
    const actions = [];
    sandbox.appendNativeActions({ createAction: () => ({}), appendAction: a => actions.push(a) }, [{ type, destinationAccount: "a1", destinationPath: path, targetFolderUri: root.URI + path }]);
    return actions;
  }
  return { api, append, accounts, filters };
}

test("native filter destinations allow Trash and Junk, including children", async () => {
  const f = fixture();
  for (const path of ["/Trash", "/Trash/Child", "/Spam", "/Spam/Child"]) {
    const resolved = await f.api.resolveFolder("a1", path);
    assert.equal(resolved.path, path);
    for (const type of ["move", "copy"]) {
      const actions = f.append(path, type);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].targetFolderUri, resolved.uri);
      assert.equal(actions[0].type, type === "move" ? 1 : 16);
    }
  }
});

test("native filter destinations reject Queue, Virtual, children and non-fileable folders", async () => {
  const f = fixture();
  for (const path of ["/Outbox", "/Outbox/Child", "/Virtual", "/Virtual/Child", "/NoFile"]) {
    await assert.rejects(f.api.resolveFolder("a1", path), /Unsupported|identity/);
    for (const type of ["move", "copy"]) assert.throws(() => f.append(path, type), /Unsupported|changed/);
  }
});

function filterWith(action, extra={}) {
  return {enabled:false, temporary:false, unparseable:false, actionCount:1,getActionAt:()=>action,...extra};
}
test("folder dependency check includes disabled filters and descendants", async()=>{
  const f=fixture();assert.equal(await f.api.noFolderReferences("a1","/Trash"),true);
  f.filters.push(filterWith({type:1,targetFolderUri:"mailbox://root/Trash/Child"}));
  assert.equal(await f.api.noFolderReferences("a1","/Trash"),false);
  assert.equal(await f.api.noFolderReferences("a1","/Spam"),true);
});
test("folder dependency check includes other accounts",async()=>{
  const f=fixture();f.accounts.push({key:"a2",incomingServer:{key:"server2",canHaveFilters:true,getFilterList:()=>({filterCount:1,getFilterAt:()=>filterWith({type:16,targetFolderUri:"mailbox://root/Spam/Child"})})}});
  assert.equal(await f.api.noFolderReferences("a1","/Spam"),false);
});
test("unknown filter dependency fails closed",async()=>{
  const f=fixture();
  for(const entry of [filterWith({type:21}),filterWith({type:1,targetFolderUri:"unknown"}),filterWith({type:7},{unparseable:true})]){
    f.filters.splice(0,1,entry);await assert.rejects(f.api.noFolderReferences("a1","/Spam"));
  }
});

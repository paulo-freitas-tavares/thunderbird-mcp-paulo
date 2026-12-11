/* MCP for Thunderbird - Paulo Edition. SPDX-License-Identifier: GPL-3.0-or-later */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../api/pauloFilters/implementation.js',import.meta.url),'utf8');
const pending=0xc1f30001;
function fixture(type='none') {
  const server={key:'s1',type};
  const root={name:'root',isServer:true,server,subFolders:[]};server.rootFolder=root;
  const calls=[];
  const f={calls,server,root,result:{},error:null};
  function folder(parent,name,flags=0) {
    const child={name,server,parent,flags,subFolders:[],canFileMessages:true,
      QueryInterface(iface){assert.equal(iface,'local');return this;},
      getDatabaseWithReparse(listener,win){calls.push([name,listener,win]);if(f.error)throw f.error;return f.result;},
      updateFolder(){throw Error('updateFolder forbidden');}};
    parent.subFolders.push(child);return child;
  }
  f.trash=folder(root,'Trash',1);f.target=folder(f.trash,'Teste IMAP Recuperados');
  f.virtual=folder(root,'Virtual',8);folder(f.virtual,'Child');f.queue=folder(root,'Outbox',4);folder(f.queue,'Child');
  f.account={key:'a1',incomingServer:server};f.accounts=[f.account];f.folder=folder;
  const sandbox={ChromeUtils:{importESModule(uri){if(uri.includes('ExtensionCommon'))return {ExtensionCommon:{ExtensionAPI:class{}}};if(uri.includes('MailServices'))return {MailServices:{accounts:{accounts:f.accounts,getAccount:id=>id==='a1'?f.account:null}}};return {MailUtils:{}};}},Components:{interfaces:{nsMsgFolderFlags:{Trash:1,Virtual:8,Queue:4},nsIMsgLocalMailFolder:'local'},results:{NS_ERROR_NOT_INITIALIZED:pending}}};
  vm.runInNewContext(source,sandbox);f.api=new sandbox.pauloFilters().getAPI({}).pauloFilters;f.open=(path='/Trash/Teste IMAP Recuperados',account='a1')=>f.api.initialiseLocalFolderIndex(account,path);return f;
}
test('native local index uses the proven getDatabaseWithReparse call only',async()=>{const f=fixture();assert.equal(await f.open(),'ready');assert.deepEqual(f.calls,[['Teste IMAP Recuperados',null,null]]);});
test('native pending exception and null database are not readiness',async()=>{const f=fixture();f.error={result:pending|0};assert.equal(await f.open(),'pending');f.error=null;f.result=null;assert.equal(await f.open(),'pending');});
test('native unexpected failure is not treated as pending',async()=>{const f=fixture();f.error=Error('disk error');await assert.rejects(f.open(),/disk error/);});
test('IMAP does not invoke local reparse or updateFolder',async()=>{const f=fixture('imap');assert.equal(await f.open(),'unsupported');assert.deepEqual(f.calls,[]);});
test('native folder lookup refuses wrong account, root, invalid, virtual, queue and missing paths',async()=>{const f=fixture();for(const path of ['/','/Trash/../Other','/Virtual/Child','/Outbox/Child','/Trash/Missing','/trash/Teste IMAP Recuperados'])await assert.rejects(f.open(path));await assert.rejects(f.open('/Trash','wrong'));assert.deepEqual(f.calls,[]);});
test('native lookup refuses ambiguous sibling names, shared server and non-fileable folder',async()=>{const f=fixture();f.target.canFileMessages=false;await assert.rejects(f.open());f.target.canFileMessages=true;f.accounts.push({key:'a2',incomingServer:f.server});await assert.rejects(f.open());f.accounts.pop();f.folder(f.trash,'teste imap recuperados');await assert.rejects(f.open());assert.deepEqual(f.calls,[]);});

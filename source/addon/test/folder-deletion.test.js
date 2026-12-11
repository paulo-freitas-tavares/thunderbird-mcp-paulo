/* MCP for Thunderbird - Paulo Edition. SPDX-License-Identifier: GPL-3.0-or-later */
import test from 'node:test';
import assert from 'node:assert/strict';
import { HANDLERS } from '../src/rpc.js';
import '../src/handlers/folders.js';
import { DELETE_JOURNAL } from '../src/folder-deletion-journal.js';
import { assertHierarchyUnreserved } from '../src/transfer-reservations.js';
import { DELETE_LIMITS } from '../src/folder-deletion.js';

// Keep read-only retries fast in the mock environment.
DELETE_LIMITS.verificationDelays=[0,1,1,1];

function fixture() {
  const account='a1';
  const folder=(id,path,specialUse=[])=>({id,path,name:path.split('/').at(-1),accountId:account,specialUse});
  const folders=[folder('f1','/Test'),folder('f2','/Test/Child'),folder('trash','/Trash',['trash']),folder('inbox','/INBOX',['inbox'])];
  const messages=[{id:1,folderId:'f1',headerMessageId:'one@example.invalid',raw:'From: test@example.invalid\r\nSubject: one\r\n\r\nBody one'}, {id:2,folderId:'f2',headerMessageId:'two@example.invalid',raw:'From: test@example.invalid\r\nSubject: two\r\n\r\nBody two'}];
  const stored={settings:{accounts:{a1:true},groups:{read:true,organise:true},paused:false,excludedFolders:[],knownFolders:{},allowedFolderTrees:{},instance:'12345678901234567890123456789012'}};
  const calls=[];
  const f={account,folders,messages,stored,calls,references:false,failWrite:false,corrupt:false,failJournal:false};
  globalThis.messenger={
    storage:{local:{get:async k=>Object.hasOwn(stored,k)?{[k]:structuredClone(stored[k])}:{},set:async p=>{if(f.failJournal&&Object.hasOwn(p,DELETE_JOURNAL))throw Error('Storage failure');Object.assign(stored,structuredClone(p));}}},
    folders:{query:async()=>structuredClone(folders),getFolderCapabilities:async()=>({canBeDeleted:true,canAddSubfolders:true}),getFolderInfo:async id=>({totalMessageCount:messages.filter(m=>m.folderId===id).length}),move:async(id,target)=>{
      assert.equal(stored[DELETE_JOURNAL].at(-1).state,'started');calls.push([id,target]);
      if(f.failWrite)throw Error('Native uncertain');
      for(const x of folders)if(x.path==='/Test'||x.path.startsWith('/Test/'))x.path='/Trash'+x.path;
      if(f.corrupt)messages[0].raw+=' changed';
      return structuredClone(folders.find(x=>x.id===id));
    }},
    messages:{query:async({folderId})=>({messages:messages.filter(m=>m.folderId===folderId).map(m=>({...m,folder:structuredClone(folders.find(x=>x.id===folderId))}))}),getRaw:async id=>new Blob([messages.find(m=>m.id===id).raw])},
    pauloFilters:{noFolderReferences:async()=>!f.references}
  };
  f.preview=(over={})=>HANDLERS.folder_delete_preview({account,folder:'/Test',...over},{});
  f.execute=(p,over={})=>HANDLERS.folder_delete({account,folder:'/Test',preview_id:p.preview_id,confirm:true,...over},{});
  return f;
}
test('preview inventories messages without native mutation; approved move verified and journalled',async()=>{
  const f=fixture(),p=await f.preview();assert.equal(p.folder_count,2);assert.equal(p.message_count,2);assert.equal(p.destination,'/Trash/Test');assert.deepEqual(f.calls,[]);assert.equal(f.stored[DELETE_JOURNAL],undefined);
  const r=await f.execute(p);assert.equal(r.success,true);assert.equal(r.integrity_verified,true);assert.deepEqual(f.calls,[['f1','trash']]);assert.equal(f.stored[DELETE_JOURNAL][0].state,'completed');assert.ok(f.folders.some(x=>x.path==='/Trash/Test/Child'));await assert.rejects(f.execute(p));assert.equal(f.calls.length,1);
});
test('confirmation and exact preview identity required',async()=>{const f=fixture(),p=await f.preview();await assert.rejects(f.execute(p,{confirm:false}));await assert.rejects(f.execute(p,{folder:'/Test/Child'}));assert.deepEqual(f.calls,[]);});
test('changed message content with same Message-ID and count blocks move',async()=>{const f=fixture(),p=await f.preview();f.messages[0].raw+='changed';await assert.rejects(f.execute(p),/changed/);assert.deepEqual(f.calls,[]);});
test('new subfolder or message blocks move',async()=>{const f=fixture(),p=await f.preview();f.folders.push({id:'extra',accountId:'a1',name:'Extra',path:'/Test/Extra',specialUse:[]});await assert.rejects(f.execute(p),/changed/);assert.deepEqual(f.calls,[]);});
test('special folders, root, excluded account and collision are refused',async()=>{const f=fixture();for(const path of ['/','/INBOX','/Trash'])await assert.rejects(f.preview({folder:path}));f.stored.settings.excludedFolders=[{accountId:'a1',path:'/Test/Child'}];await assert.rejects(f.preview());f.stored.settings.excludedFolders=[];f.folders.push({id:'c',accountId:'a1',name:'Test',path:'/Trash/Test',specialUse:[]});await assert.rejects(f.preview(),/collision/);assert.deepEqual(f.calls,[]);});
test('filter dependencies and failed inspection block preview and execution',async()=>{const f=fixture();f.references=true;await assert.rejects(f.preview(),/filter/);f.references=false;const p=await f.preview();f.references=true;await assert.rejects(f.execute(p),/filter/);assert.deepEqual(f.calls,[]);});
test('revoked permission after preview blocks execution',async()=>{const f=fixture(),p=await f.preview();f.stored.settings.groups.organise=false;await assert.rejects(f.execute(p));assert.deepEqual(f.calls,[]);});
test('failed journal write prevents native move',async()=>{const f=fixture(),p=await f.preview();f.failJournal=true;await assert.rejects(f.execute(p),/Storage/);assert.deepEqual(f.calls,[]);});
test('uncertain native result blocks overlapping writes and further deletion',async()=>{const f=fixture(),p=await f.preview();f.failWrite=true;const r=await f.execute(p);assert.equal(r.status,'uncertain');assert.equal(f.stored[DELETE_JOURNAL][0].state,'uncertain');await assert.rejects(f.preview(),/Unresolved/);await assert.rejects(assertHierarchyUnreserved([{account:'a1',folder:'/Trash/Test/Child'}]),/Unresolved/);assert.equal(f.calls.length,1);});
test('destination content mismatch never reports successful deletion',async()=>{const f=fixture(),p=await f.preview();f.corrupt=true;const r=await f.execute(p);assert.equal(r.success,false);assert.equal(r.status,'uncertain');assert.equal(f.calls.length,1);});
test('expired preview cannot execute',async()=>{const old=DELETE_LIMITS.ttlMs;DELETE_LIMITS.ttlMs=0;try{const f=fixture(),p=await f.preview();await assert.rejects(f.execute(p),/expired/);assert.deepEqual(f.calls,[]);}finally{DELETE_LIMITS.ttlMs=old;}});
test('unresolved deletion journal survives loss of in-memory preview',async()=>{const f=fixture();f.stored[DELETE_JOURNAL]=[{id:'previous',account:'a1',source:'/Test',destination:'/Trash/Test',state:'started'}];await assert.rejects(f.preview(),/Unresolved/);assert.deepEqual(f.calls,[]);});
test('unfinished verified hierarchy plan without individual transfers blocks deletion',async()=>{
  const f=fixture();f.stored.pauloVerifiedTreeV1={version:1,id:'00000000-0000-0000-0000-000000000001',spec:{account:'a1',folder:'/Test',target:'a1',destination:'/',root:'/Test',retention:null,retained:null,copy:true},folders:[{path:'/Test',messages:['one@example.invalid']}],created:0,cursor:0,intent:null,finalized:false,abandoned:false};
  // Invalid overlapping spec must also fail closed. Use a valid unrelated destination.
  f.stored.pauloVerifiedTreeV1.spec.destination='/Other';f.stored.pauloVerifiedTreeV1.spec.root='/Other/Test';
  await assert.rejects(f.preview(),/unfinished verified hierarchy plan/);assert.deepEqual(f.calls,[]);
});
test('message altered after durable intent is refused before invocation',async()=>{
  const f=fixture(),p=await f.preview();const set=messenger.storage.local.set;
  messenger.storage.local.set=async patch=>{await set(patch);if(patch[DELETE_JOURNAL]?.at(-1).state==='started')f.messages[0].raw+='new content';};
  await assert.rejects(f.execute(p),/changed/);assert.deepEqual(f.calls,[]);assert.equal(f.stored[DELETE_JOURNAL][0].state,'not_invoked');
});
test('unknown or unreadable deletion journal refuses overlapping writes',async()=>{
  const f=fixture();f.stored[DELETE_JOURNAL]={bad:true};await assert.rejects(f.preview(),/journal/);assert.deepEqual(f.calls,[]);
});

const reconcile=(f,p,over={})=>HANDLERS.folder_delete_reconcile({account:f.account,operation_id:p.preview_id,...over},{});
test('identical and nonidentical duplicate Message-IDs retain all exemplars',async()=>{
  const f=fixture();f.messages.push({...f.messages[0],id:3},{...f.messages[0],id:4,raw:f.messages[0].raw+' different'});
  const p=await f.preview();assert.equal(p.message_count,4);
  const move=messenger.folders.move;messenger.folders.move=async(...args)=>{await move(...args);f.messages.reverse();return undefined;};
  const r=await f.execute(p);assert.equal(r.success,true);assert.equal(r.message_count,4);assert.equal(f.calls.length,1);
});
test('missing duplicate exemplar refuses verification',async()=>{
  const f=fixture();f.messages.push({...f.messages[0],id:3});const p=await f.preview();
  const move=messenger.folders.move;messenger.folders.move=async(...args)=>{await move(...args);f.messages.pop();};
  const r=await f.execute(p);assert.equal(r.status,'uncertain');assert.equal(r.verification_stage,'destination_inventory_differs');assert.equal(f.calls.length,1);
});
test('repeated numeric message identity in one enumeration fails closed',async()=>{
  const f=fixture();f.messages.push({...f.messages[0]});await assert.rejects(f.preview(),/numeric message identity/);assert.equal(f.calls.length,0);
});
test('post-move unknown count is retried without another native move',async()=>{
  const f=fixture(),p=await f.preview();let reads=0;const info=messenger.folders.getFolderInfo;
  messenger.folders.getFolderInfo=async id=>f.calls.length && reads++<2?{totalMessageCount:null}:info(id);
  const r=await f.execute(p);assert.equal(r.success,true);assert.ok(reads>2);assert.equal(f.calls.length,1);
});
test('reconciliation resolves old uncertain journal without moving again',async()=>{
  const f=fixture(),p=await f.preview();const info=messenger.folders.getFolderInfo;
  messenger.folders.getFolderInfo=async id=>f.calls.length?{totalMessageCount:null}:info(id);
  const r=await f.execute(p);assert.equal(r.status,'uncertain');assert.equal(f.calls.length,1);
  const old=f.stored[DELETE_JOURNAL][0];delete old.native_outcome;delete old.verification_stage;
  messenger.folders.getFolderInfo=info;
  const rr=await reconcile(f,p);assert.equal(rr.success,true);assert.equal(rr.reconciled,true);assert.equal(f.stored[DELETE_JOURNAL][0].state,'completed');assert.equal(f.calls.length,1);
  await assertHierarchyUnreserved([{account:'a1',folder:'/Trash/Test'}]);await assert.rejects(reconcile(f,p));
});
test('reconciliation preserves native acknowledgement and refuses altered destination',async()=>{
  const f=fixture(),p=await f.preview();f.corrupt=true;const r=await f.execute(p);assert.equal(r.native_outcome,'acknowledged');
  const rr=await reconcile(f,p);assert.equal(rr.success,false);assert.equal(f.stored[DELETE_JOURNAL][0].state,'uncertain');assert.equal(f.calls.length,1);
  f.messages[0].raw=f.messages[0].raw.replace(' changed','');const ok=await reconcile(f,p);assert.equal(ok.success,true);assert.equal(f.stored[DELETE_JOURNAL][0].native_outcome,'acknowledged');
});
test('reconciliation never releases reservation while source remains or access is revoked',async()=>{
  const f=fixture(),p=await f.preview();f.failWrite=true;await f.execute(p);
  assert.equal((await reconcile(f,p)).success,false);f.stored.settings.groups.read=false;await assert.rejects(reconcile(f,p));assert.equal(f.stored[DELETE_JOURNAL][0].state,'uncertain');assert.equal(f.calls.length,1);
});
test('Trash inherited flag on moved descendants does not prevent verification',async()=>{
  const f=fixture(),p=await f.preview();const move=messenger.folders.move;messenger.folders.move=async(...args)=>{await move(...args);for(const x of f.folders)if(x.path.startsWith('/Trash/Test'))x.specialUse=['trash'];};
  assert.equal((await f.execute(p)).success,true);assert.equal(f.calls.length,1);
});

test('post-move unavailable local indexes are initialised once for each folder and verified',async()=>{
  const f=fixture(),p=await f.preview();const info=messenger.folders.getFolderInfo;const ready=new Set(),started=[];
  messenger.folders.getFolderInfo=async id=>f.calls.length&&!ready.has(id)?{totalMessageCount:null}:info(id);
  messenger.pauloFilters.initialiseLocalFolderIndex=async(account,path)=>{assert.equal(account,'a1');assert.ok(path.startsWith('/Trash/Test'));started.push(path);ready.add(f.folders.find(x=>x.path===path).id);return 'pending';};
  const r=await f.execute(p);assert.equal(r.success,true);assert.equal(r.message_count,2);assert.deepEqual(started,['/Trash/Test','/Trash/Test/Child']);assert.equal(f.calls.length,1);
});
test('reconciliation initialises unavailable local index without another move',async()=>{
  const f=fixture(),p=await f.preview();const info=messenger.folders.getFolderInfo;let ready=false,calls=0;
  messenger.folders.getFolderInfo=async id=>f.calls.length&&!ready?{totalMessageCount:null}:info(id);
  assert.equal((await f.execute(p)).status,'uncertain');
  messenger.pauloFilters.initialiseLocalFolderIndex=async()=>{calls++;ready=true;return 'pending';};
  assert.equal((await reconcile(f,p)).success,true);assert.equal(calls,1);assert.equal(f.calls.length,1);
});
test('unsupported index repair cannot convert an unknown count into zero',async()=>{
  const f=fixture(),p=await f.preview();const info=messenger.folders.getFolderInfo;let calls=0;
  messenger.folders.getFolderInfo=async id=>f.calls.length?{totalMessageCount:null}:info(id);
  messenger.pauloFilters.initialiseLocalFolderIndex=async()=>{calls++;return 'unsupported';};
  assert.equal((await f.execute(p)).status,'uncertain');assert.equal(calls,1);assert.equal(f.calls.length,1);
});
test('no automatic index repair for valid counts or changed destination content',async()=>{
  const f=fixture(),p=await f.preview();let calls=0;f.corrupt=true;
  messenger.pauloFilters.initialiseLocalFolderIndex=async()=>{calls++;return 'ready';};
  assert.equal((await f.execute(p)).status,'uncertain');assert.equal(calls,0);assert.equal(f.calls.length,1);
});
test('revoked permission prevents native index initialisation',async()=>{
  const f=fixture(),p=await f.preview();const info=messenger.folders.getFolderInfo;let calls=0;
  messenger.folders.getFolderInfo=async id=>{if(f.calls.length){f.stored.settings.groups.organise=false;return {totalMessageCount:null};}return info(id);};
  messenger.pauloFilters.initialiseLocalFolderIndex=async()=>{calls++;return 'ready';};
  assert.equal((await f.execute(p)).status,'uncertain');assert.equal(calls,0);assert.equal(f.calls.length,1);
});

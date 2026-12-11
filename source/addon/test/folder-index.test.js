/* MCP for Thunderbird - Paulo Edition. SPDX-License-Identifier: GPL-3.0-or-later */
import test from 'node:test';
import assert from 'node:assert/strict';
import {indexedFolderInfo,INDEX_POLL_DELAYS} from '../src/folder-index.js';
import {newRun,TIMEOUT} from '../src/handlers/read.js';
INDEX_POLL_DELAYS.splice(0,INDEX_POLL_DELAYS.length,0,1,1,1);
const folder={accountId:'a1',path:'/Trash/Test',id:'f1'};
function fixture(status='pending') {
  const f={calls:0,reads:0,auth:0,readyAt:Infinity,throwInfo:false};
  globalThis.messenger={folders:{getFolderInfo:async()=>{f.reads++;if(f.reads>=f.readyAt)return {totalMessageCount:10};if(f.throwInfo)throw Error('uninitialised');return {totalMessageCount:null};}},pauloFilters:{initialiseLocalFolderIndex:async()=>{f.calls++;return status;}}};
  f.read=(run)=>indexedFolderInfo(run,folder,async()=>{f.auth++;});return f;
}
test('index readiness requires a real count after a delayed reparse',async()=>{const f=fixture();f.readyAt=4;f.throwInfo=true;assert.equal((await f.read(newRun(1000))).totalMessageCount,10);assert.equal(f.calls,1);assert.equal(f.reads,4);});
test('per-run index initialisation is not repeated when the index remains unavailable',async()=>{const f=fixture('ready'),run=newRun(1000);assert.equal((await f.read(run)).totalMessageCount,null);assert.equal((await f.read(run)).totalMessageCount,null);assert.equal(f.calls,1);});
test('an expired inspection budget prevents native invocation',async()=>{const f=fixture();assert.equal(await f.read(newRun(0)),TIMEOUT);assert.equal(f.calls,0);});
test('authorisation is checked again after asynchronous initialisation',async()=>{const f=fixture();let auth=0;await assert.rejects(indexedFolderInfo(newRun(1000),folder,async()=>{if(++auth>1)throw Error('revoked');}),/revoked/);assert.equal(f.calls,1);assert.equal(f.reads,1);});

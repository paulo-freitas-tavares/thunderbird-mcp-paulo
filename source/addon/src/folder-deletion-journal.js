/* MCP for Thunderbird - Paulo Edition. SPDX-License-Identifier: GPL-3.0-or-later */
import { fail } from './errors.js';
export const DELETE_JOURNAL = 'pauloFolderDeletionV1';
const states = new Set(['started','completed','uncertain','not_invoked']);
const validPath = p => typeof p === 'string' && p.startsWith('/') && p.length > 1;
export async function deletionRecords() {
  let data;
  try { data = (await messenger.storage.local.get(DELETE_JOURNAL))[DELETE_JOURNAL]; }
  catch { fail('refused','Folder deletion journal unavailable.'); }
  if (data === undefined) return [];
  if (!Array.isArray(data) || data.length > 1000 || data.some(r => !r ||
    typeof r.id !== 'string' || typeof r.account !== 'string' || !validPath(r.source) ||
    !validPath(r.destination) || !states.has(r.state))) fail('refused','Folder deletion journal unavailable or invalid.');
  return data;
}
export async function assertDeletionUnreserved(locations) {
  const overlap = (a,b) => { a=a.toLowerCase(); b=b.toLowerCase(); return a===b || a==='/' || b==='/' || a.startsWith(b+'/') || b.startsWith(a+'/'); };
  for (const r of await deletionRecords()) {
    if (!['started','uncertain'].includes(r.state)) continue;
    if (locations.some(e=>e.account===r.account && [r.source,r.destination].some(p=>overlap(p,e.folder))))
      fail('refused','Unresolved folder deletion; inspect both locations before further organisation.');
  }
}
export async function recordDeletion(record, initial=false) {
  const records = await deletionRecords();
  const index = records.findIndex(r=>r.id===record.id);
  if (initial) {
    if (index!==-1 || records.length>=1000) fail('refused','Folder deletion journal capacity or duplicate intent.');
    records.push(record);
  } else {
    if (index===-1 || records[index].state!=='started') fail('refused','Folder deletion intent unavailable.');
    records[index]=record;
  }
  await messenger.storage.local.set({[DELETE_JOURNAL]:records});
}

// Release a reservation only after independent verification. Never overwrite
// terminal records or a record changed since inspection.
export async function reconcileDeletionRecord(expected) {
  const records=await deletionRecords();
  const i=records.findIndex(r=>r.id===expected.id);
  if(i<0 || !['started','uncertain'].includes(records[i].state) || JSON.stringify(records[i])!==JSON.stringify(expected)) fail('refused','Deletion journal changed during reconciliation.');
  records[i]={...records[i],state:'completed',reconciled_at:new Date().toISOString(),updated_at:new Date().toISOString()};
  await messenger.storage.local.set({[DELETE_JOURNAL]:records});
}

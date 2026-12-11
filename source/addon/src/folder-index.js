/* MCP for Thunderbird - Paulo Edition. SPDX-License-Identifier: GPL-3.0-or-later */
import { call, TIMEOUT } from './handlers/read.js';

// A reparse is an index maintenance action, not a message transfer. A single
// attempt per folder and verification run, with bounded observation afterwards.
// Do not treat an unavailable count as zero or a native "ready" as evidence.
const attempted = new WeakMap();
export const INDEX_POLL_DELAYS = [0,100,250,500,1000,2000,3000];
const valid = info => Number.isSafeInteger(info?.totalMessageCount) && info.totalMessageCount>=0;
const tb = () => globalThis.messenger;

async function info(run,folder) {
  try { return await call(run,()=>tb().folders.getFolderInfo(folder.id)); }
  catch { return undefined; }
}

export async function indexedFolderInfo(run,folder,authorise) {
  let value=await info(run,folder);
  if(valid(value) || value===TIMEOUT || run.timedOut) return value;
  if(typeof tb().pauloFilters?.initialiseLocalFolderIndex!=='function') return value;
  let seen=attempted.get(run);
  if(!seen) { seen=new Set();attempted.set(run,seen); }
  const key=JSON.stringify([folder.accountId,folder.path]);
  if(seen.has(key)) return value;
  await authorise();
  if(run.timedOut || Date.now()>=run.deadline) return TIMEOUT;
  seen.add(key);
  // The native helper rejects ambiguous, virtual and queue folders and does
  // nothing for IMAP. Never fall back to updateFolder or repeat a native move.
  let status;
  try { status=await call(run,()=>tb().pauloFilters.initialiseLocalFolderIndex(folder.accountId,folder.path)); }
  catch { return value; }
  if(status!=='ready' && status!=='pending') return value;
  for(const delay of INDEX_POLL_DELAYS) {
    if(run.timedOut || Date.now()+delay>=run.deadline) break;
    if(delay) await new Promise(resolve=>setTimeout(resolve,delay));
    await authorise();
    value=await info(run,folder);
    if(valid(value) || value===TIMEOUT || run.timedOut) return value;
  }
  return value;
}

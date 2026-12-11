/* MCP for Thunderbird - Paulo Edition. SPDX-License-Identifier: GPL-3.0-or-later */
import { load } from './settings.js';
import { fail } from './errors.js';
import { assertAccountEnabled, assertFolderAllowed, assertFutureFolderAllowed } from './policy.js';
import { assertHierarchyUnreserved } from './transfer-reservations.js';
import { assertTreePlanUnreserved } from './transfer-tree.js';
import { recordDeletion, deletionRecords, reconcileDeletionRecord } from './folder-deletion-journal.js';
import { trackOrganisationWrite } from './organisation-lock.js';
import { call, newRun, TIMEOUT } from './handlers/read.js';
import { endList } from './ids.js';
import { fingerprintMessage, sameFingerprint } from './transfer-integrity.js';
import { indexedFolderInfo } from './folder-index.js';

// Deliberately bounded: a native move is not a transactional IMAP operation.
export const DELETE_LIMITS = { maxFolders:100, maxMessages:200, budgetMs:25000, ttlMs:600000, maxPreviews:10, verificationDelays:[0,250,500,1000,2000,3000] };
const previews = new Map();
const tb = () => globalThis.messenger;
const within = (p,r) => p===r || p.startsWith(r+'/');
const physical = f => f && !f.isRoot && !f.isVirtual && !f.isUnified && !f.isTag;
const refuse = message => fail('refused',message);
const canonical = x => JSON.stringify(x);
async function read(run, fn, options) {
  const v=await call(run,fn,options);
  if (v===TIMEOUT) refuse('Folder deletion inspection timed out; no automatic retry.');
  return v;
}
async function settings(account,run) {
  const s=await read(run,load);
  if (s.paused || !s.groups?.read || !s.groups?.organise) refuse('Folder deletion requires read and organise permissions.');
  assertAccountEnabled(account,s);
  // Avoid moving a grant root or hiding a newly moved folder.
  if (Object.hasOwn(s.allowedFolderTrees||{},account) || Object.hasOwn(s.knownFolders||{},account) ||
      (s.excludedFolders||[]).some(e=>e.accountId===account)) refuse('Folder deletion requires unrestricted access to the selected account.');
  return s;
}
function validateArgs(args) {
  if (typeof args.account!=='string' || !args.account || typeof args.folder!=='string' ||
      !args.folder.startsWith('/') || args.folder==='/' || args.folder.slice(1).split('/').some(p=>!p || p==='.' || p==='..' || /[\\\x00-\x1f\x7f]/.test(p)))
    fail('invalid_argument','An exact non-root folder path is required.');
}
function trashRoots(all) {
  return all.filter(f=>physical(f) && f.specialUse?.includes('trash') && !all.some(p=>p.path!==f.path && within(f.path,p.path) && p.specialUse?.includes('trash')));
}
function unique(all,path) {
  const matches=all.filter(f=>f.path.toLowerCase()===path.toLowerCase());
  if (matches.length!==1 || matches[0].path!==path || !physical(matches[0])) refuse('Folder unavailable or ambiguous.');
  return matches[0];
}
async function allFolders(account,run) {
  const all=await read(run,()=>tb().folders.query({accountId:account}));
  if (!Array.isArray(all) || all.some(f=>f.accountId!==account || typeof f.path!=='string')) refuse('Cannot enumerate account folders.');
  return all;
}
async function inventory(account,root,all,s,run, inTrash=false) {
  const tree=all.filter(f=>within(f.path,root)).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  if (!tree.length || tree.length>DELETE_LIMITS.maxFolders) refuse('Folder inventory limit or missing hierarchy.');
  const result=[]; let total=0;
  for (const f of tree) {
    unique(all,f.path); assertFolderAllowed(account,f.path,s);
    if (f.specialUse?.some(use=>!inTrash || use!=='trash')) refuse('Hierarchy contains a special folder.');
    if (f.path!==root && !tree.some(p=>p.path===f.path.slice(0,f.path.lastIndexOf('/')))) refuse('Incomplete folder hierarchy.');
    // Only the post-move inventory may initialise an unavailable local index.
    // Re-check current permissions and exact folder identity before touching it.
    const before=inTrash ? await indexedFolderInfo(run,f,async()=>{
      const latest=await settings(account,run);
      assertFolderAllowed(account,f.path,latest);
      const current=unique(await allFolders(account,run),f.path);
      if(current.id!==f.id || current.specialUse?.some(use=>use!=='trash')) refuse('Destination folder identity changed.');
    }) : await read(run,()=>tb().folders.getFolderInfo(f.id));
    if (!Number.isSafeInteger(before?.totalMessageCount) || before.totalMessageCount<0 || total+before.totalMessageCount>DELETE_LIMITS.maxMessages) refuse('Message inventory limit or unknown count.');
    let page; const messages=[]; const ids=new Set();
    try {
      page=await read(run,()=>tb().messages.query({accountId:account,folderId:f.id,includeSubFolders:false,messagesPerPage:100}),{list:true});
      let pages=0;
      for (;;) {
        if (++pages>100 || !Array.isArray(page?.messages)) refuse('Incomplete message list.');
        for (const h of page.messages) {
          if (h.folder?.accountId!==account || h.folder?.path!==f.path || typeof h.headerMessageId!=='string' || !h.headerMessageId || !Number.isSafeInteger(h.id) || h.id<=0 || ids.has(h.id)) refuse('Missing Message-ID or repeated numeric message identity.');
          if (++total>DELETE_LIMITS.maxMessages) refuse('Message inventory limit.');
          ids.add(h.id);
          messages.push({messageId:h.headerMessageId,fingerprint:await read(run,()=>fingerprintMessage(h.id))});
        }
        if (!page.id) break;
        page=await read(run,()=>tb().messages.continueList(page.id),{list:true});
      }
    } finally { if (page?.id) await endList(page.id); }
    const after=await read(run,()=>tb().folders.getFolderInfo(f.id));
    if (before.totalMessageCount!==messages.length || after?.totalMessageCount!==messages.length) refuse('Folder contents changed or inventory incomplete.');
    messages.sort(compareMessage);
    result.push({path:f.path.slice(root.length),id:f.id,messages});
  }
  return {folders:result,total};
}
async function dependencies(account,folder,run) {
  let safe=false;
  try { safe=await read(run,()=>tb().pauloFilters.noFolderReferences(account,folder)); } catch {}
  if (safe!==true) refuse('A filter references this hierarchy, or filter dependencies could not be established.');
}
async function snapshot(args,run) {
  validateArgs(args);
  const {account,folder}=args;
  const s=await settings(account,run);
  const all=await allFolders(account,run);
  const source=unique(all,folder);
  const trash=trashRoots(all);
  if (trash.length!==1) refuse('A unique physical Trash folder is required.');
  const target=unique(all,trash[0].path);
  if (all.some(f=>f.specialUse?.length && (within(folder,f.path)||within(f.path,folder)))) refuse('Special folders and their hierarchies are protected.');
  if (source.name!==folder.split('/').at(-1)) refuse('Folder name and path differ.');
  const destination=target.path+'/'+source.name;
  assertFolderAllowed(account,target.path,s);
  if (all.some(f=>within(f.path.toLowerCase(),destination.toLowerCase()))) refuse('Destination collision in Trash.');
  for (const f of all.filter(f=>within(f.path,folder))) assertFutureFolderAllowed(account,destination+f.path.slice(folder.length),s);
  const endpoints=[{account,folder},{account,folder:destination}];
  await read(run,()=>assertHierarchyUnreserved(endpoints));
  await read(run,()=>assertTreePlanUnreserved(endpoints));
  await dependencies(account,folder,run);
  const caps=await read(run,()=>tb().folders.getFolderCapabilities(source.id));
  const destCaps=await read(run,()=>tb().folders.getFolderCapabilities(target.id));
  if (caps?.canBeDeleted!==true || destCaps?.canAddSubfolders!==true) refuse('Native folder movement to Trash is not supported.');
  const contents=await inventory(account,folder,all,s,run);
  await settings(account,run);
  return {account,folder,destination,sourceId:source.id,targetId:target.id,contents};
}
export async function previewFolderDeletion(args) {
  const run=newRun(DELETE_LIMITS.budgetMs);
  const snap=await snapshot(args,run);
  const now=Date.now();
  for (const [id,p] of previews) if (p.expires<=now) previews.delete(id);
  if (previews.size>=DELETE_LIMITS.maxPreviews) refuse('Too many live previews.');
  const id=crypto.randomUUID();
  previews.set(id,{snap,expires:now+DELETE_LIMITS.ttlMs});
  return {preview_id:id,account:snap.account,folder:snap.folder,destination:snap.destination,
    expires_at:new Date(now+DELETE_LIMITS.ttlMs).toISOString(),folder_count:snap.contents.folders.length,message_count:snap.contents.total,
    folders:snap.contents.folders.map(f=>({path:snap.folder+f.path,messages:f.messages.length})),
    warning:'Trash may be automatically purged by Thunderbird or the server. Native folder move is not atomic; current-view verification only.'};
}
// Compare multisets, not unique Message-IDs. Numeric IDs can change on move.
function compareMessage(a,b) {
  const x=canonical([a.messageId,a.fingerprint.version,a.fingerprint.algorithm,a.fingerprint.bytes,a.fingerprint.digest]);
  const y=canonical([b.messageId,b.fingerprint.version,b.fingerprint.algorithm,b.fingerprint.bytes,b.fingerprint.digest]);
  return x<y?-1:x>y?1:0;
}
function comparable(contents) {
  return contents.folders.map(({path,messages})=>({path,messages:[...messages].sort(compareMessage)}));
}
function validSnapshot(record) {
  const c=record.snapshot;
  if (!c || !Array.isArray(c.folders) || c.folders.length<1 || c.folders.length>DELETE_LIMITS.maxFolders ||
      !Number.isSafeInteger(c.total) || c.total<0 || c.total>DELETE_LIMITS.maxMessages) refuse('Missing or invalid deletion snapshot.');
  const paths=new Set();let total=0;
  for(const f of c.folders) {
    if (!f || typeof f.path!=='string' || (f.path!=='' && (!f.path.startsWith('/') || f.path.slice(1).split('/').some(p=>!p || p==='.' || p==='..' || /[\\\x00-\x1f\x7f]/.test(p)))) ||
        paths.has(f.path.toLowerCase()) || !Array.isArray(f.messages)) refuse('Invalid deletion snapshot hierarchy.');
    paths.add(f.path.toLowerCase());
    for(const m of f.messages) {
      if(!m || typeof m.messageId!=='string' || !m.messageId || !sameFingerprint(m.fingerprint,m.fingerprint)) refuse('Invalid deletion snapshot fingerprint.');
      total++;
    }
  }
  if(!paths.has('') || total!==c.total) refuse('Incomplete deletion snapshot.');
  for(const f of c.folders) if(f.path && !paths.has(f.path.slice(0,f.path.lastIndexOf('/')).toLowerCase())) refuse('Incomplete deletion snapshot hierarchy.');
}
// All retries are inspections only. Never invoke folders.move again.
async function verifyDestination(record) {
  validSnapshot(record);
  const {account,source,destination,snapshot:expected}=record;
  validateArgs({account,folder:source});validateArgs({account,folder:destination});
  const run=newRun(DELETE_LIMITS.budgetMs);
  let reason='destination_unverified';
  for(const delay of DELETE_LIMITS.verificationDelays) {
    if(run.timedOut || Date.now()+delay>=run.deadline) break;
    if(delay) await new Promise(resolve=>setTimeout(resolve,delay));
    try {
      const s=await settings(account,run);
      assertFolderAllowed(account,source,s);assertFolderAllowed(account,destination,s);
      const all=await allFolders(account,run);
      const trash=trashRoots(all);
      if(trash.length!==1 || destination!==trash[0].path+'/'+source.split('/').at(-1) || within(source,trash[0].path)) {reason='trash_identity_changed';continue;}
      if(all.some(f=>within(f.path.toLowerCase(),source.toLowerCase()))) {reason='source_present';continue;}
      const contents=await inventory(account,destination,all,s,run,true);
      if(canonical(comparable(contents))!==canonical(comparable(expected))) {reason='destination_inventory_differs';continue;}
      const final=await settings(account,run);
      for(const f of expected.folders) {assertFolderAllowed(account,source+f.path,final);assertFolderAllowed(account,destination+f.path,final);}
      const after=await allFolders(account,run);
      if(after.some(f=>within(f.path.toLowerCase(),source.toLowerCase())) || canonical(after.filter(f=>within(f.path,destination)).map(f=>[f.path.slice(destination.length),f.id]).sort())!==canonical(contents.folders.map(f=>[f.path,f.id]).sort())) {reason='hierarchy_changed';continue;}
      const latest=await settings(account,run);
      for(const f of expected.folders) {assertFolderAllowed(account,source+f.path,latest);assertFolderAllowed(account,destination+f.path,latest);}
      return {verified:true,contents};
    } catch { reason=run.timedOut?'inspection_timeout':'inspection_unavailable'; }
  }
  return {verified:false,reason};
}
export async function reconcileFolderDeletion(args) {
  if(typeof args.account!=='string' || !args.account || typeof args.operation_id!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(args.operation_id)) fail('invalid_argument','Exact account and deletion operation UUID required.');
  await settings(args.account,newRun(DELETE_LIMITS.budgetMs));
  const record=(await deletionRecords()).find(r=>r.id===args.operation_id && r.account===args.account);
  if(!record || !['started','uncertain'].includes(record.state)) refuse('No unresolved deletion for that account and operation.');
  const verified=await verifyDestination(record);
  if(!verified.verified) return {success:false,status:record.state,operation_id:record.id,reason:verified.reason,warning:'Reservation retained. Do not retry native movement.'};
  await reconcileDeletionRecord(record);
  return {success:true,status:'completed',operation_id:record.id,account:record.account,old_path:record.source,new_path:record.destination,message_count:verified.contents.total,integrity_verified:true,verification_scope:'current_thunderbird_view',reconciled:true,warning:'Trash may be automatically purged; native execution evidence unchanged.'};
}
export async function executeFolderDeletion(args) {
  validateArgs(args);
  if (args.confirm!==true || typeof args.preview_id!=='string') fail('invalid_argument','Explicit confirmation of the displayed preview is required.');
  const p=previews.get(args.preview_id);
  if (!p || p.expires<=Date.now() || p.snap.account!==args.account || p.snap.folder!==args.folder) refuse('Preview expired, missing or mismatched.');
  previews.delete(args.preview_id);
  const run=newRun(DELETE_LIMITS.budgetMs);
  const snap=await snapshot(args,run);
  if (canonical(snap)!==canonical(p.snap)) refuse('Hierarchy changed since preview. Create a new preview.');
  const {account,folder,destination}=snap;
  const record={id:args.preview_id,account,source:folder,destination,state:'started',created_at:new Date().toISOString(),snapshot:snap.contents};
  // Persist intent BEFORE invoking the native write. A crash leaves a reservation.
  await recordDeletion(record,true);
  let invoked=false;
  let phase='preflight';
  let nativeOutcome='not_invoked';
  try {
    await settings(account,run);
    await dependencies(account,folder,run);
    const all=await allFolders(account,run);
    const source=unique(all,folder), target=unique(all,destination.slice(0,destination.lastIndexOf('/')));
    if (source.id!==snap.sourceId || target.id!==snap.targetId || !target.specialUse?.includes('trash') ||
        all.some(f=>within(f.path.toLowerCase(),destination.toLowerCase())) ||
        canonical(all.filter(f=>within(f.path,folder)).map(f=>[f.path.slice(folder.length),f.id]).sort())!==canonical(snap.contents.folders.map(f=>[f.path,f.id]).sort())) refuse('Folder identity changed before native operation.');
    const finalInventory=await inventory(account,folder,all,await settings(account,run),run);
    if (canonical(finalInventory)!==canonical(snap.contents)) refuse('Contents changed before native operation.');
    await dependencies(account,folder,run);
    const finalAll=await allFolders(account,run);
    const finalSource=unique(finalAll,folder);
    const finalTarget=unique(finalAll,target.path);
    if (finalSource.id!==snap.sourceId || finalTarget.id!==snap.targetId || !finalTarget.specialUse?.includes('trash') ||
        finalAll.some(f=>f.specialUse?.length && (within(folder,f.path)||within(f.path,folder))) ||
        finalAll.some(f=>within(f.path.toLowerCase(),destination.toLowerCase())) ||
        canonical(finalAll.filter(f=>within(f.path,folder)).map(f=>[f.path.slice(folder.length),f.id]).sort())!==canonical(snap.contents.folders.map(f=>[f.path,f.id]).sort())) refuse('Folder hierarchy changed before native operation.');
    const final=await settings(account,run);
    assertFolderAllowed(account,target.path,final);
    for (const f of snap.contents.folders) { assertFolderAllowed(account,folder+f.path,final); assertFutureFolderAllowed(account,destination+f.path,final); }
    if (Date.now()>=run.deadline || Date.now()>=p.expires) refuse('Deletion authorization expired.');
    invoked=true;phase='native_move';nativeOutcome='unknown';
    await trackOrganisationWrite(()=>tb().folders.move(snap.sourceId,snap.targetId));
    nativeOutcome='acknowledged';
    // Some native implementations return stale or incomplete folder metadata.
    // The independently observed source/destination inventory is authoritative
    // for current-view integrity, not the native acknowledgement.
    phase='post_verification';
    const verified=await verifyDestination(record);
    if(!verified.verified) {phase=verified.reason;throw Error('Destination verification incomplete.');}
    const contents=verified.contents;
    await recordDeletion({...record,state:'completed',native_outcome:nativeOutcome,updated_at:new Date().toISOString()});
    return {success:true,status:'completed',operation_id:record.id,account,old_path:folder,new_path:destination,message_count:contents.total,native_outcome:nativeOutcome,integrity_verified:true,verification_scope:'current_thunderbird_view',warning:'Trash may be automatically purged.'};
  } catch(error) {
    const state=invoked?'uncertain':'not_invoked';
    try { await recordDeletion({...record,state,native_outcome:nativeOutcome,verification_stage:phase,updated_at:new Date().toISOString()}); } catch {}
    if (!invoked) throw error;
    return {success:false,status:'uncertain',operation_id:record.id,account,old_path:folder,new_path:destination,mayHaveCompleted:true,native_outcome:nativeOutcome,verification_stage:phase,warning:'Inspect source and Trash manually; do not retry. Persistent reservation requires review.'};
  }
}

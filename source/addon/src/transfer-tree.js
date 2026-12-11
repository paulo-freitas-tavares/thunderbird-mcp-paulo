/* MCP for Thunderbird - Paulo Edition.
 * Bounded, resumable verified folder transfers. Caller holds organisation lock.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import { load } from "./settings.js";
import { fail, isToolError } from "./errors.js";
import { assertAccountEnabled, assertFolderAllowed, assertFutureFolderAllowed } from "./policy.js";
import { assertHierarchyUnreserved } from "./transfer-reservations.js";
import { listTransfers, JOURNAL_LIMIT } from "./transfer-journal.js";
import { executeVerifiedCopyUnlocked, retirementVerified } from "./transfer-copy.js";
import { inspectTransfer } from "./transfer-engine.js";
import { call, newRun, TIMEOUT } from "./handlers/read.js";
import { endList } from "./ids.js";
import { trackOrganisationWrite } from "./organisation-lock.js";

// One durable plan at a time. This is a snapshot of message identities in
// Thunderbird's current view, not a server-side snapshot or a frozen mailbox.
export const TREE_KEY = "pauloVerifiedTreeV1";
export const TREE = { budgetMs: 45000, maxFolders: 500, maxMessages: 5000, maxCreates: 10 };
const tb = () => globalThis.messenger;
const within = (p, r) => p === r || p.startsWith(r.replace(/\/+$/, "") + "/");
const overlap = (a, b) => within(a.toLowerCase(), b.toLowerCase()) || within(b.toLowerCase(), a.toLowerCase());
const child = (p, n) => p.replace(/\/+$/, "") + "/" + n;
const parent = p => p.slice(0, p.lastIndexOf("/")) || "/";
const leaf = p => p.slice(p.lastIndexOf("/") + 1);
const text = v => typeof v === "string" && v.length > 0 && v.length <= 8192 && !/[\x00-\x1f\x7f]/.test(v);
const path = p => text(p) && p.startsWith("/") && (p === "/" || p.slice(1).split("/").every(n => n && n !== "." && n !== ".." && !n.includes("\\")));
const physical = f => f && !f.isRoot && !f.isVirtual && !f.isUnified && !f.isTag;
const eq = (a,b) => a?.account === b?.account && a?.folder === b?.folder;
const endpoint = (account, folder) => ({account, folder});
const bad = () => fail("refused", "Verified hierarchy plan unavailable or invalid.");

function request(args, copy) {
  const {account, folder, destination} = args;
  const target = args.destination_account ?? account;
  const retention = args.retention_folder;
  if (!text(account) || !text(target) || !path(folder) || folder === "/" || !path(destination) ||
      (args.resume !== undefined && typeof args.resume !== "boolean") ||
      (args.abandon_plan !== undefined && typeof args.abandon_plan !== "boolean") ||
      (args.abandon_plan === true && args.resume !== true) ||
      (copy ? retention !== undefined : (!path(retention) || retention === "/" || target === account))) {
    fail("invalid_argument", "Invalid verified hierarchy request. Moves require another account and an explicit ordinary retention parent.");
  }
  const limit = args.batch_limit ?? 3;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) fail("invalid_argument", "batch_limit must be an integer from 1 to 10.");
  const root = child(destination, leaf(folder));
  const retained = copy ? null : child(retention, leaf(folder));
  if ((account === target && (overlap(folder, root) || within(destination.toLowerCase(), folder.toLowerCase()))) ||
      (retained && (overlap(folder, retained) || within(retention.toLowerCase(), folder.toLowerCase())))) {
    fail("refused", "Verified transfer hierarchies must not overlap.");
  }
  return {spec: {account, folder, target, destination, root, retention: retention ?? null, retained, copy}, limit};
}

function locations(spec) {
  return [endpoint(spec.account, spec.folder), endpoint(spec.target, spec.root),
    ...(spec.retained ? [endpoint(spec.account, spec.retained)] : [])];
}
function mapped(spec, p, retention = false) {
  return (retention ? spec.retained : spec.root) + p.slice(spec.folder.length);
}
function creationPlan(job) {
  const s = job.spec;
  return [false, ...(s.retained ? [true] : [])].flatMap(retention => job.folders.map(f =>
    endpoint(retention ? s.account : s.target, mapped(s, f.path, retention))));
}
function entries(job) {
  const s = job.spec;
  return job.folders.flatMap(f => f.messages.map(message_id => ({message_id,
    source: endpoint(s.account, f.path), destination: endpoint(s.target, mapped(s, f.path)),
    ...(s.retained ? {retention: endpoint(s.account, mapped(s, f.path, true))} : {})})));
}
function validateJob(job) {
  if (!job || job.version !== 1 || typeof job.id !== "string" || !/^[0-9a-f-]{36}$/.test(job.id) ||
      typeof job.spec?.copy !== "boolean" || !Array.isArray(job.folders) || !job.folders.length || job.folders.length > TREE.maxFolders) bad();
  const s = job.spec;
  let normalized;
  try { normalized = request({account:s.account, folder:s.folder, destination:s.destination,
    destination_account:s.target, ...(s.copy ? {} : {retention_folder:s.retention})}, s.copy).spec; } catch { bad(); }
  if (JSON.stringify(s) !== JSON.stringify(normalized)) bad();
  const seen = new Set();
  let n = 0;
  for (const f of job.folders) {
    if (!path(f?.path) || !within(f.path,s.folder) || seen.has(f.path.toLowerCase()) ||
        (f.path !== s.folder && !seen.has(parent(f.path).toLowerCase())) ||
        !Array.isArray(f.messages) || !f.messages.every(text) || new Set(f.messages).size !== f.messages.length) bad();
    seen.add(f.path.toLowerCase());
    n += f.messages.length;
    if (n > TREE.maxMessages) bad();
  }
  if (job.folders[0].path !== s.folder) bad();
  const max = creationPlan(job).length;
  if (!Number.isSafeInteger(job.created) || job.created < 0 || job.created > max ||
      !Number.isSafeInteger(job.cursor) || job.cursor < 0 || job.cursor > n ||
      (job.cursor > 0 && job.created !== max) ||
      (job.intent !== null && (job.intent !== job.created || job.created >= max)) ||
      typeof job.finalized !== "boolean" || typeof job.abandoned !== "boolean" ||
      (job.finalized && (job.created !== max || job.cursor !== n))) bad();
  return job;
}
async function readJob() {
  const value = (await tb().storage.local.get(TREE_KEY))[TREE_KEY];
  return value === undefined ? null : validateJob(value);
}
async function persist(job) {
  validateJob(job);
  await tb().storage.local.set({[TREE_KEY]:structuredClone(job)});
}
function complete(job) {
  return job.finalized && job.created === creationPlan(job).length && job.cursor === entries(job).length;
}
// A partially created hierarchy may have no individual message record yet.
export async function assertTreePlanUnreserved(requested) {
  const job = await readJob();
  if (!job || job.abandoned || complete(job)) return;
  if (locations(job.spec).some(a => requested.some(b => a.account === b.account && overlap(a.folder,b.folder))))
    fail("refused", "An unfinished verified hierarchy plan overlaps the deletion.");
}
async function settings(s) {
  const v = await load();
  if (v.paused || !v.groups?.organise) fail("refused", "Verified hierarchy organisation is disabled.");
  for (const e of [endpoint(s.account,s.folder), endpoint(s.target,s.destination),
    ...(s.retention ? [endpoint(s.account,s.retention)] : [])]) {
    assertAccountEnabled(e.account,v);
    assertFolderAllowed(e.account,e.folder,v);
  }
  return v;
}
function checkTime(run) {
  if (run.timedOut || Date.now() >= run.deadline) fail("refused", "Verified hierarchy deadline expired.");
}
async function checked(run, fn, options) {
  const r = await call(run,fn,options);
  if (r === TIMEOUT) fail("refused", "Verified hierarchy operation timed out; inspect before retrying.");
  return r;
}
async function allFolders(run, ops, account) {
  return checked(run, () => ops.listFolders(account));
}
function unique(all, account, p) {
  const matches = all.filter(f => f.accountId === account && f.path?.toLowerCase() === p.toLowerCase());
  if (matches.length !== 1 || matches[0].path !== p || !physical(matches[0])) fail("refused", "Physical hierarchy folder unavailable or ambiguous.");
  return matches[0];
}
async function inventory(run, f) {
  const before = await checked(run, () => tb().folders.getFolderInfo(f.id));
  let page;
  const ids = new Set();
  try {
    page = await checked(run, () => tb().messages.query({accountId:f.accountId,folderId:f.id,includeSubFolders:false,messagesPerPage:250}), {list:true});
    let pages = 0;
    for (;;) {
      if (++pages > 1000 || !Array.isArray(page?.messages)) fail("refused", "Cannot enumerate complete message list.");
      for (const h of page.messages) {
        if (h.folder?.accountId !== f.accountId || h.folder?.path !== f.path || !text(h.headerMessageId) || ids.has(h.headerMessageId))
          fail("refused", "Missing or ambiguous Message-ID in hierarchy.");
        ids.add(h.headerMessageId);
        if (ids.size > TREE.maxMessages) fail("refused", "Verified hierarchy inventory limit reached.");
      }
      if (!page.id) break;
      const id = page.id;
      page = await checked(run, () => tb().messages.continueList(id), {list:true});
    }
  } finally { if (page?.id) await endList(page.id); }
  const after = await checked(run, () => tb().folders.getFolderInfo(f.id));
  if (before?.totalMessageCount !== ids.size || after?.totalMessageCount !== ids.size)
    fail("refused", "Message inventory does not match Thunderbird's folder count.");
  return [...ids].sort();
}
async function validateTrees(run, ops, job, initial = false) {
  const s = job.spec;
  const v = await settings(s);
  const sourceAll = await allFolders(run,ops,s.account);
  const targetAll = s.target === s.account ? sourceAll : await allFolders(run,ops,s.target);
  const source = unique(sourceAll,s.account,s.folder);
  ops.checkProtected(source,sourceAll,true);
  ops.checkTree(s.account,source,sourceAll,v);
  const tree = sourceAll.filter(f => f.accountId === s.account && typeof f.path === "string" && within(f.path,s.folder));
  const actual = tree.map(f=>f.path).sort();
  if (actual.length > TREE.maxFolders || actual.some((p,i)=> i && p.toLowerCase() === actual[i-1].toLowerCase())) bad();
  for (const f of tree) {
    unique(sourceAll,s.account,f.path);
    if (f.name !== leaf(f.path)) fail("refused", "Folder name and path do not agree.");
    ops.validName(leaf(f.path));
    assertFolderAllowed(s.account,f.path,v);
  }
  if (!initial && JSON.stringify(actual) !== JSON.stringify(job.folders.map(f=>f.path).sort())) fail("refused", "Source hierarchy changed; review the plan.");
  // Refuse special, virtual or unexpected folders. A created-but-unrecorded
  // folder is only considered at the durable intent index, never elsewhere.
  for (const [account, base, root, all, retain] of [[s.target,s.destination,s.root,targetAll,false],
    ...(s.retained ? [[s.account,s.retention,s.retained,sourceAll,true]] : [])]) {
    const p = await checked(run, () => ops.resolveFolder(account,base,v));
    ops.checkProtected(p,all,retain);
    if (retain && all.some(f=>f.accountId===account && (f.specialUse||[]).length && within(p.path,f.path))) fail("refused", "Retention parent must be ordinary.");
    const future = tree.map(f=>mapped(s,f.path,retain));
    for (const f of future) assertFutureFolderAllowed(account,f,v);
    const planned = initial ? [] : creationPlan(job);
    const allowed = new Set(planned.slice(0,job.created).filter(e=>e.account===account).map(e=>e.folder));
    if (!initial && job.intent !== null && planned[job.intent].account === account) allowed.add(planned[job.intent].folder);
    for (const f of all.filter(f => f.accountId===account && typeof f.path==="string" && within(f.path.toLowerCase(),root.toLowerCase()))) {
      if (!allowed.has(f.path) || !future.includes(f.path) || !physical(f) || (f.specialUse||[]).length) fail("refused", "Unexpected folder in verified destination or retention hierarchy.");
      unique(all,account,f.path);
      assertFolderAllowed(account,f.path,v);
    }
    for (const e of planned.slice(0,job.created).filter(e=>e.account===account && within(e.folder,root))) {
      unique(all,account,e.folder);
    }
  }
  await settings(s);
  checkTime(run);
  return tree.sort((a,b)=>a.path.length-b.path.length || a.path.localeCompare(b.path));
}
function matchingRecord(records, item, copy) {
  return records.filter(r=>r.message_id===item.message_id && eq(r.source,item.source) && eq(r.destination,item.destination) &&
    r.operation===(copy?"copy":"move") && (copy ? !r.retention : eq(r.retention,item.retention)));
}
async function authorisePlan(job) {
  const s=job.spec;
  const v=await settings(s);
  for (const f of job.folders) assertFolderAllowed(s.account,f.path,v);
  const plan=creationPlan(job);
  for (const [i,e] of plan.entries()) {
    if (i<job.created) assertFolderAllowed(e.account,e.folder,v);
    else assertFutureFolderAllowed(e.account,e.folder,v);
  }
}
function result(job, status, extra={}) {
  const total = entries(job).length;
  return {success:status==="completed", status, plan_id:job.id, operation:job.spec.copy?"copy":"move",
    source_account:job.spec.account, destination_account:job.spec.target, old_path:job.spec.folder, new_path:job.spec.root,
    ...(job.spec.retained ? {retention_path:job.spec.retained}:{}), folders_created:job.created,
    folders_planned:creationPlan(job).length, messages_verified:job.cursor, messages_planned:total,
    remaining_messages:total-job.cursor, source_folders_preserved:true, snapshot_only:true,
    verification_scope:"per_message_at_inspection", integrity_verified:status==="completed", ...extra};
}

// No native folder copy/move is used. Folder creation is journalled as intent
// in the plan. Individual message mutations reuse the transaction executor.
export async function verifiedTreeTransfer(args, copy, ops) {
  const {spec,limit} = request(args,copy);
  const run = newRun(TREE.budgetMs);
  await settings(spec);
  let job = await readJob();
  if (args.resume === true) {
    if (!job || JSON.stringify(job.spec)!==JSON.stringify(spec)) bad();
    if (args.abandon_plan === true) {
      await authorisePlan(job);
      if (job.finalized) fail("refused", "Completed plans do not require abandonment.");
      job.abandoned=true;
      await persist(job);
      // Leave every message, folder and individual journal entry untouched.
      return result(job,"abandoned",{plan_abandoned:true,resume_required:false});
    }
    if (job.abandoned) fail("refused", "This verified hierarchy plan was abandoned.");
  } else {
    if (job && ((!complete(job) && !job.abandoned) || JSON.stringify(job.spec)===JSON.stringify(spec))) fail("refused", "A verified hierarchy plan already exists; use resume=true for the same request.");
    await assertHierarchyUnreserved(locations(spec));
    job = {version:1,id:crypto.randomUUID(),spec,folders:[],created:0,cursor:0,intent:null,finalized:false,abandoned:false};
    const tree = await validateTrees(run,ops,job,true);
    let total = 0;
    for (const f of tree) {
      const v = await settings(spec);
      assertFolderAllowed(spec.account,f.path,v);
      const messages = await inventory(run,f);
      total += messages.length;
      if (total > TREE.maxMessages) fail("refused", "Verified hierarchy inventory limit reached; select a smaller subtree.");
      job.folders.push({path:f.path,messages});
    }
    const records = await listTransfers();
    if (records.length + total > JOURNAL_LIMIT) fail("refused", "Insufficient transfer journal capacity.");
    // Refuse historical successful transfers into these prospective locations.
    if (records.some(r => r.state==="completed" && [r.destination,r.retention].filter(Boolean).some(e=>locations(spec).slice(1).some(l=>l.account===e.account && within(e.folder.toLowerCase(),l.folder.toLowerCase())))))
      fail("refused", "Previous completed transfer exists in the planned destination or retention hierarchy.");
    await validateTrees(run,ops,job);
    await persist(job);
  }
  // Includes own unresolved records. The user must inspect/reconcile them
  // with the existing journal tools; resume never retries uncertain writes.
  await assertHierarchyUnreserved(locations(spec));
  await validateTrees(run,ops,job);
  const plans = creationPlan(job);
  const messages = entries(job);
  let records = await listTransfers();
  for (let i=0;i<job.cursor;i++) {
    if (matchingRecord(records,messages[i],copy).filter(r=>r.state==="completed").length!==1) bad();
  }
  const start = job.cursor;
  let created = 0;
  try {
    while (job.created < plans.length && created < TREE.maxCreates && Date.now()<run.deadline) {
      const e = plans[job.created];
      await authorisePlan(job);
      const v = await settings(spec);
      assertFutureFolderAllowed(e.account,e.folder,v);
      const all = await allFolders(run,ops,e.account);
      const existing = all.filter(f=>f.accountId===e.account && f.path?.toLowerCase()===e.folder.toLowerCase());
      if (existing.length) {
        if (job.intent!==job.created) fail("refused", "Unexpected existing folder.");
        const f=unique(all,e.account,e.folder);
        assertFolderAllowed(e.account,e.folder,v);
        if ((f.specialUse||[]).length || (await inventory(run,f)).length || all.some(x=>x.accountId===e.account && x.path!==e.folder && within(x.path,e.folder))) fail("refused", "Uncertain folder creation requires manual review.");
      } else {
        if (job.intent!==null) fail("refused", "Uncertain folder creation is not visible; inspect Thunderbird before abandoning or resuming.");
        job.intent=job.created;
        await persist(job);
        const r=await checked(run,()=>trackOrganisationWrite(async()=>ops.create({account:e.account,folder:parent(e.folder),name:leaf(e.folder)}, {settings:await settings(spec)},()=>checkTime(run))));
        if (r?.account!==e.account || r.path!==e.folder) fail("refused", "Unexpected folder creation result.");
      }
      await settings(spec);
      job.created++;
      job.intent=null;
      await persist(job);
      created++;
    }
    if (job.created<plans.length) { await authorisePlan(job); return result(job,"partial",{resume_required:true}); }
    while (job.cursor<messages.length && job.cursor-start<limit && Date.now()<run.deadline) {
      const item=messages[job.cursor];
      await authorisePlan(job);
      const completed=matchingRecord(records,item,copy).filter(r=>r.state==="completed");
      let outcome;
      if (completed.length) {
        if (completed.length!==1) bad();
        const inspection=await inspectTransfer(completed[0],{deadline:run.deadline});
        if (copy ? inspection.assessment!=="both_verified" : !retirementVerified(inspection)) fail("refused", "Previously completed message no longer verifies.");
        outcome={status:"completed",integrity_verified:true};
      } else {
        outcome=await executeVerifiedCopyUnlocked(item,{deadline:run.deadline});
      }
      if (outcome.status!=="completed" || outcome.integrity_verified!==true) {
        await authorisePlan(job);
        // Do not advance the plan after an uncertain or refused transfer.
        return result(job,"blocked",{resume_required:true,reason:outcome.reason??"message_not_verified"});
      }
      await settings(spec);
      job.cursor++;
      await persist(job);
      records=await listTransfers();
    }
    if (job.cursor===messages.length && !job.finalized && Date.now()<run.deadline) {
      await validateTrees(run,ops,job);
      // Verify the identity inventory again at the end. Content hashes were
      // checked per message, not as one atomic server-wide snapshot.
      const sourceAll=await allFolders(run,ops,spec.account);
      const targetAll=spec.account===spec.target?sourceAll:await allFolders(run,ops,spec.target);
      for (const f of job.folders) {
        const v=await settings(spec);
        for (const [all,e,want] of [
          [sourceAll,endpoint(spec.account,f.path),copy?f.messages:[]],
          [targetAll,endpoint(spec.target,mapped(spec,f.path)),f.messages],
          ...(spec.retained?[[sourceAll,endpoint(spec.account,mapped(spec,f.path,true)),f.messages]]:[])
        ]) {
          assertFolderAllowed(e.account,e.folder,v);
          const actual=await inventory(run,unique(all,e.account,e.folder));
          if (JSON.stringify(actual)!==JSON.stringify(want)) fail("refused", "Final hierarchy inventory differs from the plan.");
        }
      }
      await validateTrees(run,ops,job);
      job.finalized=true;
      await persist(job);
    }
    await authorisePlan(job);
    return result(job,complete(job)?"completed":"partial",{resume_required:!complete(job),verified_this_call:job.cursor-start});
  } catch (error) {
    // No blanket retry. Durable plan and message records are the recovery
    // source. Permissions may have changed; never expose protected progress.
    const saved=await readJob();
    if (!saved || saved.id!==job.id) bad();
    await authorisePlan(saved);
    return result(saved,"blocked",{resume_required:true,reason:isToolError(error)?error.code:"review_required"});
  }
}

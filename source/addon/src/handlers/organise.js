import {
  TransferConflictError
} from "../transfer-journal.js";

import {
  accessibleConflictIds, getAccessibleTransfer
} from "../transfer-access.js";

/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Organise handlers: mail_mark, mail_tag, mail_move, mail_archive and
// mail_trash, and the read-only mail_tags. Each organise handler returns
// {done: [ids], failed: [{id, code}]}; one bad id does not stop the others.
// mail_move, mail_archive and mail_trash also return the id each message
// has after the change, as moved (copied for mail_move with copy, and for a
// message mail_archive archived as a copy): [{from, to}]. Nothing here ever
// calls messages.delete: mail_trash moves to the account's Trash folder.
//
// Policy has already refused ids in disabled accounts or excluded folders,
// ids and an `account` argument that disagree, and an excluded target
// folder (Review Focus 1). The handlers resolve the target inside the
// messages' own account, refuse Trash and Junk as a move target, and a
// folder Thunderbird says cannot hold messages, and check every message and
// target folder again.
//
// Every Thunderbird call goes through read.js's call(), with one 10 s
// budget (SEARCH.budgetMs) for the whole tool call; ids reached after the
// budget is spent fail with thunderbird_error.

import { HANDLERS } from "../rpc.js";
import { decodeId, encodeId, resolveId, endList, findUniqueMessage } from "../ids.js";
import { assertFolderAllowed, assertAccountEnabled, enabledAccountIds, isExcluded } from "../policy.js";
import { load } from "../settings.js";
import { executeVerifiedCopy, executeVerifiedMove } from "../transfer-copy.js";

import {
  withOrganisationLock,
  trackOrganisationWrite
} from "../organisation-lock.js";

import {
  assertMessageUnreserved,
  assertHierarchyUnreserved
} from "../transfer-reservations.js";
import { fail, isToolError, ToolError } from "../errors.js";
import { call, newRun, answered, clip, folderByPath, realFolder, tagKeyOf, tagList, TIMEOUT } from "./read.js";

export const MAX_IDS = 100;
const MAX_TAGS = 20;
const CROSS_ACCOUNT = "Moving mail between accounts is not allowed.";

const tb = () => globalThis.messenger;

// idsArg returns the distinct ids of the call; at least one, at most MAX_IDS.
function idsArg(args) {
  const v = args.ids;
  if (!Array.isArray(v) || v.length === 0) fail("invalid_argument", "ids must list at least one message id.");
  if (v.length > MAX_IDS) fail("invalid_argument", `At most ${MAX_IDS} ids per call.`);
  return [...new Set(v)];
}

function boolArg(args, k) {
  if (args[k] === undefined) return undefined;
  if (typeof args[k] !== "boolean") fail("invalid_argument", `${k} must be true or false.`);
  return args[k];
}

function accountsOf(ids) {
  return new Set(ids.map((id) => decodeId(id).accountId));
}

// forEachMessage resolves each id, checks the message again against the
// settings and runs fn(header, id). A failure of one id is reported, not
// thrown. With newIds ("moved" or "copied"), fn returns the id the message
// has after the change, or null when that is not known, and each known one
// is listed as {from, to} under that name.
async function forEachMessage(ids, run, s, fn, newIds) {
  const out = { done: [], failed: [] };
  if (newIds) out[newIds] = [];
  for (const id of ids) {
    try {
      const h = answered(await call(run, () => resolveId(id)));
      assertFolderAllowed(h.folder.accountId, h.folder.path, s);
      const to = await fn(h, id);
      out.done.push(id);
      if (newIds && typeof to === "string") out[newIds].push({ from: id, to });
    } catch (e) {
      const entry = { id, code: isToolError(e) ? e.code : "thunderbird_error" };
      if (e && e.mayHaveCompleted) entry.mayHaveCompleted = true;
      out.failed.push(entry);
    }
  }
  return out;
}

// api runs one Thunderbird call within the budget.
// A timeout of a change may still have taken effect, so the error carries
// mayHaveCompleted.
async function api(run, fn) {
  const v = await call(run, fn);
  if (v === TIMEOUT) {
    const e = new ToolError("thunderbird_error", "Thunderbird did not answer in time.");
    e.mayHaveCompleted = true;
    throw e;
  }
  return v;
}

// Protected metadata writes share the transfer lock.
// Native promises remain registered after handler timeout.

async function protectedMetadataWrite(run, h, fn) {

  return api(run, () =>
    trackOrganisationWrite(async () => {

      const current = await load();

      if (current.paused || !current.groups?.organise) {
        fail("refused", "Message organisation is disabled.");
      }

      assertAccountEnabled(
        h.folder.accountId, current
      );

      assertFolderAllowed(
        h.folder.accountId,
        h.folder.path,
        current
      );

      await assertMessageUnreserved(
        h.headerMessageId,
        [{
          account: h.folder.accountId,
          folder: h.folder.path
        }]
      );

      const now = await tb().messages.get(h.id);

      if (
        !now ||
        now.id !== h.id ||
        now.headerMessageId !== h.headerMessageId ||
        now.folder?.accountId !== h.folder.accountId ||
        now.folder?.path !== h.folder.path
      ) {

        fail("refused", "Message identity changed.");
      }

      const latest = await load();

      if (latest.paused || !latest.groups?.organise) {
        fail("refused", "Message organisation is disabled.");
      }

      assertAccountEnabled(now.folder.accountId, latest);

      assertFolderAllowed(
        now.folder.accountId,
        now.folder.path,
        latest
      );

      if (run.timedOut || Date.now() >= run.deadline) {
        fail("refused", "Organisation deadline expired.");
      }

      return fn(now);
    })
  );
}

async function protectedMessageTransfer(
  run, h, target, operation, fn
) {

  const source = {
    account: h.folder.accountId,
    folder: h.folder.path
  };

  const messageId = h.headerMessageId;
  const numericId = h.id;

  const destination = target ? {
    account: target.accountId,
    folder: target.path
  } : null;

  const authorise = async () => {

    const settings = await load();

    if (settings.paused || !settings.groups?.organise) {
      fail("refused", "Message organisation is disabled.");
    }

    assertAccountEnabled(source.account, settings);

    assertFolderAllowed(
      source.account, source.folder, settings
    );

    if (destination) {

      assertAccountEnabled(
        destination.account, settings
      );

      assertFolderAllowed(
        destination.account,
        destination.folder,
        settings
      );
    }

    return settings;
  };

  const checkDeadline = () => {

    if (run.timedOut || Date.now() >= run.deadline) {
      fail("refused", "Organisation deadline expired.");
    }
  };

  return api(run, () =>
    trackOrganisationWrite(async () => {

      await authorise();
      checkDeadline();

      await assertMessageUnreserved(
        messageId,
        destination
          ? [source, destination]
          : [source]
      );

      checkDeadline();

      if (destination) {

        const folders = await tb().folders.query({
          accountId: destination.account
        });

        if (!Array.isArray(folders)) {
          fail("refused", "Destination unavailable.");
        }

        const matching = folders.filter(f =>
          realFolder(f, destination.account) &&
          f.path === destination.folder
        );

        if (
          matching.length !== 1 ||
          matching[0].id !== target.id
        ) {
          fail("refused", "Destination identity changed.");
        }

        const actual = matching[0];

        const forbidden = operation === "trash"
          ? ["junk", "outbox"]
          : ["outbox"];

        if (folders.some(f =>
          forbidden.some(u => hasUse(f, u)) &&
          (
            actual.path === f.path ||
            actual.path.startsWith(
              f.path.replace(/\/+$/, "") + "/"
            )
          )
        )) {
          fail("refused", "Protected destination.");
        }

        if (
          operation === "trash" &&
          !hasUse(actual, "trash")
        ) {
          fail("refused", "Trash identity changed.");
        }

        if (
          typeof tb().folders.getFolderCapabilities
            === "function"
        ) {

          const caps = await tb().folders
            .getFolderCapabilities(actual.id)
            .catch(() => null);

          if (caps?.canAddMessages === false) {
            fail("refused", "Destination cannot hold messages.");
          }
        }

        checkDeadline();

        const collision = await findUniqueMessage(
          destination.account,
          destination.folder,
          messageId
        );

        if (collision) {
          fail("refused", "Destination Message-ID collision.");
        }

      } else {

        // Native archive chooses its own destination.
        // Protect every possible archive hierarchy.

        const accounts = await tb().accounts.list(false);

        const folders = await tb().folders.query({
          specialUse: ["archives"]
        });

        if (
          !Array.isArray(accounts) ||
          !Array.isArray(folders)
        ) {
          fail("refused", "Archive destinations unavailable.");
        }

        const marked = folders.filter(f =>
          f &&
          realFolder(f, f.accountId) &&
          hasUse(f, "archives")
        );

        const settings = await authorise();

        if (enabledAccountIds(settings).some(id =>
          Object.hasOwn(
            settings.allowedFolderTrees || {}, id
          )
        )) {
          fail("refused", "Implicit archive is disabled.");
        }

        checkArchive(
          source.account,
          accounts,
          marked,
          settings
        );

        await assertHierarchyUnreserved(
          marked.map(f => ({
            account: f.accountId,
            folder: f.path
          }))
        );
      }

      checkDeadline();

      const unique = await findUniqueMessage(
        source.account,
        source.folder,
        messageId
      );

      if (!unique || unique.id !== numericId) {
        fail("refused", "Source identity changed.");
      }

      checkDeadline();

      const now = await tb().messages.get(numericId);

      if (
        !now ||
        now.id !== numericId ||
        now.headerMessageId !== messageId ||
        now.folder?.accountId !== source.account ||
        now.folder?.path !== source.folder
      ) {
        fail("refused", "Source identity changed.");
      }

      await authorise();
      checkDeadline();

      return fn(now);
    })
  );
}

// ---- mail_mark ----

async function mailMark(args, ctx) {
  const read = boolArg(args, "read");
  const flagged = boolArg(args, "flagged");
  if (read === undefined && flagged === undefined) fail("invalid_argument", "Give read, flagged or both.");
  const ids = idsArg(args);
  const props = {};
  if (read !== undefined) props.read = read;
  if (flagged !== undefined) props.flagged = flagged;
  const run = newRun();
  return withOrganisationLock(() =>
    forEachMessage(ids, run, ctx.settings, (h) =>
      protectedMetadataWrite(
        run,
        h,
        now => tb().messages.update(now.id, props)
      )
    )
  );
}

// ---- mail_tag ----

function tagNames(args, k) {
  const v = args[k];
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.trim() !== "")) fail("invalid_argument", `${k} must be a list of tag names.`);
  if (v.length > MAX_TAGS) fail("invalid_argument", `At most ${MAX_TAGS} tags in ${k}.`);
  return v;
}

// Tag changes to one message run one at a time, each computed from the
// tags the message has when it is written, so two calls changing the same
// message do not undo each other's change.
const tagQueues = new Map();

function oneAtATime(key, fn) {
  const before = tagQueues.get(key) || Promise.resolve();
  const result = before.then(fn);
  const settled = result.then(
    () => {},
    () => {},
  );
  tagQueues.set(key, settled);
  settled.then(() => {
    if (tagQueues.get(key) === settled) tagQueues.delete(key);
  });
  return result;
}

async function mailTag(args, ctx) {
  const add = tagNames(args, "add");
  const remove = tagNames(args, "remove");
  if (add.length === 0 && remove.length === 0) fail("invalid_argument", "Give tags to add, remove or both.");
  const ids = idsArg(args);
  const run = newRun();
  const list = await tagList(run);
  const addKeys = add.map((t) => tagKeyOf(list, t));
  const removeKeys = new Set(remove.map((t) => tagKeyOf(list, t)));
  return forEachMessage(ids, run, ctx.settings, (h) =>
    oneAtATime(h.id, () =>
      withOrganisationLock(() =>
        protectedMetadataWrite(run, h, now => {

          const current =
            Array.isArray(now.tags) ? now.tags : [];

          const tags = [
            ...new Set([...current, ...addKeys])
          ].filter(k => !removeKeys.has(k));

          return tb().messages.update(
            now.id,
            { tags }
          );
        })
      )
    ),
  );
}

// ---- folders ----

const hasUse = (f, use) => Array.isArray(f.specialUse) && f.specialUse.includes(use);

async function accountFolders(run, accountId) {
  const all = await api(run, () => tb().folders.query({ accountId }));
  return (Array.isArray(all) ? all : []).filter((f) => realFolder(f, accountId));
}

// specialFolder returns the account's folder with that special use, or null.
async function specialFolder(run, accountId, use) {
  const list = await api(run, () => tb().folders.query({ accountId, specialUse: [use] }));
  return (Array.isArray(list) ? list : []).find((f) => realFolder(f, accountId) && hasUse(f, use)) || null;
}

// folderCapabilities returns what Thunderbird allows in the folder
// (canAddMessages and the rest), or null when it cannot say: an error
// leaves the decision to the move itself.
async function folderCapabilities(run, folder) {
  const f = tb().folders;
  if (!f || typeof f.getFolderCapabilities !== "function") return null;
  const v = await call(run, () => f.getFolderCapabilities(folder.id)).catch(() => null);
  return answered(v) || null;
}

// ---- Verified cross-account copies ----

// One message per request for the initial
// transactional integration. This bounds the
// duration and prevents partially processed batches.

async function verifiedCrossAccountCopies(
  ids,
  accountId,
  destinationAccount,
  folder, retentionFolder
) {

  if (ids.length !== 1) {
    fail(
      "invalid_argument",
      "Verified cross-account copies currently require exactly one message per request."
    );
  }

  const id = ids[0];

  const decoded = decodeId(id);

  if (decoded.accountId !== accountId) {
    fail("refused", CROSS_ACCOUNT);
  }

  const out = {
    done: [],
    failed: [],
    ...(retentionFolder ? { moved: [] } : { copied: [] }),
    pending: [],
    transfers: []
  };

  let result;

  try {

    const execute = retentionFolder ? executeVerifiedMove : executeVerifiedCopy;
    result = await execute({
      ...(retentionFolder ? { retention: {account: accountId, folder: retentionFolder} } : {}),
      source: {
        account: accountId,
        folder: decoded.folderPath
      },
      destination: {
        account: destinationAccount,
        folder
      },
      message_id: decoded.headerMessageId
    });

  } catch (e) {

    if (e instanceof TransferConflictError) {

      let visibleIds = [];

      try {

        visibleIds = await accessibleConflictIds(
          e.transferIds
        );

      } catch {

        // Access or journal failure must not
        // disclose protected transfer metadata.
      }

      out.failed.push({
        id,
        code: "refused",
        ...(visibleIds.length > 0
          ? {
              reason: "transfer_conflict",
              conflicting_transfer_ids: visibleIds
            }
          : {})
      });

      return out;
    }


    out.failed.push({
      id,
      code: isToolError(e)
        ? e.code
        : "thunderbird_error"
    });

    return out;
  }

  if (retentionFolder) {
    try {
      await getAccessibleTransfer(result.transfer_id);
    } catch {
      // Do not disclose a journal ID or hidden endpoint after revocation.
      out.failed.push({id, code: "refused", mayHaveCompleted: result.mayHaveCompleted !== false});
      return out;
    }
  }

  out.transfers.push({
    from: id,
    transfer_id: result.transfer_id,
    status: result.status,
    journal_state: result.journal_state,
    native_outcome:
      result.native_outcome ?? "unknown",
    integrity_verified: result.integrity_verified === true,
    mayHaveCompleted:
      result.status === "completed" ||
      result.mayHaveCompleted !== false,
    ...(typeof result.native_invoked === "boolean"
      ? { native_invoked: result.native_invoked }
      : {}),
    ...(result.source_retained_at_inspection === true
      ? { source_retained_at_inspection: true, source_absent_in_thunderbird_view: true }
      : {})
  });

  if (
    result.status === "completed" &&
    result.integrity_verified === true
  ) {

    out.done.push(id);

    out[retentionFolder ? "moved" : "copied"].push({
      from: id,
      to: encodeId(
        destinationAccount,
        folder,
        decoded.headerMessageId
      )
    });

  } else if (
    result.status === "failed" &&
    result.journal_state === "copy_not_invoked" &&
    result.native_invoked === false &&
    result.mayHaveCompleted === false
  ) {

    out.failed.push({
      id,
      code: "refused",
      transfer_id: result.transfer_id,
      journal_state: result.journal_state,
      reason: result.reason,
      native_invoked: false,
      mayHaveCompleted: false
    });

  } else {

    out.pending.push({
      id,
      transfer_id: result.transfer_id,
      journal_state: result.journal_state,
      reason: result.reason || "verification_required",
      mayHaveCompleted: true
    });
  }

  return out;
}

// ---- mail_move ----

async function mailMove(args, ctx) {
  const s = ctx.settings;
  const ids = idsArg(args);
  if (typeof args.folder !== "string" || args.folder.trim() === "") fail("invalid_argument", "folder must name the target folder.");
  const copy = boolArg(args, "copy") === true;

  const accounts = accountsOf(ids);
  if (accounts.size !== 1) fail("refused", CROSS_ACCOUNT);
  const [accountId] = accounts;
  if (args.account !== undefined && args.account !== accountId) fail("refused", CROSS_ACCOUNT);
  const destinationAccount =
    args.destination_account ?? accountId;

  if (typeof destinationAccount !== "string" ||
      !destinationAccount.trim()) {
    fail("invalid_argument", "Invalid destination account.");
  }

  assertAccountEnabled(accountId, s);
  assertAccountEnabled(destinationAccount, s);

  const retention = args.retention_folder;
  if (retention !== undefined && (copy || accountId === destinationAccount ||
      typeof retention !== "string" || !retention.trim())) {
    fail("invalid_argument", "retention_folder is only valid for cross-account moves.");
  }
  if (retention !== undefined) assertFolderAllowed(accountId, retention, s);

  // Require explicit retention; old clients cannot trigger retirement.

  if (!copy && accountId !== destinationAccount && !retention) {
    fail(
      "refused",
      "Cross-account moves are temporarily disabled. Use a verified copy instead."
    );
  }

  assertFolderAllowed(
    destinationAccount,
    args.folder,
    s
  );

  // Cross-account copies use the transactional
  // executor instead of the legacy native path.

  if (accountId !== destinationAccount) {

    return verifiedCrossAccountCopies(
      ids,
      accountId,
      destinationAccount,
      args.folder, retention
    );
  }

  return withOrganisationLock(() =>
    sameAccountMove(
      ids, accountId, destinationAccount,
      args, copy, s
    )
  );
}

async function sameAccountMove(
  ids, accountId, destinationAccount,
  args, copy, s
) {

  const run = newRun();
  const target = await folderByPath(
    run, destinationAccount, args.folder
  );

  if (target.accountId !== destinationAccount) {
    fail("refused", "Destination account mismatch.");
  }

  assertFolderAllowed(
    destinationAccount,
    target.path,
    s
  );

  // Trash and Junk are legitimate explicit message destinations.
  // Outbox remains forbidden because moving mail there could send it.
  const folders = await accountFolders(run, destinationAccount);
  const within = (uses) => {
    const roots = folders.filter((f) => uses.some((u) => hasUse(f, u)));
    return uses.some((u) => hasUse(target, u)) || roots.some((f) => target.path.startsWith(f.path.replace(/\/+$/, "") + "/"));
  };
  if (within(["outbox"])) fail("refused", "mail_move may not target the Outbox: mail there is queued to be sent.");
  // A folder that only holds other folders, such as an IMAP \Noselect
  // parent, cannot take mail.
  const caps = await folderCapabilities(run, target);
  if (caps && caps.canAddMessages === false) fail("invalid_argument", "This folder cannot hold messages.");

  if (accountId !== destinationAccount &&
      caps?.canAddMessages !== true) {

    fail("refused",
      "Cannot establish destination message capabilities.");
  }


  // The new id names the target folder; on IMAP the message may take a
  // moment to appear there. Thunderbird skips a copy into the message's
  // own folder without saying so, so that is refused.
  return forEachMessage(
    ids,
    run,
    s,
    async (h, id) => {
      if (h.folder.accountId !== accountId) fail("refused", CROSS_ACCOUNT);
      if (h.folder.accountId === destinationAccount &&
          h.folder.path === target.path) {
        if (copy) fail("refused", "The message is already in this folder, and Thunderbird makes no copy there.");
        return id;
      }
      // Establish uniqueness without trusting the cached ID.

      const unique = answered(await call(run, () =>
        findUniqueMessage(
          accountId,
          h.folder.path,
          h.headerMessageId
        )
      ));

      if (!unique || unique.id !== h.id) {
        fail("refused",
          "Cannot identify the source message unambiguously.");
      }

      const existing = await call(run, () =>
        findUniqueMessage(
          destinationAccount,
          target.path,
          h.headerMessageId
        )
      );

      if (existing === TIMEOUT) {
        fail("refused",
          "Cannot establish destination message uniqueness.");
      }

      if (existing) {
        fail("refused",
          "A message with the same Message-ID already exists at the destination.");
      }

      // Recheck permissions immediately before a transfer.
      const current = await load();

      if (current.paused || !current.groups?.organise) {
        fail("refused", "Message organisation is disabled.");
      }

      assertAccountEnabled(accountId, current);
      assertAccountEnabled(destinationAccount, current);

      assertFolderAllowed(
        accountId, h.folder.path, current
      );

      assertFolderAllowed(
        destinationAccount, target.path, current
      );

      if (!copy && accountId !== destinationAccount) {

        const sourceCaps = await folderCapabilities(
          run, h.folder
        );

        if (sourceCaps?.canDeleteMessages !== true) {
          fail("refused",
            "Source does not support safe message movement.");
        }
      }

      await protectedMessageTransfer(
        run,
        h,
        target,
        copy ? "copy" : "move",
        now => copy
          ? tb().messages.copy([now.id], target.id)
          : tb().messages.move([now.id], target.id)
      );

      return encodeId(
        destinationAccount,
        target.path,
        h.headerMessageId
      );
    },
    copy ? "copied" : "moved",
  );
}

// ---- mail_archive ----

const NO_ARCHIVE = "Archiving is not available for this account: it has no archive folder of its own that MCP for Thunderbird can check.";
const NO_IDENTITY = "Archiving is not available for this account: it has no identities, so Thunderbird would use another account's archive folder.";
const ELSEWHERE = "Thunderbird may archive this account's mail into a folder of another account";

// checkArchive refuses to archive this account's mail unless every folder
// Thunderbird may archive it into is allowed and, as far as can be told,
// in the account. Thunderbird archives into the archive folder set for the
// identity it picks for the message: one of the account's own identities
// or, for an account without identities such as Local Folders, any
// identity. That folder may be in another account. The add-on API does not
// say which folder an identity archives into, but Thunderbird marks each
// identity's archive folder with the "archives" special use
// (nsMsgIdentity::setFolderPref moves the Archive flag to the folder an
// identity is set to, once that folder exists), so the marked folders stand
// for the possible targets. Any marked folder in an account that is not
// enabled, or that is excluded or holds an excluded folder, blocks
// archiving, since any identity may archive into it. A marked folder in
// another enabled account that has identities of its own is taken to be
// that account's. One in an account without identities (other than a feed
// account, whose archive folder holds its own feed items) can belong to any
// identity, so it blocks archiving from every other account.
function checkArchive(accountId, accounts, marked, s) {
  const account = accounts.find((a) => a && a.id === accountId);
  if (!account || !Array.isArray(account.identities) || account.identities.length === 0) fail("not_enabled", NO_IDENTITY);
  const own = marked.filter((f) => f.accountId === accountId);
  if (own.length === 0) fail("not_enabled", NO_ARCHIVE);
  for (const f of marked) {
    if (f.accountId === accountId) continue;
    if (!s.accounts || s.accounts[f.accountId] !== true) fail("not_enabled", `${ELSEWHERE}, and that account is not enabled.`);
    if (isExcluded(f.accountId, f.path, s) || holdsExcluded(f, s)) fail("excluded", `${ELSEWHERE}, and that folder is excluded or holds an excluded folder.`);
    const other = accounts.find((a) => a && a.id === f.accountId);
    const shared = !other || ((!Array.isArray(other.identities) || other.identities.length === 0) && other.type !== "rss");
    if (shared) fail("refused", `${ELSEWHERE}. ${CROSS_ACCOUNT}`);
  }
  // Thunderbird may file into year or month subfolders; if any excluded
  // folder of the account is at or under an archive folder, nothing is
  // archived.
  for (const f of own) {
    assertFolderAllowed(accountId, f.path, s);
    if (holdsExcluded(f, s)) fail("excluded", "An excluded folder is inside this account's archive folder.");
  }
}

// holdsExcluded tells whether an excluded folder is at or under folder f.
function holdsExcluded(f, s) {
  const root = f.path.replace(/\/+$/, "");
  return (s.excludedFolders || []).some((ex) => {
    if (!ex || ex.accountId !== f.accountId) return false;
    const ep = String(ex.path ?? "").replace(/\/+$/, "");
    return ep === root || ep.startsWith(root + "/");
  });
}

// Waits for Thunderbird's word on the archived messages, each wait once for
// the whole call and after every message has been archived: RECHECK_MS for
// the event of a message still in sight, then EVENT_WAIT_MS for the events
// that name the new place of the rest. Both stay within the call's budget,
// so a late or missing event never keeps a message from being archived.
const RECHECK_MS = 500;
const EVENT_WAIT_MS = 3000;

// watchArchive collects messages.onMoved and messages.onCopied events while
// mail_archive runs, so it learns where Thunderbird put each message: the
// add-on is not told which folder an identity archives into, Thunderbird
// may file into a year or month subfolder, and it archives by copying when
// the message's folder cannot delete messages. Each event pairs the
// messages with their headers in the new folder; a message is known by the
// opaque id of its old place. On IMAP the event comes once Thunderbird has
// seen the message in the new folder, which can be after messages.archive
// has returned. Every event is a pair of message lists, and a list with
// more than one page stays open in Thunderbird until its last page is
// read, so the listener ends both (endList), also for moves that are none
// of this call's.
function watchArchive() {
  const msgs = tb().messages;
  const events = [
    ["moved", msgs.onMoved],
    ["copied", msgs.onCopied],
  ].filter(([, ev]) => ev && typeof ev.addListener === "function");
  const seen = new Map();
  let wake = null;
  const close = (list) => {
    if (list && typeof list.id === "string") endList(list.id);
  };
  const listeners = events.map(([kind, ev]) => {
    const listener = (from, to) => {
      close(from);
      close(to);
      const src = from && Array.isArray(from.messages) ? from.messages : [];
      const dst = to && Array.isArray(to.messages) ? to.messages : [];
      src.forEach((m, i) => {
        if (!m || !m.folder || typeof m.headerMessageId !== "string" || m.headerMessageId === "") return;
        const same = (x) => x && x.folder && x.headerMessageId === m.headerMessageId;
        const d = same(dst[i]) ? dst[i] : dst.find(same);
        if (!d) return;
        const key = encodeId(m.folder.accountId, m.folder.path, m.headerMessageId);
        if (!seen.has(key)) seen.set(key, { kind, to: d });
      });
      if (wake) wake();
    };
    ev.addListener(listener);
    return [ev, listener];
  });
  return {
    // seen gives {kind: "moved" or "copied", to: the header in the new
    // folder} for a message Thunderbird reported, or null.
    seen: (id) => seen.get(id) || null,
    // wait resolves once every id has been reported, or after ms or at the
    // run's deadline, whichever comes first.
    async wait(run, ids, ms) {
      const end = Math.min(Date.now() + ms, run.deadline);
      while (events.length > 0 && ids.some((id) => !seen.has(id)) && Date.now() < end) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, end - Date.now());
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = null;
      }
    },
    stop() {
      for (const [ev, listener] of listeners) ev.removeListener(listener);
    },
  };
}

// stillThere tells whether the message is still in the folder its id
// names. Thunderbird leaves out messages marked deleted on IMAP.
async function stillThere(run, id) {
  const gone = (e) => {
    if (isToolError(e) && e.code === "not_found") return null;
    throw e;
  };
  return (await api(run, () => resolveId(id).catch(gone))) !== null;
}

// inArchive tells whether folder f is one of its account's marked archive
// folders or under one. Thunderbird leaves a message where it is when it is
// already in the folder it would archive it into.
function inArchive(f, marked) {
  return marked.some((a) => a.accountId === f.accountId && (f.path === a.path || f.path.startsWith(a.path.replace(/\/+$/, "") + "/")));
}

// archivesByCopy tells whether Thunderbird archives the message by copying
// it, leaving the original in place: it does for a newsgroup and for a
// folder that cannot delete messages, such as a read-only shared IMAP
// folder. Without folders.getFolderCapabilities only a newsgroup is known.
async function archivesByCopy(run, h, accounts, caps) {
  const account = accounts.find((a) => a && a.id === h.folder.accountId);
  if (account && account.type === "nntp") return true;
  const key = h.folder.id ?? `${h.folder.accountId}:${h.folder.path}`;
  if (!caps.has(key)) caps.set(key, h.folder.id ? await folderCapabilities(run, h.folder) : null);
  const c = caps.get(key);
  return Boolean(c && c.canDeleteMessages === false);
}

async function mailArchive(args, ctx) {
  const s = ctx.settings;
  const ids = idsArg(args);
  const run = newRun();
  const listed = answered(await call(run, () => tb().accounts.list(false)));
  const accounts = Array.isArray(listed) ? listed : [];
  const all = answered(await call(run, () => tb().folders.query({ specialUse: ["archives"] })));
  const marked = (Array.isArray(all) ? all : []).filter((f) => f && realFolder(f, f.accountId) && hasUse(f, "archives"));
  const checked = new Set();
  for (const accountId of accountsOf(ids)) {
    checkArchive(accountId, accounts, marked, s);
    checked.add(accountId);
  }
  // Every message is archived first; only then does the call look at what
  // Thunderbird did, so the waits are spent once, not once per message.
  const allowed = (h) => h.folder && s.accounts && s.accounts[h.folder.accountId] === true && !isExcluded(h.folder.accountId, h.folder.path, s);
  const caps = new Map();
  const archived = [];
  const watch = watchArchive();
  try {
    const first = await forEachMessage(ids, run, s, async (h, id) => {
      if (!checked.has(h.folder.accountId)) fail("refused", CROSS_ACCOUNT);
      const copy = await archivesByCopy(run, h, accounts, caps);
      await protectedMessageTransfer(
        run,
        h,
        null,
        "archive",
        now => tb().messages.archive([now.id])
      );
      archived.push({ id, h, copy });
    });
    const failed = new Map(first.failed.map((f) => [f.id, f]));
    // Archiving has been asked for, so a check that fails now may come
    // after the change.
    const unsure = (p, e) => failed.set(p.id, { id: p.id, code: isToolError(e) ? e.code : "thunderbird_error", mayHaveCompleted: true });
    const quiet = async (list) => {
      const out = [];
      for (const p of list) {
        if (watch.seen(p.id)) continue;
        try {
          if (await stillThere(run, p.id)) out.push(p);
        } catch (e) {
          unsure(p, e);
        }
      }
      return out;
    };
    // A message Thunderbird said nothing about and that is still in its
    // folder gets RECHECK_MS for a late event. Still there after that, it
    // was already in its archive folder (done, its id unchanged), is being
    // copied (it waits for the copy's event), or was skipped.
    let still = await quiet(archived);
    if (still.length > 0) {
      await watch.wait(
        run,
        still.map((p) => p.id),
        RECHECK_MS,
      );
      still = await quiet(still.filter((p) => !failed.has(p.id)));
    }
    const inPlace = new Set();
    for (const p of still) {
      if (inArchive(p.h.folder, marked)) inPlace.add(p.id);
      else if (!p.copy) failed.set(p.id, { id: p.id, code: "not_enabled" });
    }
    const open = archived.filter((p) => !failed.has(p.id) && !inPlace.has(p.id));
    await watch.wait(
      run,
      open.map((p) => p.id),
      EVENT_WAIT_MS,
    );
    // A message Thunderbird put in a folder the settings do not allow has
    // left the accounts and folders MCP for Thunderbird may work with: it
    // is failed with refused, and its new id is not given. A copy that was
    // not seen may still be made.
    // A message that was out of sight at the check above (on IMAP a moved
    // message can be renumbered, and is then briefly found under neither
    // number) and got no event is looked for once more: back in its
    // archive folder, it was left in place.
    for (const p of open) {
      if (failed.has(p.id) || watch.seen(p.id) || p.copy || !inArchive(p.h.folder, marked)) continue;
      try {
        if (await stillThere(run, p.id)) inPlace.add(p.id);
      } catch (e) {
        unsure(p, e);
      }
    }
    const out = { done: [], failed: [], moved: [] };
    const done = new Map();
    for (const p of archived) {
      if (failed.has(p.id)) continue;
      const e = watch.seen(p.id);
      if (inPlace.has(p.id) && !e) done.set(p.id, ["moved", p.id]);
      else if (e && !allowed(e.to)) failed.set(p.id, { id: p.id, code: "refused", mayHaveCompleted: true });
      else if (e) done.set(p.id, [e.kind, encodeId(e.to.folder.accountId, e.to.folder.path, e.to.headerMessageId)]);
      else if (p.copy) failed.set(p.id, { id: p.id, code: "thunderbird_error", mayHaveCompleted: true });
      else done.set(p.id, null);
    }
    for (const id of ids) {
      if (failed.has(id)) out.failed.push(failed.get(id));
      else if (done.has(id)) {
        out.done.push(id);
        const n = done.get(id);
        if (n) (out[n[0]] ||= []).push({ from: id, to: n[1] });
      }
    }
    return out;
  } finally {
    watch.stop();
  }
}

// ---- mail_trash ----

async function mailTrash(args, ctx) {
  const s = ctx.settings;
  const ids = idsArg(args);
  const run = newRun();
  const trash = new Map();
  for (const accountId of accountsOf(ids)) {
    const f = await specialFolder(run, accountId, "trash");
    if (!f) fail("refused", "This account has no Trash folder.");
    assertFolderAllowed(accountId, f.path, s);
    trash.set(accountId, f);
  }
  return forEachMessage(
    ids,
    run,
    s,
    async (h, id) => {
      const t = trash.get(h.folder.accountId);
      if (!t) fail("refused", CROSS_ACCOUNT);
      if (h.folder.path === t.path) return id;
      await protectedMessageTransfer(
        run,
        h,
        t,
        "trash",
        now => tb().messages.move([now.id], t.id)
      );
      return encodeId(h.folder.accountId, t.path, h.headerMessageId);
    },
    "moved",
  );
}

// ---- mail_tags ----

const COLOR = /^#[0-9A-Fa-f]{6}$/;

// mailTags lists Thunderbird's tags, so an AI app can find the names to
// give mail_tag and mail_search and read the keys in message lists. Tags
// belong to the whole profile, not to one account, so the list is the same
// whichever accounts are enabled; with none enabled it is refused, as no
// tool may then read anything. Keys and labels are cleaned like headers.
async function mailTags(args, ctx) {
  if (enabledAccountIds(ctx.settings).length === 0) fail("not_enabled", "No account is enabled in MCP for Thunderbird.");
  const list = await tagList(newRun());
  return {
    tags: list
      .filter((t) => t && typeof t.key === "string" && t.key !== "")
      .map((t) => ({ key: clip(t.key), label: clip(t.tag), color: typeof t.color === "string" && COLOR.test(t.color) ? t.color : null })),
  };
}

HANDLERS.mail_mark = mailMark;
HANDLERS.mail_tag = mailTag;
HANDLERS.mail_move = mailMove;
HANDLERS.mail_archive = (args, ctx) =>
  withOrganisationLock(() => mailArchive(args, ctx));
HANDLERS.mail_trash = (args, ctx) =>
  withOrganisationLock(() => mailTrash(args, ctx));
HANDLERS.mail_tags = mailTags;

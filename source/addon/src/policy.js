/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Policy: the user's settings decide what a call may touch. Handlers call
// assertFolderAllowed again for every message and folder they reach.

import { fail } from "./errors.js";
import { groupOf, sendEnabled } from "./settings.js";
import { decodeId } from "./ids.js";

export const PAUSED_MESSAGE = "Paused by the user in Thunderbird";
export const UNSEEN_MESSAGE =
  "This folder is hidden for now: it is new, or does not exist. In an account with excluded folders, a new folder stays hidden until the user checks the excluded folders in MCP for Thunderbird settings and saves.";

const trimSlash = (p) => p.replace(/\/+$/, "");

// isExcluded matches an excluded folder and its subfolders. Paths are
// compared without trailing slashes; an entry that names the root (stored
// by hand, since save refuses it) excludes the whole account. In an
// account with exclusions, a folder the add-on has not seen yet is
// excluded too (isUnseen, exclusions.js): it may be an excluded folder
// renamed outside Thunderbird.

// A restricted account grants access only to explicitly
// permitted paths and their descendants.

export function isOutsideAllowedTree(accountId, folderPath, s) {

  const trees = s.allowedFolderTrees;

  if (trees === undefined) return false;

  if (!trees || typeof trees !== "object" ||
      Array.isArray(trees)) return true;

  if (!Object.hasOwn(trees, accountId)) return false;

  const roots = trees[accountId];

  if (!Array.isArray(roots)) return true;

  const path = trimSlash(String(folderPath));

  return !roots.some(root =>

    typeof root === "string" &&
    root.startsWith("/") &&
    root.length > 1 &&
    !root.endsWith("/") &&
    (path === root || path.startsWith(root + "/"))
  );
}

export function isExcluded(accountId, folderPath, s) {
  const path = trimSlash(String(folderPath));
  return isOutsideAllowedTree(accountId, path, s) ||
    isExcludedByPath(accountId, path, s) ||
    isUnseen(accountId, path, s);
}

function isExcludedByPath(accountId, path, s) {
  return (s.excludedFolders || []).some((ex) => {
    if (!ex || ex.accountId !== accountId) return false;
    const ep = trimSlash(String(ex.path ?? ""));
    return ep === "" || path === ep || path.startsWith(ep + "/");
  });
}

// isUnseen says whether a folder of an account with a folders-seen list
// (settings.knownFolders) is missing from it. The root is never unseen.
export function isUnseen(accountId, folderPath, s) {
  const known = s.knownFolders && s.knownFolders[accountId];
  if (!known || typeof known !== "object") return false;
  const path = trimSlash(String(folderPath));
  return path !== "" && !Object.hasOwn(known, path);
}

// Check explicit exclusions for a path that does not exist yet.
// Existing folders must still pass assertFolderAllowed.
export function assertFutureFolderAllowed(accountId, folderPath, s) {
  const path = trimSlash(String(folderPath));

  if (isOutsideAllowedTree(accountId, path, s)) {
    fail("excluded", "Folder outside authorised hierarchies.");
  }


  if (isExcludedByPath(accountId, path, s)) {
    fail("excluded", "The future folder path is excluded.");
  }
}

export function assertFolderAllowed(accountId, folderPath, s) {
  const path = trimSlash(String(folderPath));

  if (isOutsideAllowedTree(accountId, path, s)) {
    fail("excluded", "Folder outside authorised hierarchies.");
  }

  if (isExcludedByPath(accountId, path, s)) fail("excluded", "This folder is excluded in MCP for Thunderbird settings.");
  if (isUnseen(accountId, path, s)) fail("excluded", UNSEEN_MESSAGE);
}

export function assertAccountEnabled(accountId, s) {
  if (!s.accounts || s.accounts[accountId] !== true) fail("not_enabled", "This account is not enabled in MCP for Thunderbird.");
}

export function enabledAccountIds(s) {
  return Object.keys(s.accounts || {}).filter((id) => s.accounts[id] === true);
}

const CROSS_ACCOUNT = "Moving mail between accounts is not allowed.";

// WRITES_FROM holds the tools whose `account` is the account to write
// from: a reply or forward may be written from another enabled account
// than the original's (compose.js, writer), so for them `account` need
// not be the id's account. Nothing moves; both accounts are still checked.
const WRITES_FROM = new Set(["mail_draft", "mail_compose"]);

// NO_ACCOUNT holds the tools that take no account, with why. An account
// sent to one of them (an older client may still send one) is refused
// before it is checked, so the answer is not "enable this account".
const NO_ACCOUNT = {
  mail_contacts: "mail_contacts takes no account: address books belong to the whole profile, not to one account.",
  mail_tags: "mail_tags takes no account: tags belong to the whole profile, not to one account.",
};

// check refuses a call the settings do not allow. Order: paused, tool
// group, an account the tool does not take, argument types, account, the
// ids (an id in another account than `account` is refused, except for a
// reply or forward, WRITES_FROM), then the folder. Policy owns the
// account and folder checks; handlers repeat assertFolderAllowed for every
// message they reach.
export function check(tool, args, s) {
  args = args || {};
  if (s.paused) fail("paused", PAUSED_MESSAGE);

  const group = groupOf(tool);
  if (!group) fail("invalid_argument", "Unknown tool.");
  if (group === "send" ? !sendEnabled(s) : !(s.groups && s.groups[group])) {
    fail("not_enabled", `The ${group} tools are turned off in MCP for Thunderbird.`);
  }

  const has = (k) => Object.prototype.hasOwnProperty.call(args, k);
  if (has("account") && Object.hasOwn(NO_ACCOUNT, tool)) fail("invalid_argument", NO_ACCOUNT[tool]);
  if (has("account") && typeof args.account !== "string") fail("invalid_argument", "account must be a string.");
  if (has("id") && typeof args.id !== "string") fail("invalid_argument", "id must be a string.");
  if (has("ids") && !(Array.isArray(args.ids) && args.ids.every((x) => typeof x === "string"))) {
    fail("invalid_argument", "ids must be a list of strings.");
  }
  if (has("folder") && typeof args.folder !== "string") fail("invalid_argument", "folder must be a string.");

  if (has("account")) assertAccountEnabled(args.account, s);

  // Implicit destinations and identity selection may affect
  // folders outside an explicitly authorised hierarchy.

  if (["mail_archive", "mail_draft",
       "mail_compose", "mail_send"].includes(tool)) {

    const trees = s.allowedFolderTrees || {};

    const restricted = enabledAccountIds(s).some(
      id => Object.hasOwn(trees, id)
    );

    if (restricted) {
      fail("refused",
        "Implicit account-wide operations are disabled while a restricted account is enabled.");
    }
  }

  if (tool === "mail_filter_suggest" &&
      Object.hasOwn(
        s.allowedFolderTrees || {}, args.account
      )) {
    fail("excluded",
      "Account-wide filter suggestions require unrestricted folder access.");
  }


  if (has("retention_folder") && (!["mail_move", "folder_move"].includes(tool) ||
      typeof args.retention_folder !== "string" || !args.retention_folder.trim())) {
    fail("invalid_argument", "retention_folder is only valid for cross-account moves.");
  }

  if (has("destination_account")) {

    if (!["mail_move", "folder_move", "folder_copy"].includes(tool)) {
      fail("invalid_argument",
        "This tool does not accept a destination account.");
    }

    if (typeof args.destination_account !== "string" ||
        !args.destination_account.trim()) {
      fail("invalid_argument",
        "destination_account must be a nonempty string.");
    }

    assertAccountEnabled(args.destination_account, s);
  }


  const ids = [];
  if (has("id")) ids.push(args.id);
  if (has("ids")) ids.push(...args.ids);
  const idAccounts = new Set();
  for (const id of ids) {
    const { accountId, folderPath } = decodeId(id);
    assertAccountEnabled(accountId, s);
    assertFolderAllowed(accountId, folderPath, s);
    if (has("account") && accountId !== args.account && !WRITES_FROM.has(tool)) fail("refused", CROSS_ACCOUNT);
    idAccounts.add(accountId);
  }


  if (tool === "mail_move" &&
      has("destination_account") &&
      has("folder")) {

    if (idAccounts.size > 1) {
      fail("refused", CROSS_ACCOUNT);
    }

    assertFolderAllowed(
      args.destination_account,
      args.folder,
      s
    );

    return;
  }

  if (has("folder")) {
    if (idAccounts.size > 1) fail("refused", CROSS_ACCOUNT);
    const accounts = new Set(idAccounts);
    if (has("account")) accounts.add(args.account);
    if (accounts.size === 0) {
      const enabled = enabledAccountIds(s);
      if (enabled.length !== 1) fail("invalid_argument", "Name the account for this folder.");
      accounts.add(enabled[0]);
    }
    for (const a of accounts) assertFolderAllowed(a, args.folder, s);
  }
}

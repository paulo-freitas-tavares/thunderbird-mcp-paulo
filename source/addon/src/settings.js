/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Settings live in storage.local under "settings". They are changed only
// from the add-on's own pages, never over MCP. The background changes
// them too, but only to follow what Thunderbird reports: excluded folders
// that were renamed or moved, the folders seen in accounts with excluded
// folders (knownFolders, exclusions.js) and accounts that were deleted.

import { fail } from "./errors.js";

export const STORAGE_KEY = "settings";

// Tool groups, in catalogue order (Shared contracts).
export const GROUPS = Object.freeze({
  read: Object.freeze(["mail_accounts", "mail_folders", "mail_search", "mail_read", "mail_thread", "mail_attachment", "mail_filter_suggest", "mail_tags", "filter_list", "filter_read"]),
  contacts: Object.freeze(["mail_contacts"]),
  organise: Object.freeze(["mail_mark", "mail_tag", "mail_move", "mail_archive", "mail_trash", "folder_create", "folder_rename", "folder_move", "folder_copy", "folder_delete_preview", "folder_delete", "folder_delete_reconcile", "filter_create", "filter_update", "filter_delete", "filter_add_sender", "filter_enable", "filter_run_preview", "filter_run", "mail_transfer_list", "mail_transfer_inspect", "mail_transfer_reconcile"]),
  compose: Object.freeze(["mail_draft", "mail_compose"]),
  send: Object.freeze(["mail_send"]),
});

// Catalogue order of the groups, as the host lists the tools.
const ORDER = ["read", "contacts", "organise", "compose", "send"];

export function groupOf(tool) {
  return ORDER.find((g) => GROUPS[g].includes(tool)) || null;
}

export const DEFAULTS = Object.freeze({
  accounts: Object.freeze({}),
  groups: Object.freeze({ read: true, organise: true, compose: false, contacts: false }),
  send: Object.freeze({ enabled: false, allow: Object.freeze([]) }),
  attachmentDir: "",
  excludedFolders: Object.freeze([]),
  knownFolders: Object.freeze({}),
  allowedFolderTrees: Object.freeze({}),
  paused: false,
  setupDone: false,
  instance: "",
});

// Setup levels (spec §6).
export const LEVELS = Object.freeze({
  read_only: Object.freeze({ read: true, organise: false, compose: false, contacts: false }),
  read_organise: Object.freeze({ read: true, organise: true, compose: false, contacts: false }),
  read_organise_draft: Object.freeze({ read: true, organise: true, compose: true, contacts: false }),
});

export function sendEnabled(s) {
  return Boolean(s.send && s.send.enabled && Array.isArray(s.send.allow) && s.send.allow.length > 0);
}

// enabledTools lists the tools the settings allow, in catalogue order.
// mail_send needs direct send on and a non-empty allowlist; the background
// also drops it while the messages.send permission is not granted.
export function enabledTools(s) {
  const out = [];
  for (const g of ORDER) {
    const on = g === "send" ? sendEnabled(s) : Boolean(s.groups && s.groups[g]);
    if (on) out.push(...GROUPS[g]);
  }
  return out;
}

function newInstance() {
  return globalThis.crypto.randomUUID().replaceAll("-", "");
}

function plain(v) {
  return JSON.parse(JSON.stringify(v));
}

// merge applies a patch: top-level fields replace, groups and send merge.
function merge(base, patch = {}) {
  const out = { ...plain(base), ...plain(patch) };
  out.groups = { ...base.groups, ...(patch.groups || {}) };
  out.send = { ...base.send, ...(patch.send || {}) };
  return out;
}

// seedSettings reads settings-seed.json from the add-on package: the
// initial settings of an end-to-end test build. A release build carries
// the file with an empty object (packaging/build-xpi.mjs and
// packaging/check.sh hold it to that, ruling R2), so nothing is seeded there.
async function seedSettings() {
  try {
    const res = await globalThis.fetch(globalThis.messenger.runtime.getURL("settings-seed.json"));
    if (!res || !res.ok) return null;
    const v = await res.json();
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// load and save run one at a time, so concurrent first loads agree on
// one instance id and concurrent saves do not lose each other's changes.
// Each of the add-on's pages (background, options, setup) has its own
// copy of this module, so the queue alone orders only one page's calls:
// every load and save also holds the Web Lock named after the storage key,
// which all the add-on's pages share (they have one origin). Without Web
// Locks only the queue orders them.
let queue = Promise.resolve();

const locks = () => (globalThis.navigator && globalThis.navigator.locks) || null;

function serial(fn) {
  const locked = () => {
    const l = locks();
    return l ? l.request(STORAGE_KEY, () => fn()) : fn();
  };
  const next = queue.then(locked, locked);
  queue = next.catch(() => {});
  return next;
}

// normaliseExcluded strips trailing slashes and refuses entries that name
// no folder (an empty or root path) or no account.
export function normaliseExcluded(list) {
  if (!Array.isArray(list)) fail("invalid_argument", "Excluded folders must be a list.");
  return list.map((ex) => {
    const accountId = ex && ex.accountId;
    const path = ex && typeof ex.path === "string" ? ex.path.replace(/\/+$/, "") : "";
    if (typeof accountId !== "string" || accountId === "" || path === "") {
      fail("invalid_argument", "An excluded folder needs an account and a folder path.");
    }
    return { accountId, path };
  });
}


// Explicit folder-tree permissions.
// Missing account: unrestricted by this additional policy.
// Empty list: no folder access.

export function normaliseAllowedFolderTrees(value) {

  if (!value || typeof value !== "object" ||
      Array.isArray(value)) {
    fail("invalid_argument", "Invalid allowed folder trees.");
  }

  const result = Object.create(null);

  for (const [account, paths] of Object.entries(value)) {

    if (!account ||
        ["__proto__", "constructor", "prototype"].includes(account) ||
        !Array.isArray(paths)) {
      fail("invalid_argument", "Invalid folder tree account.");
    }

    result[account] = [...new Set(paths.map(path => {

      if (typeof path !== "string" ||
          !path.startsWith("/") ||
          /[\x00-\x1f\x7f]/.test(path)) {
        fail("invalid_argument", "Invalid allowed folder path.");
      }

      path = path.replace(/\/+$/, "");

      if (!path ||
          path.slice(1).split("/").some(
            p => !p || p === "." || p === ".."
          )) {
        fail("invalid_argument", "Invalid allowed folder tree.");
      }

      return path;

    }))];
  }

  return result;
}

async function loadNow() {
  const local = globalThis.messenger.storage.local;
  const stored = (await local.get(STORAGE_KEY))[STORAGE_KEY];
  let s;
  let dirty = false;
  if (stored && typeof stored === "object") {
    s = merge(DEFAULTS, stored);
  } else {
    s = merge(DEFAULTS, (await seedSettings()) || {});
    dirty = true;
  }
  if (typeof s.instance !== "string" || !/^[0-9a-f]{32}$/.test(s.instance)) {
    s.instance = newInstance();
    dirty = true;
  }
  if (dirty) await local.set({ [STORAGE_KEY]: s });
  return s;
}

export function load() {
  return serial(loadNow);
}

async function saveNow(current, patch) {
  const s = merge(current, patch);
  if (patch && "excludedFolders" in patch) s.excludedFolders = normaliseExcluded(patch.excludedFolders);
  if (patch && "allowedFolderTrees" in patch) {
    s.allowedFolderTrees =
      normaliseAllowedFolderTrees(patch.allowedFolderTrees);
  }

  s.instance = current.instance;
  await globalThis.messenger.storage.local.set({ [STORAGE_KEY]: s });
  return s;
}

export function save(patch) {
  return serial(async () => saveNow(await loadNow(), patch));
}

// update saves the patch that fn(current settings) returns, in the same
// turn as the load, so a change made meanwhile, in this page or another
// (serial), is not lost. fn returning
// null saves nothing. It resolves to the settings now stored.
export function update(fn) {
  return serial(async () => {
    const current = await loadNow();
    const patch = fn(current);
    return patch ? saveNow(current, patch) : current;
  });
}

/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { install, fetchFrom, webLocks } from "./mocks/messenger.js";
import { DEFAULTS, LEVELS, GROUPS, load, save, update, enabledTools } from "../src/settings.js";

const READ = ["mail_accounts", "mail_folders", "mail_search", "mail_read", "mail_thread", "mail_attachment", "mail_filter_suggest", "mail_tags", "filter_list", "filter_read"];
const ORGANISE = ["mail_mark", "mail_tag", "mail_move", "mail_archive", "mail_trash", "folder_create", "folder_rename", "folder_move", "folder_copy", "folder_delete_preview", "folder_delete", "folder_delete_reconcile", "filter_create", "filter_update", "filter_delete", "filter_add_sender", "filter_enable", "filter_run_preview", "filter_run", "mail_transfer_list", "mail_transfer_inspect", "mail_transfer_reconcile"];
const COMPOSE = ["mail_draft", "mail_compose"];

let mock;
beforeEach(() => {
  mock = install();
  globalThis.fetch = fetchFrom({});
});

test("DEFAULTS match the Global Constraints", () => {
  assert.deepEqual(DEFAULTS.accounts, {});
  assert.deepEqual(DEFAULTS.groups, { read: true, organise: true, compose: false, contacts: false });
  assert.deepEqual(DEFAULTS.send, { enabled: false, allow: [] });
  assert.equal(DEFAULTS.paused, false);
  assert.equal(DEFAULTS.setupDone, false);
  assert.equal(DEFAULTS.attachmentDir, "");
  assert.deepEqual(DEFAULTS.excludedFolders, []);
  assert.deepEqual(DEFAULTS.knownFolders, {});
  assert.ok(Object.isFrozen(DEFAULTS));
});

test("tool groups match the shared contract", () => {
  assert.deepEqual(GROUPS.read, READ);
  assert.deepEqual(GROUPS.contacts, ["mail_contacts"]);
  assert.deepEqual(GROUPS.organise, ORGANISE);
  assert.deepEqual(GROUPS.compose, COMPOSE);
  assert.deepEqual(GROUPS.send, ["mail_send"]);
});

test("enabledTools for each level", () => {
  const s = (groups) => ({ ...DEFAULTS, groups });
  assert.deepEqual(enabledTools(s(LEVELS.read_only)), READ);
  assert.deepEqual(enabledTools(s(LEVELS.read_organise)), [...READ, ...ORGANISE]);
  assert.deepEqual(enabledTools(s(LEVELS.read_organise_draft)), [...READ, ...ORGANISE, ...COMPOSE]);
  assert.deepEqual(enabledTools(s({ ...LEVELS.read_only, contacts: true })), [...READ, "mail_contacts"]);
  assert.deepEqual(enabledTools(DEFAULTS), [...READ, ...ORGANISE]);
});

test("mail_send appears only with send.enabled and a non-empty allowlist", () => {
  const s = (send) => ({ ...DEFAULTS, send });
  assert.equal(enabledTools(s({ enabled: true, allow: [] })).includes("mail_send"), false);
  assert.equal(enabledTools(s({ enabled: false, allow: ["a@b.test"] })).includes("mail_send"), false);
  assert.equal(enabledTools(s({ enabled: true, allow: ["a@b.test"] })).at(-1), "mail_send");
});

test("load on empty storage gives defaults and a kept 32-hex instance", async () => {
  const s = await load();
  assert.match(s.instance, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...s, instance: "" }, { ...DEFAULTS, instance: "" });
  const again = await load();
  assert.equal(again.instance, s.instance);
  assert.equal((await mock.messenger.storage.local.get("settings")).settings.instance, s.instance);
});

test("save merges groups and send and keeps the instance", async () => {
  const first = await load();
  const s = await save({ groups: { compose: true }, send: { allow: ["x@y.test"] }, accounts: { a1: true } });
  assert.deepEqual(s.groups, { read: true, organise: true, compose: true, contacts: false });
  assert.deepEqual(s.send, { enabled: false, allow: ["x@y.test"] });
  assert.deepEqual(s.accounts, { a1: true });
  assert.equal(s.instance, first.instance);
  assert.deepEqual(await load(), s);
});

test("settings-seed.json seeds empty storage only (R2)", async () => {
  globalThis.fetch = fetchFrom({ "settings-seed.json": { accounts: { acc1: true }, setupDone: true, attachmentDir: "/tmp/x" } });
  const s = await load();
  assert.deepEqual(s.accounts, { acc1: true });
  assert.equal(s.setupDone, true);
  assert.equal(s.attachmentDir, "/tmp/x");
  assert.deepEqual(s.groups, DEFAULTS.groups);

  // Stored settings win over the package file from then on.
  await save({ accounts: {} });
  assert.deepEqual((await load()).accounts, {});
});

test("settings-seed.json is ignored when storage already has settings", async () => {
  await mock.messenger.storage.local.set({ settings: { ...DEFAULTS, instance: "a".repeat(32) } });
  globalThis.fetch = fetchFrom({ "settings-seed.json": { accounts: { acc1: true } } });
  assert.deepEqual((await load()).accounts, {});
});

test("concurrent loads on empty storage agree on the stored instance", async () => {
  const all = await Promise.all([load(), load(), load()]);
  const stored = (await mock.messenger.storage.local.get("settings")).settings.instance;
  assert.match(stored, /^[0-9a-f]{32}$/);
  for (const s of all) assert.equal(s.instance, stored);
});

test("concurrent saves both persist", async () => {
  await Promise.all([save({ groups: { compose: true } }), save({ accounts: { a1: true } }), save({ send: { enabled: true } })]);
  const s = await load();
  assert.equal(s.groups.compose, true);
  assert.deepEqual(s.accounts, { a1: true });
  assert.equal(s.send.enabled, true);
});

test("excluded folder paths are normalised; empty and root paths are refused", async () => {
  const s = await save({ excludedFolders: [{ accountId: "a1", path: "Private//" }] });
  assert.deepEqual(s.excludedFolders, [{ accountId: "a1", path: "Private" }]);
  for (const path of ["", "/", "//"]) {
    await assert.rejects(save({ excludedFolders: [{ accountId: "a1", path }] }), { code: "invalid_argument" });
  }
  await assert.rejects(save({ excludedFolders: [{ accountId: "", path: "X" }] }), { code: "invalid_argument" });
  assert.deepEqual((await load()).excludedFolders, [{ accountId: "a1", path: "Private" }]);
});

test("update saves what its function returns from the settings of the same turn", async () => {
  await save({ accounts: { a1: true } });
  const [a, b] = await Promise.all([
    update((cur) => ({ accounts: { ...cur.accounts, a2: true } })),
    update((cur) => ({ accounts: { ...cur.accounts, a3: true } })),
  ]);
  assert.deepEqual(a.accounts, { a1: true, a2: true });
  assert.deepEqual(b.accounts, { a1: true, a2: true, a3: true }, "the second sees the first");
  const same = await update(() => null);
  assert.deepEqual(same.accounts, { a1: true, a2: true, a3: true });
  await assert.rejects(update(() => ({ excludedFolders: [{ accountId: "a1", path: "/" }] })), { code: "invalid_argument" });
});

// Each of the add-on's pages loads its own copy of settings.js: two copies
// stand for the background page and the options page.
test("updates from two pages' copies of the module do not lose each other's changes", async () => {
  const pageA = await import("../src/settings.js?page=background");
  const pageB = await import("../src/settings.js?page=options");
  assert.notEqual(pageA.update, pageB.update);
  await save({ accounts: { a1: true }, excludedFolders: [{ accountId: "a1", path: "Private" }] });
  // storage answers a little later, as the real one does, so the two
  // loads would both run before either save
  const local = mock.messenger.storage.local;
  const { get, set } = local;
  const later = () => new Promise((r) => setTimeout(r, 5));
  local.get = async (k) => (await later(), get(k));
  local.set = async (v) => (await later(), set(v));
  const had = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { locks: webLocks() }, configurable: true, writable: true });
  try {
    await Promise.all([
      pageA.update((cur) => ({ knownFolders: { ...cur.knownFolders, a1: { INBOX: true, Private: true, New: true } } })),
      pageB.update((cur) => ({ excludedFolders: [...cur.excludedFolders, { accountId: "a1", path: "Secret" }], groups: { compose: true } })),
    ]);
  } finally {
    if (had) Object.defineProperty(globalThis, "navigator", had);
    else delete globalThis.navigator;
    local.get = get;
    local.set = set;
  }
  const s = await load();
  assert.deepEqual(s.excludedFolders, [{ accountId: "a1", path: "Private" }, { accountId: "a1", path: "Secret" }]);
  assert.equal(s.groups.compose, true);
  assert.deepEqual(s.knownFolders, { a1: { INBOX: true, Private: true, New: true } });
});

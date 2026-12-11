/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { install, fetchFrom } from "./mocks/messenger.js";
import { dispatch } from "../src/rpc.js";
import { save } from "../src/settings.js";
import { encodeId, clearIdCache, primeFromEvent } from "../src/ids.js";
import { SEARCH } from "../src/handlers/read.js";
import "../src/handlers/organise.js";
import "../src/handlers/transfers.js";

const ACCOUNTS = [
  {
    id: "a1",
    name: "Work",
    type: "imap",
    folders: ["INBOX", "Archives", "Trash", "Junk", "Trash/Old", "Work", "Private", "OnlyA1"],
    specialUse: { INBOX: ["inbox"], Archives: ["archives"], Trash: ["trash"], Junk: ["junk"] },
    identities: [{ id: "id1", accountId: "a1", email: "work@example.org" }],
  },
  {
    id: "a2",
    name: "Home",
    type: "imap",
    folders: ["INBOX", "Trash", "OnlyA2"],
    specialUse: { INBOX: ["inbox"], Trash: ["trash"] },
    identities: [{ id: "id2", accountId: "a2", email: "home@example.org" }],
  },
  { id: "a3", name: "Bare", type: "imap", folders: ["INBOX"], specialUse: { INBOX: ["inbox"] }, identities: [{ id: "id3", accountId: "a3", email: "bare@example.org" }] },
  {
    id: "a4",
    name: "Local Folders",
    type: "none",
    folders: ["Inbox", "Unsent Messages", "Unsent Messages/Later", "Kept"],
    specialUse: { Inbox: ["inbox"], "Unsent Messages": ["outbox"] },
  },
];

let mock;
let budget;
beforeEach(async () => {
  clearIdCache();
  budget = SEARCH.budgetMs;
  mock = install({ accounts: ACCOUNTS });
  globalThis.fetch = fetchFrom({});
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [{ accountId: "a1", path: "Private" }] });
});
afterEach(() => {
  SEARCH.budgetMs = budget;
});

const call = (tool, args) => dispatch({ type: "call", id: "c1", tool, args, client: "test" });

// add puts a message in a folder and returns its opaque id.
function add(account, path, n, extra = {}) {
  const h = mock.addMessage(account, path, { headerMessageId: `msg${n}@example.org`, ...extra });
  return { num: h.id, id: encodeId(account, path, h.headerMessageId) };
}
const folderOf = (num) => mock.store.get(num).folder;
const noOrganiseCalls = () =>
  assert.deepEqual([mock.calls.update, mock.calls.move, mock.calls.copy, mock.calls.archive, mock.calls.delete].map((c) => c.length), [0, 0, 0, 0, 0]);

test("mail_mark sets read and flagged", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_mark", { ids: [m.id], read: true, flagged: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.content, { done: [m.id], failed: [] });
  assert.equal(mock.store.get(m.num).read, true);
  assert.equal(mock.store.get(m.num).flagged, true);
  const r2 = await call("mail_mark", { ids: [m.id], read: false });
  assert.deepEqual(r2.content.done, [m.id]);
  assert.equal(mock.store.get(m.num).read, false);
  assert.equal(mock.store.get(m.num).flagged, true);
});

test("mail_mark without read or flagged is invalid_argument", async () => {
  const m = add("a1", "INBOX", 1);
  for (const args of [{ ids: [m.id] }, { ids: [m.id], read: "yes" }, { ids: [] }, {}]) {
    const r = await call("mail_mark", args);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "invalid_argument");
  }
  noOrganiseCalls();
});

test("TestMoveCrossAccountRefused", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_move", { account: "a2", ids: [m.id], folder: "INBOX" });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");
  assert.equal(r.error.message, "Moving mail between accounts is not allowed.");
  noOrganiseCalls();
  assert.equal(folderOf(m.num).accountId, "a1");
});

test("TestMoveMixedAccountsRefused", async () => {
  const m1 = add("a1", "INBOX", 1);
  const m2 = add("a2", "INBOX", 2);
  const r = await call("mail_move", { ids: [m1.id, m2.id], folder: "INBOX" });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");
  assert.equal(r.error.message, "Moving mail between accounts is not allowed.");
  noOrganiseCalls();
});

test("mail_move to a folder that exists only in another account is not_found", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_move", { ids: [m.id], folder: "OnlyA2" });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "not_found");
  noOrganiseCalls();
  assert.equal(folderOf(m.num).accountId, "a1");
});

test("TestMoveIntoExcludedRefused", async () => {
  const m = add("a1", "INBOX", 1);
  for (const folder of ["Private", "Private/Sub"]) {
    const r = await call("mail_move", { ids: [m.id], folder });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "excluded");
  }
  // copy is no way round it
  const c = await call("mail_move", { ids: [m.id], folder: "Private", copy: true });
  assert.equal(c.error.code, "excluded");
  noOrganiseCalls();
});

test("moving mail out of an excluded folder is refused", async () => {
  const m = add("a1", "Private", 1);
  const r = await call("mail_move", { ids: [m.id], folder: "INBOX" });
  assert.equal(r.error.code, "excluded");
  const t = await call("mail_trash", { ids: [m.id] });
  assert.equal(t.error.code, "excluded");
  noOrganiseCalls();
});

test("mail_move permits explicit Trash and Junk destinations and recovery", async () => {
  let n = 300;
  for (const folder of ["Trash", "Junk", "Trash/Old"]) {
    for (const copy of [false, true]) {
      const m = add("a1", "INBOX", n++);
      const r = await call("mail_move", { ids: [m.id], folder, copy });
      assert.equal(r.ok, true, folder);
      assert.equal(r.content.done.length, 1, JSON.stringify(r));
      assert.equal(r.content.failed.length, 0);
      const dest = r.content[copy ? "copied" : "moved"][0].to;
      const recovered = await call("mail_move", { ids: [dest], folder: "Work" });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.content.done.length, 1, JSON.stringify(recovered));
    }
  }
  assert.equal(mock.calls.delete.length, 0);
});

test("mail_move moves within the account and mail_move copy copies", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_move", { ids: [m.id], folder: "Work" });
  assert.deepEqual(r.content, { done: [m.id], failed: [], moved: [{ from: m.id, to: encodeId("a1", "Work", "msg1@example.org") }] });
  assert.equal(folderOf(m.num).path, "Work");
  assert.equal(mock.calls.move.length, 1);

  const m2 = add("a1", "INBOX", 2);
  const c = await call("mail_move", { ids: [m2.id], folder: "Work", copy: true });
  assert.deepEqual(c.content, { done: [m2.id], failed: [], copied: [{ from: m2.id, to: encodeId("a1", "Work", "msg2@example.org") }] });
  assert.equal(folderOf(m2.num).path, "INBOX");
  assert.equal(mock.calls.copy.length, 1);
  assert.equal([...mock.store.values()].filter((h) => h.headerMessageId === "msg2@example.org").length, 2);
  assert.equal(mock.calls.delete.length, 0);
});

test("mail_move needs a folder and a boolean copy", async () => {
  const m = add("a1", "INBOX", 1);
  for (const args of [{ ids: [m.id] }, { ids: [m.id], folder: "" }, { ids: [m.id], folder: "Work", copy: "yes" }]) {
    const r = await call("mail_move", args);
    assert.equal(r.error.code, "invalid_argument");
  }
  noOrganiseCalls();
});

test("TestTrashUsesMoveNotDelete", async () => {
  const m1 = add("a1", "INBOX", 1);
  const m2 = add("a2", "INBOX", 2);
  const r = await call("mail_trash", { ids: [m1.id, m2.id] });
  assert.deepEqual(r.content, {
    done: [m1.id, m2.id],
    failed: [],
    moved: [
      { from: m1.id, to: encodeId("a1", "Trash", "msg1@example.org") },
      { from: m2.id, to: encodeId("a2", "Trash", "msg2@example.org") },
    ],
  });
  assert.equal(folderOf(m1.num).path, "Trash");
  assert.equal(folderOf(m1.num).accountId, "a1");
  assert.equal(folderOf(m2.num).path, "Trash");
  assert.equal(folderOf(m2.num).accountId, "a2");
  assert.equal(mock.calls.delete.length, 0);
  assert.equal(mock.calls.move.length, 2);
  assert.ok(mock.store.has(m1.num) && mock.store.has(m2.num));
});

test("mail_trash with no Trash folder is refused", async () => {
  const m = add("a3", "INBOX", 1);
  const r = await call("mail_trash", { ids: [m.id] });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");
  assert.equal(r.error.message, "This account has no Trash folder.");
  noOrganiseCalls();
});

test("mail_trash leaves a message already in Trash where it is", async () => {
  const m = add("a1", "Trash", 1);
  const r = await call("mail_trash", { ids: [m.id] });
  assert.deepEqual(r.content, { done: [m.id], failed: [], moved: [{ from: m.id, to: m.id }] });
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("mail_archive uses messages.archive", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content, { done: [m.id], failed: [], moved: [{ from: m.id, to: encodeId("a1", "Archives", "msg1@example.org") }] });
  assert.equal(folderOf(m.num).path, "Archives");
  assert.equal(mock.calls.archive.length, 1);
  assert.equal(mock.calls.delete.length, 0);
});

test("mail_archive is refused when the account's archive folder is excluded", async () => {
  await save({ excludedFolders: [{ accountId: "a1", path: "Archives" }] });
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_archive", { ids: [m.id] });
  assert.equal(r.error.code, "excluded");
  noOrganiseCalls();
});

test("mail_trash is refused when the account's Trash is excluded", async () => {
  await save({ excludedFolders: [{ accountId: "a1", path: "Trash" }] });
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_trash", { ids: [m.id] });
  assert.equal(r.error.code, "excluded");
  noOrganiseCalls();
});

test("mail_tag adds and removes by key or by label", async () => {
  const m = add("a1", "INBOX", 1, { tags: ["$label4"] });
  const r = await call("mail_tag", { ids: [m.id], add: ["important"], remove: ["To Do"] });
  assert.deepEqual(r.content, { done: [m.id], failed: [] });
  assert.deepEqual(mock.store.get(m.num).tags, ["$label1"]);
  const r2 = await call("mail_tag", { ids: [m.id], add: ["$label4", "Important"] });
  assert.deepEqual(r2.content.done, [m.id]);
  assert.deepEqual([...mock.store.get(m.num).tags].sort(), ["$label1", "$label4"]);
});

test("TestTagUnknownRefused", async () => {
  const m = add("a1", "INBOX", 1);
  for (const args of [{ ids: [m.id], add: ["Nonexistent"] }, { ids: [m.id], remove: ["Nonexistent"] }, { ids: [m.id] }, { ids: [m.id], add: [5] }]) {
    const r = await call("mail_tag", args);
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "invalid_argument");
  }
  noOrganiseCalls();
});

test("TestPartialFailureReported", async () => {
  const good = add("a1", "INBOX", 1);
  const gone = add("a1", "INBOX", 2);
  const broken = add("a1", "INBOX", 3);
  const good2 = add("a1", "INBOX", 4);
  mock.removeMessage(gone.num);
  mock.behaviour.fail = (op, id) => id === broken.num;
  const r = await call("mail_mark", { ids: [good.id, gone.id, broken.id, good2.id], read: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, [good.id, good2.id]);
  assert.deepEqual(r.content.failed, [
    { id: gone.id, code: "not_found" },
    { id: broken.id, code: "thunderbird_error" },
  ]);
  assert.equal(mock.store.get(good2.num).read, true);
});

test("a Thunderbird call that never answers fails that id with thunderbird_error", async () => {
  SEARCH.budgetMs = 60;
  const a = add("a1", "INBOX", 1);
  const b = add("a1", "INBOX", 2);
  const update = messenger.messages.update;
  let release;
  let pending;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.update = (id, props) => {

    if (id !== a.num) {
      return update(id, props);
    }

    pending = gate.then(() => update(id, props));

    return pending;
  };

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  try {

    const r = await call("mail_mark", {
      ids: [a.id, b.id],
      read: true
    });

    assert.equal(r.ok, true);
    assert.deepEqual(
      r.content.failed.map(f => f.code),
      ["thunderbird_error", "thunderbird_error"]
    );
    assert.deepEqual(r.content.done, []);

    assert.equal(nativeOrganisationPending(), 1);

  } finally {

    release();

    if (pending) {
      await pending;
    }

    messenger.messages.update = update;
  }

  // Wait for the outer tracking promise to settle.
  // Native completion and registry cleanup are
  // separate asynchronous steps.

  for (
    let i = 0;
    i < 100 && nativeOrganisationPending() !== 0;
    i++
  ) {
    await new Promise(resolve => setImmediate(resolve));
  }

  assert.equal(nativeOrganisationPending(), 0);
});

test("too many ids and duplicate ids", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_mark", { ids: [m.id, m.id], read: true });
  assert.deepEqual(r.content.done, [m.id]);
  assert.equal(mock.calls.update.length, 1);
  const many = Array.from({ length: 101 }, (_, i) => encodeId("a1", "INBOX", `x${i}@example.org`));
  const big = await call("mail_mark", { ids: many, read: true });
  assert.equal(big.error.code, "invalid_argument");
});

test("organise tools are off when the group is off", async () => {
  await save({ groups: { read: true, organise: false, compose: false, contacts: false } });
  const m = add("a1", "INBOX", 1);
  for (const tool of ["mail_mark", "mail_tag", "mail_move", "mail_archive", "mail_trash"]) {
    const r = await call(tool, { ids: [m.id], read: true, add: ["Important"], folder: "Work" });
    assert.equal(r.error.code, "not_enabled", tool);
  }
  noOrganiseCalls();
});

test("mail_archive is refused when an excluded folder lies under the archive folder", async () => {
  const m = add("a1", "INBOX", 1);
  for (const path of ["Archives/2026", "Archives/2026/10"]) {
    await save({ excludedFolders: [{ accountId: "a1", path }] });
    const r = await call("mail_archive", { ids: [m.id] });
    assert.equal(r.error.code, "excluded", path);
    assert.equal(r.error.message, "An excluded folder is inside this account's archive folder.");
  }
  // an excluded folder elsewhere, or a sibling with the same prefix, does not block it
  await save({ excludedFolders: [{ accountId: "a1", path: "ArchivesOld" }, { accountId: "a2", path: "Archives/2026" }] });
  const ok = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(ok.content.done, [m.id]);
});

test("a timed-out change reports mayHaveCompleted", async () => {
  SEARCH.budgetMs = 60;
  const a = add("a1", "INBOX", 1);
  const move = messenger.messages.move;

  let release;
  let pending;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.move = (...args) => {
    pending = gate.then(() => move(...args));
    return pending;
  };

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  try {

    const r = await call("mail_move", {
      ids: [a.id], folder: "Work"
    });

    assert.deepEqual(r.content.failed, [{
      id: a.id,
      code: "thunderbird_error",
      mayHaveCompleted: true
    }]);

    assert.equal(nativeOrganisationPending(), 1);

  } finally {

    release();

    if (pending) await pending;

    messenger.messages.move = move;

    for (
      let i = 0;
      i < 100 && nativeOrganisationPending() !== 0;
      i++
    ) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  assert.equal(nativeOrganisationPending(), 0);
  const b = add("a1", "INBOX", 2);
  mock.behaviour.fail = () => true;
  const r2 = await call("mail_mark", { ids: [b.id], read: true });
  assert.deepEqual(r2.content.failed, [{ id: b.id, code: "thunderbird_error" }]);
});

test("mail_tag matches keys case-insensitively", async () => {
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_tag", { ids: [m.id], add: ["$LABEL4"] });
  assert.deepEqual(r.content.done, [m.id]);
  assert.deepEqual(mock.store.get(m.num).tags, ["$label4"]);
});

test("mail_move refuses the Outbox and folders below it as a target", async () => {
  await save({ accounts: { a1: true, a2: true, a3: true, a4: true } });
  const m = add("a4", "Kept", 1);
  for (const folder of ["Unsent Messages", "Unsent Messages/Later"]) {
    for (const copy of [false, true]) {
      const r = await call("mail_move", { ids: [m.id], folder, copy });
      assert.equal(r.ok, false, folder);
      assert.equal(r.error.code, "refused", folder);
      assert.match(r.error.message, /Outbox/);
    }
  }
  noOrganiseCalls();
  const ok = await call("mail_move", { ids: [m.id], folder: "Inbox" });
  assert.deepEqual(ok.content.done, [m.id]);
});

test("mail_tag calls running together on one message keep both changes", async () => {
  const m = add("a1", "INBOX", 1);
  const update = globalThis.messenger.messages.update;
  let entered = false;
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  globalThis.messenger.messages.update = async (id, props) => {
    if (!entered) {
      entered = true;
      await gate;
    }
    return update(id, props);
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const first = call("mail_tag", { ids: [m.id], add: ["Important"] });
  for (let i = 0; i < 200 && !entered; i++) {
    await tick();
  }

  if (!entered) {

    release();

    const result = await first;

    assert.fail(
      "Native update was not entered: " +
      JSON.stringify(result)
    );
  }
  const second = call("mail_tag", { ids: [m.id], add: ["To Do"] });
  for (let i = 0; i < 5; i++) await tick();
  release();
  const [r1, r2] = await Promise.all([first, second]);
  assert.deepEqual(r1.content.done, [m.id]);
  assert.deepEqual(r2.content.done, [m.id]);
  assert.deepEqual([...mock.store.get(m.num).tags].sort(), ["$label1", "$label4"]);
});

test("mail_tag works from the tags the message has when it is written", async () => {
  const m = add("a1", "INBOX", 1);
  const get = globalThis.messenger.messages.get;
  // a tag added in Thunderbird after the id was resolved is kept
  globalThis.messenger.messages.get = async (id) => {
    mock.store.get(m.num).tags = ["$label4"];
    return get(id);
  };
  await call("mail_tag", { ids: [m.id], add: ["Important"] });
  assert.deepEqual([...mock.store.get(m.num).tags].sort(), ["$label1", "$label4"]);
});

test("mail_archive is refused when the account has no archive folder", async () => {
  const m = add("a3", "INBOX", 1);
  const r = await call("mail_archive", { ids: [m.id] });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "not_enabled");
  assert.match(r.error.message, /no archive folder/);
  noOrganiseCalls();
});

test("mail_archive is refused for an account without identities", async () => {
  await save({ accounts: { a1: true, a2: true, a3: true, a4: true } });
  const m = add("a4", "Kept", 1);
  const r = await call("mail_archive", { ids: [m.id] });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, "not_enabled");
  assert.match(r.error.message, /no identities/);
  noOrganiseCalls();
});

test("mail_archive is refused when an archive folder is in Local Folders", async () => {
  const local = { id: "a4", name: "Local Folders", type: "none", folders: ["Inbox", "Archives"], specialUse: { Inbox: ["inbox"], Archives: ["archives"] } };
  for (const ownArchive of [false, true]) {
    clearIdCache();
    const a1 = { ...ACCOUNTS[0], folders: ownArchive ? ACCOUNTS[0].folders : ["INBOX", "Trash"], specialUse: ownArchive ? ACCOUNTS[0].specialUse : { INBOX: ["inbox"] } };
    mock = install({ accounts: [a1, ACCOUNTS[1], local] });
    await save({ accounts: { a1: true, a2: true }, excludedFolders: [] });
    const m = add("a1", "INBOX", 1);
    const off = await call("mail_archive", { ids: [m.id] });
    assert.equal(off.error.code, "not_enabled", `own archive ${ownArchive}`);

    await save({ accounts: { a1: true, a2: true, a4: true }, excludedFolders: [{ accountId: "a4", path: "Archives" }] });
    const excluded = await call("mail_archive", { ids: [m.id] });
    assert.equal(excluded.error.code, ownArchive ? "excluded" : "not_enabled", `own archive ${ownArchive}`);

    await save({ excludedFolders: [] });
    const enabled = await call("mail_archive", { ids: [m.id] });
    assert.equal(enabled.error.code, ownArchive ? "refused" : "not_enabled", `own archive ${ownArchive}`);
    if (ownArchive) assert.match(enabled.error.message, /another account/);
    noOrganiseCalls();
    assert.equal(folderOf(m.num).path, "INBOX");
  }
});

test("another enabled account's own archive folder does not block archiving", async () => {
  const a2 = { ...ACCOUNTS[1], folders: [...ACCOUNTS[1].folders, "Archives"], specialUse: { ...ACCOUNTS[1].specialUse, Archives: ["archives"] } };
  mock = install({ accounts: [ACCOUNTS[0], a2, ACCOUNTS[2]] });
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [] });
  const m = add("a1", "INBOX", 1);
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content.done, [m.id]);
  assert.equal(folderOf(m.num).path, "Archives");
  assert.equal(folderOf(m.num).accountId, "a1");
});

test("an archive folder in an account that is not enabled, or excluded, blocks archiving", async () => {
  // An identity of a1 may archive into a2's folder: Thunderbird does not
  // say which folder each identity uses.
  const a2 = { ...ACCOUNTS[1], folders: [...ACCOUNTS[1].folders, "Archives", "Archives/2026"], specialUse: { ...ACCOUNTS[1].specialUse, Archives: ["archives"] } };
  const feeds = { id: "a5", name: "Feeds", type: "rss", folders: ["Archives"], specialUse: { Archives: ["archives"] } };
  mock = install({ accounts: [ACCOUNTS[0], a2, ACCOUNTS[2], feeds] });
  const m = add("a1", "INBOX", 1);
  const cases = [
    [{ accounts: { a1: true, a5: true }, excludedFolders: [] }, "not_enabled", /not enabled/],
    [{ accounts: { a1: true, a2: true, a5: true }, excludedFolders: [{ accountId: "a2", path: "Archives" }] }, "excluded", /excluded/],
    [{ accounts: { a1: true, a2: true, a5: true }, excludedFolders: [{ accountId: "a2", path: "Archives/2026" }] }, "excluded", /excluded/],
    // a feed account counts too
    [{ accounts: { a1: true, a2: true }, excludedFolders: [] }, "not_enabled", /not enabled/],
  ];
  for (const [settings, code, message] of cases) {
    await save(settings);
    const r = await call("mail_archive", { ids: [m.id] });
    assert.equal(r.ok, false, JSON.stringify(settings));
    assert.equal(r.error.code, code, JSON.stringify(settings));
    assert.match(r.error.message, message);
    assert.match(r.error.message, /another account/);
  }
  noOrganiseCalls();
  assert.equal(folderOf(m.num).path, "INBOX");
  await save({ accounts: { a1: true, a2: true, a5: true }, excludedFolders: [] });
  assert.deepEqual((await call("mail_archive", { ids: [m.id] })).content.done, [m.id]);
});

test("mail_archive reports a message Thunderbird did not archive as failed", async () => {
  const kept = add("a1", "INBOX", 1);
  const gone = add("a1", "INBOX", 2);
  // archiving turned off for the identity: Thunderbird skips the message
  mock.behaviour.archiveSkip = (id) => id === kept.num;
  const r = await call("mail_archive", { ids: [kept.id, gone.id] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.content, {
    done: [gone.id],
    failed: [{ id: kept.id, code: "not_enabled" }],
    moved: [{ from: gone.id, to: encodeId("a1", "Archives", "msg2@example.org") }],
  });
  assert.equal(folderOf(kept.num).path, "INBOX");
  assert.equal(mock.calls.archive.length, 2);
});

test("mail_archive gives the new id from Thunderbird's move event, also when it comes late", async () => {
  const yearly = { ...ACCOUNTS[0], folders: [...ACCOUNTS[0].folders, "Archives/2026"] };
  mock = install({ accounts: [yearly, ...ACCOUNTS.slice(1)] });
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [{ accountId: "a1", path: "Private" }] });
  const m = add("a1", "INBOX", 1);
  // Thunderbird files into a year subfolder; on IMAP the event comes once
  // the message is seen there
  mock.behaviour.archiveTo = () => ({ accountId: "a1", path: "Archives/2026" });
  mock.behaviour.movedDelay = 150;
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content, { done: [m.id], failed: [], moved: [{ from: m.id, to: encodeId("a1", "Archives/2026", "msg1@example.org") }] });
  assert.equal(globalThis.messenger.messages.onMoved.listeners.length, 0);
});

test("mail_archive without a move event still reports the message done, with no new id", async () => {
  SEARCH.budgetMs = 400;
  const m = add("a1", "INBOX", 1);
  mock.behaviour.movedDelay = null;
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content, { done: [m.id], failed: [], moved: [] });
  assert.equal(folderOf(m.num).path, "Archives");
});

test("mail_archive fails a message Thunderbird put in a folder the settings do not allow, with no new id", async () => {
  const m = add("a1", "INBOX", 1);
  const n = add("a1", "INBOX", 2);
  const ok = add("a1", "INBOX", 3);
  // Thunderbird filed them where the checks did not expect: an excluded
  // folder, and an account that is not enabled
  mock.behaviour.archiveTo = (h) =>
    h.headerMessageId === "msg1@example.org" ? { accountId: "a1", path: "Private" } : h.headerMessageId === "msg2@example.org" ? { accountId: "a4", path: "Kept" } : null;
  const r = await call("mail_archive", { ids: [m.id, n.id, ok.id] });
  assert.deepEqual(r.content, {
    done: [ok.id],
    failed: [
      { id: m.id, code: "refused", mayHaveCompleted: true },
      { id: n.id, code: "refused", mayHaveCompleted: true },
    ],
    moved: [{ from: ok.id, to: encodeId("a1", "Archives", "msg3@example.org") }],
  });
});

test("mail_archive into a year folder new in an account with exclusions fails with refused, with no new id", async () => {
  // Thunderbird makes Archives/2026 at the archive. In an account with
  // excluded folders it is hidden until the user checks the excluded
  // folders in the options (exclusions.js), so the message is reported as
  // archived where the settings do not allow, and its new id is not given.
  const yearly = { ...ACCOUNTS[0], folders: [...ACCOUNTS[0].folders, "Archives/2026"] };
  mock = install({ accounts: [yearly, ...ACCOUNTS.slice(1)] });
  const seen = Object.fromEntries(ACCOUNTS[0].folders.map((p) => [p, 0]));
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [{ accountId: "a1", path: "Private" }], knownFolders: { a1: seen } });
  const m = add("a1", "INBOX", 1);
  mock.behaviour.archiveTo = () => ({ accountId: "a1", path: "Archives/2026" });
  let r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content, { done: [], failed: [{ id: m.id, code: "refused", mayHaveCompleted: true }], moved: [] });
  assert.equal(folderOf(m.num).path, "Archives/2026");
  // once the user has seen the folder, the next archive there gives its id
  await save({ knownFolders: { a1: { ...seen, "Archives/2026": 0 } } });
  const n = add("a1", "INBOX", 2);
  r = await call("mail_archive", { ids: [n.id] });
  assert.deepEqual(r.content, { done: [n.id], failed: [], moved: [{ from: n.id, to: encodeId("a1", "Archives/2026", "msg2@example.org") }] });
});

test("mail_archive archives every message when Thunderbird sends no move event", async () => {
  // the waits for events are spent once for the call, not once per message
  const ms = Array.from({ length: 6 }, (_, i) => add("a1", "INBOX", i + 1));
  mock.behaviour.movedDelay = null;
  const started = Date.now();
  const r = await call("mail_archive", { ids: ms.map((m) => m.id) });
  assert.deepEqual(r.content, { done: ms.map((m) => m.id), failed: [], moved: [] });
  assert.equal(mock.calls.archive.length, 6);
  for (const m of ms) assert.equal(folderOf(m.num).path, "Archives");
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test("mail_archive waits once for late events and skipped messages, not once per message", async () => {
  const ms = Array.from({ length: 4 }, (_, i) => add("a1", "INBOX", i + 1));
  const kept = Array.from({ length: 4 }, (_, i) => add("a1", "INBOX", i + 11));
  const skip = new Set(kept.map((k) => k.num));
  mock.behaviour.archiveSkip = (id) => skip.has(id);
  mock.behaviour.movedDelay = 300;
  const started = Date.now();
  const r = await call("mail_archive", { ids: [...ms, ...kept].map((m) => m.id) });
  assert.deepEqual(r.content.done, ms.map((m) => m.id));
  assert.deepEqual(r.content.moved.length, 4);
  assert.deepEqual(
    r.content.failed,
    kept.map((k) => ({ id: k.id, code: "not_enabled" })),
  );
  // one recheck of 500 ms, not one per skipped message
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test("mail_archive reports a message already in its archive folder as done, its id unchanged", async () => {
  const yearly = { ...ACCOUNTS[0], folders: [...ACCOUNTS[0].folders, "Archives/2026"] };
  mock = install({ accounts: [yearly, ...ACCOUNTS.slice(1)] });
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [{ accountId: "a1", path: "Private" }] });
  // Thunderbird leaves a message where it is when that is where it would
  // archive it, with no event
  const flat = add("a1", "Archives", 1);
  const r = await call("mail_archive", { ids: [flat.id] });
  assert.deepEqual(r.content, { done: [flat.id], failed: [], moved: [{ from: flat.id, to: flat.id }] });
  mock.behaviour.archiveTo = () => ({ accountId: "a1", path: "Archives/2026" });
  const year = add("a1", "Archives/2026", 2);
  const r2 = await call("mail_archive", { ids: [year.id] });
  assert.deepEqual(r2.content, { done: [year.id], failed: [], moved: [{ from: year.id, to: year.id }] });
  assert.equal(mock.calls.archive.length, 2);
  // a skipped message outside the archive folders is still not archived
  mock.behaviour.archiveSkip = () => true;
  const work = add("a1", "Work", 3);
  assert.deepEqual((await call("mail_archive", { ids: [work.id] })).content.failed, [{ id: work.id, code: "not_enabled" }]);
});

test("mail_archive reports a message briefly out of sight after a re-archive as in place, its id unchanged", async () => {
  // On IMAP Thunderbird can renumber a message it left in its archive
  // folder, and for a moment it is found under neither number, longer
  // than the recheck: the handler looks once more after its event wait.
  const flat = add("a1", "Archives", 1);
  mock.behaviour.archiveHide = () => 800;
  const r = await call("mail_archive", { ids: [flat.id] });
  assert.deepEqual(r.content, { done: [flat.id], failed: [], moved: [{ from: flat.id, to: flat.id }] });
  assert.equal(mock.calls.archive.length, 1);
});

test("a message Thunderbird reports moved is read by its new id at once, before a search of its folder finds it", async () => {
  // On IMAP a search of the new folder (messages.query) can miss a moved
  // message until Thunderbird has synchronised the folder; the event's
  // header carries the numeric id, under which it is known at once, and
  // the background keeps the id cache abreast of these events.
  mock.messenger.messages.onMoved.addListener(primeFromEvent);
  mock.behaviour.queryBlind = (h) => h.folder.path === "Archives";
  const m = add("a1", "INBOX", 1, { subject: "Primed" });
  const r = await call("mail_archive", { ids: [m.id] });
  const to = r.content.moved[0].to;
  assert.equal(to, encodeId("a1", "Archives", "msg1@example.org"));
  const read = await call("mail_read", { id: to });
  assert.equal(read.error, undefined, JSON.stringify(read.error));
  assert.equal(read.content.headers.subject, "Primed");
  // without the event's word, the search of the folder is all there is
  clearIdCache();
  assert.equal((await call("mail_read", { id: to })).error.code, "not_found");
});

test("mail_archive reports a message Thunderbird archived as a copy under copied", async () => {
  const a1 = { ...ACCOUNTS[0], folders: [...ACCOUNTS[0].folders, "Shared"], noDelete: ["Shared"] };
  mock = install({ accounts: [a1, ...ACCOUNTS.slice(1)] });
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [{ accountId: "a1", path: "Private" }] });
  // a folder that cannot delete messages: Thunderbird copies into Archives
  // and leaves the original, and the event is onCopied
  const m = add("a1", "Shared", 1);
  const n = add("a1", "INBOX", 2);
  mock.behaviour.movedDelay = 150;
  const r = await call("mail_archive", { ids: [m.id, n.id] });
  assert.deepEqual(r.content, {
    done: [m.id, n.id],
    failed: [],
    moved: [{ from: n.id, to: encodeId("a1", "Archives", "msg2@example.org") }],
    copied: [{ from: m.id, to: encodeId("a1", "Archives", "msg1@example.org") }],
  });
  assert.equal(folderOf(m.num).path, "Shared");
  assert.equal(globalThis.messenger.messages.onCopied.listeners.length, 0);
  assert.equal(globalThis.messenger.messages.onMoved.listeners.length, 0);
});

test("mail_archive does not call a copy it did not see not_enabled", async () => {
  SEARCH.budgetMs = 1200;
  const news = { id: "n1", name: "News", type: "nntp", folders: ["comp.lang", "Archives"], specialUse: { Archives: ["archives"] }, identities: [{ id: "idn", accountId: "n1", email: "news@example.org" }] };
  const a1 = { ...ACCOUNTS[0], folders: [...ACCOUNTS[0].folders, "Shared"], noDelete: ["Shared"] };
  mock = install({ accounts: [a1, ...ACCOUNTS.slice(1), news] });
  await save({ accounts: { a1: true, a2: true, a3: true, n1: true }, excludedFolders: [] });
  const m = add("a1", "Shared", 1);
  const g = add("n1", "comp.lang", 2);
  mock.behaviour.movedDelay = null;
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content.failed, [{ id: m.id, code: "thunderbird_error", mayHaveCompleted: true }]);
  // a newsgroup is archived as a copy whatever Thunderbird says it allows
  delete globalThis.messenger.folders.getFolderCapabilities;
  const r2 = await call("mail_archive", { ids: [g.id] });
  assert.deepEqual(r2.content.failed, [{ id: g.id, code: "thunderbird_error", mayHaveCompleted: true }]);
});

test("mail_archive closes the message lists of every move event it hears", async () => {
  const m = add("a1", "INBOX", 1);
  const archive = globalThis.messenger.messages.archive;
  // a large move elsewhere while the call runs: both lists have more pages
  globalThis.messenger.messages.archive = async (ids) => {
    globalThis.messenger.messages.onMoved.fire({ id: "list-src", messages: [] }, { id: "list-dst", messages: [] });
    globalThis.messenger.messages.onCopied.fire({ id: "list-csrc", messages: [] }, { id: null, messages: [] });
    return archive(ids);
  };
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content.done, [m.id]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const id of ["list-src", "list-dst", "list-csrc"]) assert.ok(mock.calls.abortList.includes(id), id);
});

test("mail_archive reads the move event's lists to their end, so Thunderbird forgets them", async () => {
  // abortList alone leaves a list in Thunderbird's tracker until its last
  // page is read (endList, ids.js)
  for (let i = 10; i < 15; i++) add("a1", "Work", i);
  const m = add("a1", "INBOX", 1);
  const msgs = globalThis.messenger.messages;
  const archive = msgs.archive;
  msgs.archive = async (ids) => {
    const a = await msgs.query({ accountId: "a1", folderId: "a1:/Work", messagesPerPage: 2 });
    const b = await msgs.query({ accountId: "a1", folderId: "a1:/Work", messagesPerPage: 2 });
    msgs.onMoved.fire(a, b);
    return archive(ids);
  };
  const r = await call("mail_archive", { ids: [m.id] });
  assert.deepEqual(r.content.done, [m.id]);
  for (let i = 0; i < 20 && mock.openLists().length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(mock.openLists(), []);
});

test("mail_move copy into the message's own folder fails; a move there changes nothing", async () => {
  const m = add("a1", "Work", 1);
  const other = add("a1", "INBOX", 2);
  const c = await call("mail_move", { ids: [m.id, other.id], folder: "Work", copy: true });
  assert.deepEqual(c.content, {
    done: [other.id],
    failed: [{ id: m.id, code: "refused" }],
    copied: [{ from: other.id, to: encodeId("a1", "Work", "msg2@example.org") }],
  });
  assert.equal(mock.calls.copy.length, 1);
  assert.deepEqual(mock.calls.copy[0][0], [other.num]);
  const mv = await call("mail_move", { ids: [m.id], folder: "Work" });
  assert.deepEqual(mv.content, { done: [m.id], failed: [], moved: [{ from: m.id, to: m.id }] });
  assert.equal(mock.calls.move.length, 0);
});

test("mail_move refuses a folder that cannot hold messages", async () => {
  const a1 = { ...ACCOUNTS[0], folders: [...ACCOUNTS[0].folders, "Clients", "Clients/Acme"], noMessages: ["Clients"] };
  mock = install({ accounts: [a1, ...ACCOUNTS.slice(1)] });
  await save({ accounts: { a1: true, a2: true, a3: true }, excludedFolders: [{ accountId: "a1", path: "Private" }] });
  const m = add("a1", "INBOX", 1);
  for (const copy of [false, true]) {
    const r = await call("mail_move", { ids: [m.id], folder: "Clients", copy });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "invalid_argument");
    assert.equal(r.error.message, "This folder cannot hold messages.");
  }
  noOrganiseCalls();
  const ok = await call("mail_move", { ids: [m.id], folder: "Clients/Acme" });
  assert.deepEqual(ok.content.done, [m.id]);
});

test("mail_move goes ahead when Thunderbird cannot say what a folder allows", async () => {
  const m = add("a1", "INBOX", 1);
  globalThis.messenger.folders.getFolderCapabilities = async () => {
    throw new Error("no capabilities");
  };
  assert.deepEqual((await call("mail_move", { ids: [m.id], folder: "Work" })).content.done, [m.id]);
  delete globalThis.messenger.folders.getFolderCapabilities;
  const n = add("a1", "INBOX", 2);
  assert.deepEqual((await call("mail_move", { ids: [n.id], folder: "Work" })).content.done, [n.id]);
});

test("mail_tags lists keys, labels and colours, cleaned", async () => {
  const r = await call("mail_tags", {});
  assert.equal(r.ok, true);
  assert.deepEqual(r.content, {
    tags: [
      { key: "$label1", label: "Important", color: "#FF0000" },
      { key: "$label4", label: "To Do", color: "#3333FF" },
    ],
  });
  globalThis.messenger.messages.tags.list = async () => [
    { key: "invoices", tag: "Invo​ices", color: "red", ordinal: "" },
    { key: "", tag: "No key" },
    null,
  ];
  assert.deepEqual((await call("mail_tags", {})).content, { tags: [{ key: "invoices", label: "Invoices", color: null }] });
  assert.equal(mock.calls.update.length, 0);
});

test("mail_tags is refused while no account is enabled", async () => {
  await save({ accounts: {} });
  assert.equal((await call("mail_tags", {})).error.code, "not_enabled");
  await save({ accounts: { a2: true } });
  assert.equal((await call("mail_tags", {})).ok, true);
});

test("mail_tags is a read tool", async () => {
  await save({ groups: { read: false, organise: true, compose: false, contacts: false } });
  assert.equal((await call("mail_tags", {})).error.code, "not_enabled");
  await save({ groups: { read: true, organise: false, compose: false, contacts: false } });
  assert.equal((await call("mail_tags", {})).ok, true);
});

// ---- Cross-account message transfers ----

test("Copy messages from local folders to IMAP", async () => {

  await save({
    accounts: { a1: true, a2: true, a4: true }
  });

  const m = add("a4", "Kept", 101);

  const r = await call("mail_move", {
    account: "a4",
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.failed, []);
  assert.deepEqual(r.content.done, [m.id]);

  assert.deepEqual(r.content.copied, [{
    from: m.id,
    to: encodeId(
      "a2", "OnlyA2", "msg101@example.org"
    )
  }]);

  assert.equal(folderOf(m.num).accountId, "a4");
  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);

  assert.deepEqual(r.content.pending, []);
  assert.equal(r.content.transfers.length, 1);

  const transfer = r.content.transfers[0];

  assert.equal(transfer.from, m.id);
  assert.equal(transfer.status, "completed");
  assert.equal(transfer.journal_state, "completed");
  assert.equal(transfer.integrity_verified, true);

  assert.match(
    transfer.transfer_id,
    /^[0-9a-f-]{36}$/
  );
});

test("Unverified moves from IMAP to local folders are refused", async () => {

  await save({
    accounts: { a1: true, a2: true, a4: true }
  });

  const m = add("a2", "OnlyA2", 102);

  const r = await call("mail_move", {
    account: "a2",
    destination_account: "a4",
    ids: [m.id],
    folder: "Kept"
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");

  assert.equal(folderOf(m.num).accountId, "a2");

  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Cross-account copy refuses disabled destination", async () => {

  const m = add("a1", "INBOX", 103);

  const r = await call("mail_move", {
    account: "a1",
    destination_account: "a4",
    ids: [m.id],
    folder: "Kept",
    copy: true
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "not_enabled");

  noOrganiseCalls();
});

test("Cross-account copy refuses protected destination", async () => {

  await save({
    allowedFolderTrees: {
      a2: ["/Paulo-MCP-Test"]
    }
  });

  const m = add("a1", "INBOX", 104);

  const r = await call("mail_move", {
    account: "a1",
    destination_account: "a2",
    ids: [m.id],
    folder: "INBOX",
    copy: true
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "excluded");

  noOrganiseCalls();
});

test("Cross-account copy refuses protected source", async () => {

  await save({
    allowedFolderTrees: {
      a2: ["/Paulo-MCP-Test"]
    }
  });

  const m = add("a2", "INBOX", 105);

  const r = await call("mail_move", {
    account: "a2",
    destination_account: "a1",
    ids: [m.id],
    folder: "Work",
    copy: true
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "excluded");

  noOrganiseCalls();
});

test("Refuse ambiguous source Message-ID", async () => {

  const m = add("a1", "INBOX", 106);

  add("a1", "INBOX", 106, {
    subject: "Another message with the same ID"
  });

  const r = await call("mail_move", {
    ids: [m.id],
    folder: "Work"
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, [{
    id: m.id,
    code: "refused"
  }]);

  noOrganiseCalls();
});

test("Refuse Message-ID collision at destination", async () => {

  const m = add("a1", "INBOX", 107);

  add("a2", "OnlyA2", 107);

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, [{
    id: m.id,
    code: "refused"
  }]);

  noOrganiseCalls();
});

test("Cross-account copy hidden by IMAP is reported as pending", async () => {

  const m = add("a1", "INBOX", 201);

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(r.ok, true);

  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, []);
  assert.deepEqual(r.content.copied, []);

  assert.equal(r.content.pending.length, 1);
  assert.equal(r.content.transfers.length, 1);

  const pending = r.content.pending[0];
  const transfer = r.content.transfers[0];

  assert.equal(pending.id, m.id);
  assert.equal(pending.mayHaveCompleted, true);

  assert.equal(
    pending.transfer_id,
    transfer.transfer_id
  );

  assert.equal(transfer.status, "pending");
  assert.equal(transfer.integrity_verified, false);

  assert.equal(
    transfer.journal_state,
    "pending_verification"
  );

  assert.equal(folderOf(m.num).accountId, "a1");
  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Cross-account copy with lost confirmation is reported as pending", async () => {

  const m = add("a1", "INBOX", 202);

  const nativeCopy = messenger.messages.copy;

  messenger.messages.copy = async (...args) => {

    await nativeCopy(...args);

    throw new Error("Confirmation lost");
  };

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(r.ok, true);

  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, []);
  assert.deepEqual(r.content.copied, []);

  assert.equal(r.content.pending.length, 1);

  assert.equal(
    r.content.pending[0].mayHaveCompleted,
    true
  );

  assert.equal(
    r.content.transfers[0].integrity_verified,
    false
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Repeated MCP request cannot duplicate a pending copy", async () => {

  const m = add("a1", "INBOX", 203);

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  const first = await call("mail_move", args);

  assert.equal(first.ok, true);
  assert.equal(first.content.pending.length, 1);

  const second = await call("mail_move", args);

  assert.equal(second.ok, true);
  assert.deepEqual(second.content.done, []);
  assert.deepEqual(second.content.copied, []);
  assert.equal(second.content.failed.length, 1);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Cross-account batch is refused before any native operation", async () => {

  const first = add("a1", "INBOX", 204);
  const second = add("a1", "INBOX", 205);

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [first.id, second.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "invalid_argument");

  noOrganiseCalls();

  assert.equal(folderOf(first.num).accountId, "a1");
  assert.equal(folderOf(second.num).accountId, "a1");
});

test("Corrupted cross-account copy is never reported as successful", async () => {

  const raw = new TextEncoder().encode(
    "From: sender@example.org\r\n" +
    "To: recipient@example.org\r\n" +
    "Subject: Integrity test\r\n" +
    "Message-ID: <msg206@example.org>\r\n" +
    "MIME-Version: 1.0\r\n" +
    "Content-Type: text/plain; charset=UTF-8\r\n" +
    "\r\n" +
    "Original message body."
  );

  const m = add("a1", "INBOX", 206, {
    rawSource: raw
  });

  const getRaw = messenger.messages.getRaw;

  messenger.messages.getRaw =
    async (id, options) => {

      const file = await getRaw(id, options);

      const h = await messenger.messages.get(id);

      if (h.folder.accountId !== "a2") {
        return file;
      }

      const bytes = new Uint8Array(
        await file.arrayBuffer()
      );

      // Corrupt the body, not the header separator.

      bytes[bytes.length - 1] ^= 1;

      return new Blob([bytes]);
    };

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(r.ok, true);

  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, []);
  assert.deepEqual(r.content.copied, []);

  assert.equal(r.content.pending.length, 1);

  assert.equal(
    r.content.pending[0].reason,
    "content_mismatch"
  );

  assert.equal(
    r.content.transfers[0].journal_state,
    "needs_review"
  );

  assert.equal(
    r.content.transfers[0].integrity_verified,
    false
  );

  assert.equal(folderOf(m.num).accountId, "a1");

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});


test("Cross-account move with explicit copy false is refused", async () => {

  const m = add("a1", "INBOX", 207);

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: false
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "refused");

  assert.equal(folderOf(m.num).accountId, "a1");

  noOrganiseCalls();
});

test("MCP reports proven non-invocation as a safe failure", async () => {

  const m = add("a1", "INBOX", 208);

  const { listTransfers } = await import(
    "../src/transfer-journal.js"
  );

  const capabilities =
    messenger.folders.getFolderCapabilities;

  try {

    messenger.folders.getFolderCapabilities =
      async (...args) => {

        const caps = await capabilities(...args);

        const records = await listTransfers();

        if (records.some(
          r => r.state === "copy_started"
        )) {

          return {
            ...caps,
            canAddMessages: false
          };
        }

        return caps;
      };

    const r = await call("mail_move", {
      destination_account: "a2",
      ids: [m.id],
      folder: "OnlyA2",
      copy: true
    });

    assert.equal(r.ok, true);

    assert.deepEqual(r.content.done, []);
    assert.deepEqual(r.content.copied, []);
    assert.deepEqual(r.content.pending, []);

    assert.equal(r.content.failed.length, 1);
    assert.equal(r.content.transfers.length, 1);

    const failure = r.content.failed[0];
    const transfer = r.content.transfers[0];

    assert.equal(failure.id, m.id);
    assert.equal(failure.code, "refused");
    assert.equal(failure.native_invoked, false);
    assert.equal(failure.mayHaveCompleted, false);

    assert.equal(
      failure.journal_state,
      "copy_not_invoked"
    );

    assert.equal(
      failure.reason,
      "native_copy_not_invoked"
    );

    assert.equal(
      failure.transfer_id,
      transfer.transfer_id
    );

    assert.equal(transfer.status, "failed");
    assert.equal(transfer.native_invoked, false);
    assert.equal(transfer.mayHaveCompleted, false);
    assert.equal(transfer.integrity_verified, false);

    assert.deepEqual(
      await listTransfers({
        unresolvedOnly: true
      }),
      []
    );

    assert.equal(folderOf(m.num).accountId, "a1");

    assert.equal(mock.calls.copy.length, 0);
    assert.equal(mock.calls.move.length, 0);
    assert.equal(mock.calls.delete.length, 0);

  } finally {

    messenger.folders.getFolderCapabilities =
      capabilities;
  }
});

test("MCP permits a newly validated copy after proven non-invocation", async () => {

  const m = add("a1", "INBOX", 209);

  const { listTransfers } = await import(
    "../src/transfer-journal.js"
  );

  const capabilities =
    messenger.folders.getFolderCapabilities;

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  let first;

  try {

    messenger.folders.getFolderCapabilities =
      async (...args) => {

        const caps = await capabilities(...args);

        const records = await listTransfers();

        if (records.some(
          r => r.state === "copy_started"
        )) {

          return {
            ...caps,
            canAddMessages: false
          };
        }

        return caps;
      };

    first = await call("mail_move", args);

    assert.equal(first.ok, true);
    assert.equal(first.content.failed.length, 1);

    assert.equal(
      first.content.failed[0].mayHaveCompleted,
      false
    );

    assert.equal(mock.calls.copy.length, 0);

  } finally {

    messenger.folders.getFolderCapabilities =
      capabilities;
  }

  const second = await call("mail_move", args);

  assert.equal(second.ok, true);

  assert.deepEqual(second.content.failed, []);
  assert.deepEqual(second.content.pending, []);
  assert.deepEqual(second.content.done, [m.id]);

  assert.equal(
    second.content.transfers[0].status,
    "completed"
  );

  assert.equal(
    second.content.transfers[0].integrity_verified,
    true
  );

  assert.notEqual(
    first.content.failed[0].transfer_id,
    second.content.transfers[0].transfer_id
  );

  const records = await listTransfers();

  assert.deepEqual(
    records.map(r => r.state),
    ["copy_not_invoked", "completed"]
  );

  assert.equal(folderOf(m.num).accountId, "a1");

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP preserves uncertainty when non-invocation cannot be persisted", async () => {

  const m = add("a1", "INBOX", 210);

  const {
    JOURNAL_KEY,
    listTransfers
  } = await import("../src/transfer-journal.js");

  const capabilities =
    messenger.folders.getFolderCapabilities;

  const set = messenger.storage.local.set;

  try {

    messenger.folders.getFolderCapabilities =
      async (...args) => {

        const caps = await capabilities(...args);

        const records = await listTransfers();

        if (records.some(
          r => r.state === "copy_started"
        )) {

          return {
            ...caps,
            canAddMessages: false
          };
        }

        return caps;
      };

    messenger.storage.local.set =
      async patch => {

        if (
          patch[JOURNAL_KEY]?.records.some(
            r => r.state === "copy_not_invoked"
          )
        ) {

          throw new Error(
            "Simulated journal persistence failure"
          );
        }

        return set(patch);
      };

    const r = await call("mail_move", {
      destination_account: "a2",
      ids: [m.id],
      folder: "OnlyA2",
      copy: true
    });

    assert.equal(r.ok, true);

    assert.deepEqual(r.content.done, []);
    assert.deepEqual(r.content.failed, []);
    assert.deepEqual(r.content.copied, []);

    assert.equal(r.content.pending.length, 1);

    assert.equal(
      r.content.pending[0].reason,
      "non_invocation_journal_uncertain"
    );

    assert.equal(
      r.content.pending[0].mayHaveCompleted,
      true
    );

    assert.equal(
      r.content.transfers[0].integrity_verified,
      false
    );

    const records = await listTransfers({
      unresolvedOnly: true
    });

    assert.equal(records.length, 1);
    assert.equal(records[0].state, "copy_started");

    assert.equal(mock.calls.copy.length, 0);
    assert.equal(mock.calls.move.length, 0);
    assert.equal(mock.calls.delete.length, 0);

  } finally {

    messenger.storage.local.set = set;

    messenger.folders.getFolderCapabilities =
      capabilities;
  }
});

test("MCP returns authorised pending transfer UUID on retry", async () => {

  const m = add("a1", "INBOX", 211);

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const first = await call("mail_move", args);

  assert.equal(first.ok, true);
  assert.equal(first.content.pending.length, 1);

  const uuid =
    first.content.pending[0].transfer_id;

  assert.ok(uuid);

  const second = await call("mail_move", args);

  assert.equal(second.ok, true);
  assert.deepEqual(second.content.done, []);
  assert.deepEqual(second.content.copied, []);
  assert.equal(second.content.failed.length, 1);

  const failure = second.content.failed[0];

  assert.equal(failure.code, "refused");
  assert.equal(failure.reason, "transfer_conflict");

  assert.deepEqual(
    failure.conflicting_transfer_ids,
    [uuid]
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP returns authorised historical transfer UUID on retry", async () => {

  const m = add("a1", "INBOX", 212);

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  const first = await call("mail_move", args);

  assert.equal(first.ok, true);
  assert.equal(first.content.transfers[0].status, "completed");

  const uuid =
    first.content.transfers[0].transfer_id;

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const second = await call("mail_move", args);

  assert.equal(second.ok, true);
  assert.deepEqual(second.content.done, []);
  assert.equal(second.content.failed.length, 1);

  assert.deepEqual(
    second.content.failed[0].conflicting_transfer_ids,
    [uuid]
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP refuses protected transfer conflict without disclosing UUID", async () => {

  const accounts = structuredClone(ACCOUNTS);

  accounts.find(a => a.id === "a2")
    .folders.push("/OnlyA2");

  clearIdCache();

  mock = install({ accounts });

  globalThis.fetch = fetchFrom({});

  await save({
    accounts: {
      a1: true,
      a2: true,
      a3: true
    },
    excludedFolders: [{
      accountId: "a1",
      path: "Private"
    }]
  });

  const m = add("a1", "INBOX", 213);

  const { decodeId } = await import(
    "../src/ids.js"
  );

  const { prepareTransfer } = await import(
    "../src/transfer-journal.js"
  );

  const { fingerprintMessage } = await import(
    "../src/transfer-integrity.js"
  );

  const decoded = decodeId(m.id);

  const protectedRecord = await prepareTransfer({
    operation: "copy",
    message_id: decoded.headerMessageId,
    source: {
      account: "a1",
      folder: decoded.folderPath
    },
    destination: {
      account: "a2",
      folder: "/ProtectedArchive"
    },
    fingerprint: await fingerprintMessage(m.num)
  });

  await save({
    allowedFolderTrees: {
      a2: ["/OnlyA2"]
    }
  });

  const r = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "/OnlyA2",
    copy: true
  });

  assert.equal(r.ok, true);

  assert.deepEqual(r.content.failed, [{
    id: m.id,
    code: "refused"
  }]);

  const response = JSON.stringify(r);

  assert.ok(!response.includes(protectedRecord.id));
  assert.ok(!response.includes("/ProtectedArchive"));

  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP conflict disclosure fails closed when journal lookup fails", async () => {

  const m = add("a1", "INBOX", 214);

  const { JOURNAL_KEY } = await import(
    "../src/transfer-journal.js"
  );

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const first = await call("mail_move", args);

  assert.equal(first.ok, true);
  assert.equal(first.content.pending.length, 1);

  const uuid =
    first.content.pending[0].transfer_id;

  const get = messenger.storage.local.get;

  let reads = 0;
  let injected = false;

  try {

    messenger.storage.local.get =
      async (...args) => {

        if (args[0] === JOURNAL_KEY) {

          reads++;

          if (reads === 2) {

            injected = true;

            throw new Error(
              "Simulated conflict disclosure failure"
            );
          }
        }

        return get(...args);
      };

    const second = await call("mail_move", args);

    assert.equal(injected, true);
    assert.equal(second.ok, true);

    assert.deepEqual(second.content.failed, [{
      id: m.id,
      code: "refused"
    }]);

    assert.ok(
      !JSON.stringify(second).includes(uuid)
    );

    assert.equal(mock.calls.copy.length, 1);
    assert.equal(mock.calls.move.length, 0);
    assert.equal(mock.calls.delete.length, 0);

  } finally {

    messenger.storage.local.get = get;
  }
});

test("MCP returns historical UUID when destination message is visible", async () => {

  const m = add("a1", "INBOX", 215);

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  const first = await call("mail_move", args);

  assert.equal(first.ok, true);
  assert.equal(first.content.transfers[0].status, "completed");

  const uuid = first.content.transfers[0].transfer_id;

  // Destination remains visible.

  const second = await call("mail_move", args);

  assert.equal(second.ok, true);
  assert.deepEqual(second.content.done, []);
  assert.deepEqual(second.content.copied, []);
  assert.equal(second.content.failed.length, 1);

  assert.equal(
    second.content.failed[0].reason,
    "transfer_conflict"
  );

  assert.deepEqual(
    second.content.failed[0].conflicting_transfer_ids,
    [uuid]
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP returns pending UUID when destination becomes visible", async () => {

  const m = add("a1", "INBOX", 216);

  const args = {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  };

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const first = await call("mail_move", args);

  assert.equal(first.ok, true);
  assert.equal(first.content.pending.length, 1);

  const uuid = first.content.pending[0].transfer_id;

  // Restore normal destination visibility.

  mock.behaviour.queryBlind = null;

  const second = await call("mail_move", args);

  assert.equal(second.ok, true);
  assert.deepEqual(second.content.done, []);
  assert.deepEqual(second.content.copied, []);
  assert.equal(second.content.failed.length, 1);

  assert.equal(
    second.content.failed[0].reason,
    "transfer_conflict"
  );

  assert.deepEqual(
    second.content.failed[0].conflicting_transfer_ids,
    [uuid]
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer list returns an empty journal", async () => {

  const r = await call("mail_transfer_list", {});

  assert.equal(r.ok, true);

  assert.deepEqual(r.content, {
    transfers: [],
    unresolved_only: true,
    total: 0,
    offset: 0,
    limit: 50,
    has_more: false,
    next_offset: null
  });

  noOrganiseCalls();
});

test("MCP transfer list defaults to unresolved records", async () => {

  const m = add("a1", "INBOX", 301);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const pending = await call("mail_transfer_list", {});

  assert.equal(pending.ok, true);
  assert.equal(pending.content.total, 0);

  const history = await call("mail_transfer_list", {
    unresolved_only: false
  });

  assert.equal(history.ok, true);
  assert.equal(history.content.total, 1);

  const record = history.content.transfers[0];

  assert.equal(record.transfer_id, uuid);
  assert.equal(record.operation, "copy");
  assert.equal(record.journal_state, "completed");
  assert.equal(record.native_outcome, "acknowledged");

  assert.equal("fingerprint" in record, false);
  assert.equal("history" in record, false);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer list paginates authorised records", async () => {

  const uuids = [];

  for (const n of [302, 303, 304]) {

    const m = add("a1", "INBOX", n);

    const r = await call("mail_move", {
      destination_account: "a2",
      ids: [m.id],
      folder: "OnlyA2",
      copy: true
    });

    assert.equal(r.ok, true);
    assert.equal(r.content.transfers[0].status, "completed");

    uuids.push(r.content.transfers[0].transfer_id);
  }

  const first = await call("mail_transfer_list", {
    unresolved_only: false,
    limit: 2
  });

  assert.equal(first.ok, true);
  assert.equal(first.content.total, 3);
  assert.equal(first.content.transfers.length, 2);
  assert.equal(first.content.has_more, true);
  assert.equal(first.content.next_offset, 2);

  const second = await call("mail_transfer_list", {
    unresolved_only: false,
    limit: 2,
    offset: first.content.next_offset
  });

  assert.equal(second.ok, true);
  assert.equal(second.content.total, 3);
  assert.equal(second.content.transfers.length, 1);
  assert.equal(second.content.has_more, false);
  assert.equal(second.content.next_offset, null);

  assert.deepEqual(
    [
      ...first.content.transfers,
      ...second.content.transfers
    ].map(r => r.transfer_id),
    uuids
  );

  const beyond = await call("mail_transfer_list", {
    unresolved_only: false,
    offset: 100
  });

  assert.equal(beyond.ok, true);
  assert.equal(beyond.content.total, 3);
  assert.deepEqual(beyond.content.transfers, []);
  assert.equal(beyond.content.has_more, false);
  assert.equal(beyond.content.next_offset, null);

  assert.equal(mock.calls.copy.length, 3);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer list hides protected records and counts", async () => {

  const uuids = [];

  for (const [n, destination] of [
    [305, "a2"],
    [306, "a3"]
  ]) {

    const m = add("a1", "INBOX", n);

    const r = await call("mail_move", {
      destination_account: destination,
      ids: [m.id],
      folder: destination === "a2" ? "OnlyA2" : "INBOX",
      copy: true
    });

    assert.equal(r.ok, true);
    assert.equal(r.content.transfers[0].status, "completed");

    uuids.push(r.content.transfers[0].transfer_id);
  }

  await save({
    accounts: {
      a1: true,
      a2: false,
      a3: true
    }
  });

  const r = await call("mail_transfer_list", {
    unresolved_only: false,
    limit: 1
  });

  assert.equal(r.ok, true);
  assert.equal(r.content.total, 1);
  assert.equal(r.content.has_more, false);
  assert.equal(r.content.next_offset, null);

  assert.deepEqual(
    r.content.transfers.map(x => x.transfer_id),
    [uuids[1]]
  );

  assert.equal(
    JSON.stringify(r).includes(uuids[0]),
    false
  );

  assert.equal(mock.calls.copy.length, 2);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer list rejects invalid pagination arguments", async () => {

  for (const args of [
    { limit: 0 },
    { limit: -1 },
    { limit: 101 },
    { limit: 1.5 },
    { limit: "50" },
    { offset: -1 },
    { offset: 1.5 },
    { offset: "0" },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { unresolved_only: "true" },
    { unexpected: true }
  ]) {

    const r = await call("mail_transfer_list", args);

    assert.equal(
      r.ok,
      false,
      JSON.stringify(args)
    );
  }

  noOrganiseCalls();
});

test("MCP transfer list is unavailable without organise permission", async () => {

  await save({
    groups: {
      organise: false
    }
  });

  const r = await call("mail_transfer_list", {});

  assert.equal(r.ok, false);

  noOrganiseCalls();
});

test("MCP transfer list is unavailable while paused", async () => {

  await save({
    paused: true
  });

  const r = await call("mail_transfer_list", {});

  assert.equal(r.ok, false);

  noOrganiseCalls();
});

test("MCP transfer list never writes to the transfer journal", async () => {

  const { JOURNAL_KEY, listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 307);

  const copied = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copied.ok, true);
  assert.equal(copied.content.transfers[0].status, "completed");

  const before = await listTransfers();

  const set = messenger.storage.local.set;

  let writes = 0;

  try {

    messenger.storage.local.set = async patch => {

      if (Object.hasOwn(patch, JOURNAL_KEY)) {
        writes++;
      }

      return set(patch);
    };

    for (const unresolved_only of [true, false]) {

      const r = await call("mail_transfer_list", {
        unresolved_only
      });

      assert.equal(r.ok, true);
    }

  } finally {

    messenger.storage.local.set = set;
  }

  assert.equal(writes, 0);
  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer list treats null optional arguments as absent", async () => {

  const defaults = await call("mail_transfer_list", {});

  const explicitNulls = await call("mail_transfer_list", {
    unresolved_only: null,
    limit: null,
    offset: null
  });

  assert.equal(defaults.ok, true);
  assert.equal(explicitNulls.ok, true);

  assert.deepEqual(
    explicitNulls.content,
    defaults.content
  );

  assert.equal(explicitNulls.content.limit, 50);
  assert.equal(explicitNulls.content.offset, 0);
  assert.equal(explicitNulls.content.unresolved_only, true);

  noOrganiseCalls();
});

test("MCP transfer tools refuse null required identifiers", async () => {

  for (const tool of [
    "mail_transfer_inspect",
    "mail_transfer_reconcile"
  ]) {

    const r = await call(tool, {
      transfer_id: null
    });

    assert.equal(r.ok, false);
    assert.equal(r.error.code, "invalid_argument");
  }

  noOrganiseCalls();
});

test("MCP transfer inspection verifies both copies without modifying the journal", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 311);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const before = await listTransfers();

  const r = await call("mail_transfer_inspect", {
    transfer_id: uuid
  });

  assert.equal(r.ok, true);
  assert.equal(r.content.transfer_id, uuid);
  assert.equal(r.content.journal_state, "completed");
  assert.equal(r.content.assessment, "both_verified");

  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer inspection hides protected and nonexistent records identically", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 312);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const before = await listTransfers();

  await save({
    accounts: {
      a1: true,
      a2: false,
      a3: true
    }
  });

  const protectedResult = await call(
    "mail_transfer_inspect",
    { transfer_id: uuid }
  );

  const missingResult = await call(
    "mail_transfer_inspect",
    { transfer_id: crypto.randomUUID() }
  );

  assert.equal(protectedResult.ok, false);
  assert.equal(missingResult.ok, false);

  assert.deepEqual(
    protectedResult.error,
    missingResult.error
  );

  assert.equal(protectedResult.error.code, "refused");

  assert.equal(
    JSON.stringify(protectedResult).includes(uuid),
    false
  );

  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer inspection refuses malformed identifiers and extra arguments", async () => {

  for (const args of [
    {},
    { transfer_id: "" },
    { transfer_id: "not-a-uuid" },
    { transfer_id: 123 },
    { transfer_id: [] },
    { transfer_id: {} },
    {
      transfer_id: crypto.randomUUID(),
      unexpected: true
    }
  ]) {

    const r = await call(
      "mail_transfer_inspect",
      args
    );

    assert.equal(r.ok, false);
    assert.equal(
      r.error.code,
      "invalid_argument",
      JSON.stringify(args)
    );
  }

  noOrganiseCalls();
});

test("MCP transfer inspection is refused without organise permission", async () => {

  await save({
    groups: {
      organise: false
    }
  });

  const r = await call("mail_transfer_inspect", {
    transfer_id: crypto.randomUUID()
  });

  assert.equal(r.ok, false);

  noOrganiseCalls();
});

test("MCP transfer inspection is refused while paused", async () => {

  await save({
    paused: true
  });

  const r = await call("mail_transfer_inspect", {
    transfer_id: crypto.randomUUID()
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "paused");

  noOrganiseCalls();
});

test("MCP transfer inspection detects a missing destination without copying again", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const { findUniqueMessage } =
    await import("../src/ids.js");

  const m = add("a1", "INBOX", 313);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const destination = await findUniqueMessage(
    "a2",
    "OnlyA2",
    "msg313@example.org"
  );

  assert.ok(destination);

  // Simulate an external change in the mock mailbox.
  mock.removeMessage(destination.id);

  const before = await listTransfers();

  const r = await call("mail_transfer_inspect", {
    transfer_id: uuid
  });

  assert.equal(r.ok, true);
  assert.equal(r.content.assessment, "destination_not_found");
  assert.equal(r.content.journal_state, "completed");

  assert.deepEqual(await listTransfers(), before);

  assert.ok(mock.store.has(m.num));
  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer inspection never writes to the journal", async () => {

  const { JOURNAL_KEY, listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 314);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const before = await listTransfers();

  const set = messenger.storage.local.set;

  let writes = 0;

  try {

    messenger.storage.local.set = async patch => {

      if (Object.hasOwn(patch, JOURNAL_KEY)) {
        writes++;
      }

      return set(patch);
    };

    for (let i = 0; i < 2; i++) {

      const r = await call("mail_transfer_inspect", {
        transfer_id: uuid
      });

      assert.equal(r.ok, true);
      assert.equal(r.content.assessment, "both_verified");
    }

  } finally {

    messenger.storage.local.set = set;
  }

  assert.equal(writes, 0);
  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer reconciliation recovers an uncertain copy without repeating it", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 321);

  const nativeCopy = messenger.messages.copy;

  let initial;

  try {

    messenger.messages.copy = async (...args) => {

      await nativeCopy(...args);

      throw new Error("Simulated lost native confirmation");
    };

    initial = await call("mail_move", {
      destination_account: "a2",
      ids: [m.id],
      folder: "OnlyA2",
      copy: true
    });

  } finally {

    messenger.messages.copy = nativeCopy;
  }

  assert.equal(initial.ok, true);
  assert.equal(initial.content.transfers[0].status, "pending");

  const uuid = initial.content.transfers[0].transfer_id;

  assert.equal(mock.calls.copy.length, 1);

  const pending = await call("mail_transfer_list", {});

  assert.equal(pending.ok, true);
  assert.equal(pending.content.total, 1);
  assert.equal(pending.content.transfers[0].transfer_id, uuid);

  const r = await call("mail_transfer_reconcile", {
    transfer_id: uuid
  });

  assert.equal(r.ok, true);
  assert.equal(r.content.transfer_id, uuid);
  assert.equal(r.content.status, "completed");
  assert.equal(r.content.journal_state, "completed");
  assert.equal(r.content.integrity_verified, true);
  assert.equal(r.content.native_outcome, "unknown");
  assert.equal(r.content.source_preserved_at_inspection, true);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed");
  assert.equal(records[0].native_outcome, "unknown");

  const unresolved = await call("mail_transfer_list", {});

  assert.equal(unresolved.ok, true);
  assert.equal(unresolved.content.total, 0);

  assert.ok(mock.store.has(m.num));

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer reconciliation never reopens a completed record", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 322);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const before = await listTransfers();

  for (let i = 0; i < 2; i++) {

    const r = await call("mail_transfer_reconcile", {
      transfer_id: uuid
    });

    assert.equal(r.ok, true);
    assert.equal(r.content.status, "already_terminal");
    assert.equal(r.content.journal_state, "completed");
    assert.equal(r.content.inspection_performed, false);
  }

  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer reconciliation hides protected and nonexistent records identically", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 323);

  const copy = await call("mail_move", {
    destination_account: "a2",
    ids: [m.id],
    folder: "OnlyA2",
    copy: true
  });

  assert.equal(copy.ok, true);
  assert.equal(copy.content.transfers[0].status, "completed");

  const uuid = copy.content.transfers[0].transfer_id;

  const before = await listTransfers();

  await save({
    accounts: {
      a1: true,
      a2: false,
      a3: true
    }
  });

  const hidden = await call("mail_transfer_reconcile", {
    transfer_id: uuid
  });

  const missing = await call("mail_transfer_reconcile", {
    transfer_id: crypto.randomUUID()
  });

  assert.equal(hidden.ok, false);
  assert.equal(missing.ok, false);
  assert.deepEqual(hidden.error, missing.error);
  assert.equal(hidden.error.code, "refused");

  assert.equal(JSON.stringify(hidden).includes(uuid), false);

  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("MCP transfer reconciliation refuses malformed identifiers and extra arguments", async () => {

  for (const args of [
    {},
    { transfer_id: "" },
    { transfer_id: "not-a-uuid" },
    { transfer_id: 123 },
    { transfer_id: [] },
    { transfer_id: {} },
    {
      transfer_id: crypto.randomUUID(),
      unexpected: true
    }
  ]) {

    const r = await call(
      "mail_transfer_reconcile",
      args
    );

    assert.equal(r.ok, false);
    assert.equal(
      r.error.code,
      "invalid_argument",
      JSON.stringify(args)
    );
  }

  noOrganiseCalls();
});

test("MCP transfer reconciliation is refused without organise permission", async () => {

  await save({
    groups: {
      organise: false
    }
  });

  const r = await call("mail_transfer_reconcile", {
    transfer_id: crypto.randomUUID()
  });

  assert.equal(r.ok, false);

  noOrganiseCalls();
});

test("MCP transfer reconciliation is refused while paused", async () => {

  await save({
    paused: true
  });

  const r = await call("mail_transfer_reconcile", {
    transfer_id: crypto.randomUUID()
  });

  assert.equal(r.ok, false);
  assert.equal(r.error.code, "paused");

  noOrganiseCalls();
});

test("MCP transfer reconciliation does not repeat a copy when the destination is missing", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 324);

  const nativeCopy = messenger.messages.copy;

  let initial;

  try {

    messenger.messages.copy = async () => {

      throw new Error("Simulated uncertain native failure");
    };

    initial = await call("mail_move", {
      destination_account: "a2",
      ids: [m.id],
      folder: "OnlyA2",
      copy: true
    });

  } finally {

    messenger.messages.copy = nativeCopy;
  }

  assert.equal(initial.ok, true);
  assert.equal(initial.content.transfers[0].status, "pending");

  const uuid = initial.content.transfers[0].transfer_id;

  const before = await listTransfers();

  const r = await call("mail_transfer_reconcile", {
    transfer_id: uuid
  });

  assert.equal(r.ok, true);
  assert.equal(r.content.status, "pending");
  assert.equal(r.content.integrity_verified, false);
  assert.equal(
    r.content.inspection.assessment,
    "destination_not_found"
  );

  assert.deepEqual(await listTransfers(), before);

  const pending = await call("mail_transfer_list", {});

  assert.equal(pending.ok, true);
  assert.equal(pending.content.total, 1);

  assert.ok(mock.store.has(m.num));

  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

async function reserveMetadataMessage(m) {

  const { prepareTransfer } =
    await import("../src/transfer-journal.js");

  const { fingerprintMessage } =
    await import("../src/transfer-integrity.js");

  const h = mock.store.get(m.num);

  return prepareTransfer({
    operation: "copy",
    message_id: h.headerMessageId,
    source: {
      account: "a1",
      folder: "INBOX"
    },
    destination: {
      account: "a2",
      folder: "OnlyA2"
    },
    fingerprint: await fingerprintMessage(m.num)
  });
}

test("mail_mark refuses a reserved message", async () => {

  const m = add("a1", "INBOX", 401);

  await reserveMetadataMessage(m);

  const r = await call("mail_mark", {
    ids: [m.id],
    read: true
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, [
    { id: m.id, code: "refused" }
  ]);

  noOrganiseCalls();
});

test("mail_tag refuses a reserved message", async () => {

  const m = add("a1", "INBOX", 402);

  await reserveMetadataMessage(m);

  const r = await call("mail_tag", {
    ids: [m.id],
    add: ["Important"]
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, [
    { id: m.id, code: "refused" }
  ]);

  noOrganiseCalls();
});

test("Reserved messages do not prevent marking unrelated messages", async () => {

  const reserved = add("a1", "INBOX", 403);
  const free = add("a1", "INBOX", 404);

  await reserveMetadataMessage(reserved);

  const r = await call("mail_mark", {
    ids: [reserved.id, free.id],
    read: true
  });

  assert.equal(r.ok, true);

  assert.deepEqual(r.content.done, [free.id]);

  assert.deepEqual(r.content.failed, [
    { id: reserved.id, code: "refused" }
  ]);

  assert.equal(mock.calls.update.length, 1);
  assert.equal(mock.store.get(free.num).read, true);
});

test("Hidden transfer reservations still prevent metadata changes", async () => {

  const { listTransfers } =
    await import("../src/transfer-journal.js");

  const m = add("a1", "INBOX", 405);

  const record = await reserveMetadataMessage(m);

  const before = await listTransfers();

  await save({
    accounts: {
      a1: true,
      a2: false,
      a3: true
    }
  });

  for (const [tool, args] of [
    ["mail_mark", { read: true }],
    ["mail_tag", { add: ["Important"] }]
  ]) {

    const r = await call(tool, {
      ids: [m.id],
      ...args
    });

    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.deepEqual(r.content.failed, [
      { id: m.id, code: "refused" }
    ]);

    assert.equal(
      JSON.stringify(r).includes(record.id),
      false
    );
  }

  assert.deepEqual(await listTransfers(), before);

  noOrganiseCalls();
});

test("Active transfer prevents mark and tag operations", async () => {

  const { withTransferLock } =
    await import("../src/transfer-lock.js");

  const m = add("a1", "INBOX", 406);

  await withTransferLock(async () => {

    const mark = await call("mail_mark", {
      ids: [m.id],
      read: true
    });

    assert.equal(mark.ok, false);
    assert.equal(mark.error.code, "refused");

    const tag = await call("mail_tag", {
      ids: [m.id],
      add: ["Important"]
    });

    assert.equal(tag.ok, true);
    assert.deepEqual(tag.content.done, []);
    assert.deepEqual(tag.content.failed, [
      { id: m.id, code: "refused" }
    ]);

    noOrganiseCalls();
  });

  const r = await call("mail_mark", {
    ids: [m.id],
    read: true
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, [m.id]);
});

test("Timed-out metadata write blocks transfers until native settlement", async () => {

  const { withTransferLock } =
    await import("../src/transfer-lock.js");

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  SEARCH.budgetMs = 100;

  const m = add("a1", "INBOX", 407);

  const update = messenger.messages.update;

  let release;
  let pending;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.update = (id, props) => {

    pending = gate.then(() => update(id, props));

    return pending;
  };

  try {

    const r = await call("mail_mark", {
      ids: [m.id],
      read: true
    });

    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);

    assert.deepEqual(r.content.failed, [{
      id: m.id,
      code: "thunderbird_error",
      mayHaveCompleted: true
    }]);

    assert.equal(nativeOrganisationPending(), 1);

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Transfer entered during native write");
      })
    );

  } finally {

    release();

    if (pending) {
      await pending;
    }

    messenger.messages.update = update;

    for (
      let i = 0;
      i < 100 && nativeOrganisationPending() !== 0;
      i++
    ) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  assert.equal(nativeOrganisationPending(), 0);

  assert.equal(
    await withTransferLock(async () => "ready"),
    "ready"
  );

  assert.equal(mock.calls.update.length, 1);
});

test("Metadata write refuses account access revoked during preparation", async () => {

  const m = add("a1", "INBOX", 408);

  const get = messenger.messages.get;

  let revoked = false;

  messenger.messages.get = async id => {

    const h = await get(id);

    if (id === m.num && !revoked) {

      revoked = true;

      await save({
        accounts: {
          a1: false,
          a2: true,
          a3: true
        }
      });
    }

    return h;
  };

  try {

    const r = await call("mail_mark", {
      ids: [m.id],
      read: true
    });

    assert.equal(revoked, true);
    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.equal(r.content.failed.length, 1);

    assert.equal(mock.calls.update.length, 0);

  } finally {

    messenger.messages.get = get;
  }
});

test("Metadata write refuses pause activated during preparation", async () => {

  const m = add("a1", "INBOX", 409);

  const get = messenger.messages.get;

  let paused = false;

  messenger.messages.get = async id => {

    const h = await get(id);

    if (id === m.num && !paused) {

      paused = true;

      await save({ paused: true });
    }

    return h;
  };

  try {

    const r = await call("mail_tag", {
      ids: [m.id],
      add: ["Important"]
    });

    assert.equal(paused, true);
    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.equal(r.content.failed.length, 1);

    assert.equal(mock.calls.update.length, 0);

  } finally {

    messenger.messages.get = get;
  }
});

test("Metadata preparation finishing after timeout never invokes native update", async () => {

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  SEARCH.budgetMs = 100;

  const m = add("a1", "INBOX", 410);

  const get = messenger.messages.get;

  let release;
  let entered = false;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.get = async id => {

    if (
      id === m.num &&
      nativeOrganisationPending() > 0
    ) {

      entered = true;

      await gate;
    }

    return get(id);
  };

  try {

    const r = await call("mail_mark", {
      ids: [m.id],
      read: true
    });

    assert.equal(entered, true);
    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.equal(r.content.failed.length, 1);

    assert.equal(nativeOrganisationPending(), 1);
    assert.equal(mock.calls.update.length, 0);

  } finally {

    release();

    for (
      let i = 0;
      i < 100 && nativeOrganisationPending() !== 0;
      i++
    ) {
      await new Promise(resolve => setImmediate(resolve));
    }

    messenger.messages.get = get;
  }

  assert.equal(nativeOrganisationPending(), 0);

  // The preparation finished, but the expired
  // operation must never invoke messages.update.

  assert.equal(mock.calls.update.length, 0);
});

test("Metadata write refuses changed message identity during preparation", async () => {

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  const m = add("a1", "INBOX", 411);

  const get = messenger.messages.get;

  let changed = false;

  messenger.messages.get = async id => {

    const h = await get(id);

    if (
      id === m.num &&
      nativeOrganisationPending() > 0
    ) {

      changed = true;

      return {
        ...h,
        headerMessageId: "different@example.invalid"
      };
    }

    return h;
  };

  try {

    const r = await call("mail_mark", {
      ids: [m.id],
      read: true
    });

    assert.equal(changed, true);
    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);

    assert.deepEqual(r.content.failed, [{
      id: m.id,
      code: "refused"
    }]);

    assert.equal(mock.calls.update.length, 0);

  } finally {

    messenger.messages.get = get;
  }
});

// ---- Protected native message movement ----

async function reserveMovementEndpoint(
  m, source, destination
) {

  const { prepareTransfer } =
    await import("../src/transfer-journal.js");

  const { fingerprintMessage } =
    await import("../src/transfer-integrity.js");

  return prepareTransfer({
    operation: "copy",
    message_id: mock.store.get(m.num).headerMessageId,
    source,
    destination,
    fingerprint: await fingerprintMessage(m.num)
  });
}

const movementTools = [
  ["mail_move", { folder: "Work" }],
  ["mail_move", { folder: "Work", copy: true }],
  ["mail_trash", {}],
  ["mail_archive", {}]
];

for (const [tool, args] of movementTools) {

  test(`${tool} ${JSON.stringify(args)} refuses reserved source`, async () => {

    const m = add("a1", "INBOX", 501);

    await reserveMetadataMessage(m);

    const r = await call(tool, {
      ids: [m.id],
      ...args
    });

    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.deepEqual(r.content.failed, [{
      id: m.id,
      code: "refused"
    }]);

    noOrganiseCalls();
  });
}

for (const [tool, args, folder] of [
  ["mail_move", { folder: "Work" }, "Work"],
  ["mail_move", {
    folder: "Work", copy: true
  }, "Work"],
  ["mail_trash", {}, "Trash"],
  ["mail_archive", {}, "Archives"]
]) {

  test(`${tool} ${JSON.stringify(args)} refuses reserved destination`, async () => {

    const m = add("a1", "INBOX", 502);

    await reserveMovementEndpoint(
      m,
      { account: "a2", folder: "OnlyA2" },
      { account: "a1", folder }
    );

    const r = await call(tool, {
      ids: [m.id],
      ...args
    });

    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.deepEqual(r.content.failed, [{
      id: m.id,
      code: "refused"
    }]);

    noOrganiseCalls();
  });
}

test("Archive refuses reserved descendant in possible archive hierarchy", async () => {

  const reserved = add("a2", "INBOX", 503);
  const m = add("a1", "INBOX", 504);

  await reserveMovementEndpoint(
    reserved,
    { account: "a2", folder: "INBOX" },
    { account: "a1", folder: "Archives/2026" }
  );

  const r = await call("mail_archive", {
    ids: [m.id]
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.content.done, []);
  assert.deepEqual(r.content.failed, [{
    id: m.id,
    code: "refused"
  }]);

  noOrganiseCalls();
});

test("Native message operations refuse active transfer", async () => {

  const { withTransferLock } =
    await import("../src/transfer-lock.js");

  const m = add("a1", "INBOX", 505);

  await withTransferLock(async () => {

    for (const [tool, args] of movementTools) {

      const r = await call(tool, {
        ids: [m.id],
        ...args
      });

      assert.equal(r.ok, false);
      assert.equal(r.error.code, "refused");
    }

    noOrganiseCalls();
  });
});

test("Unsettled native move prevents further organisation and transfer", async () => {

  const { withTransferLock } =
    await import("../src/transfer-lock.js");

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  SEARCH.budgetMs = 100;

  const m = add("a1", "INBOX", 506);
  const other = add("a1", "INBOX", 507);

  const move = messenger.messages.move;

  let release;
  let pending;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.move = (...args) => {
    pending = gate.then(() => move(...args));
    return pending;
  };

  try {

    const r = await call("mail_move", {
      ids: [m.id], folder: "Work"
    });

    assert.equal(r.ok, true);
    assert.equal(r.content.failed[0].mayHaveCompleted, true);
    assert.equal(nativeOrganisationPending(), 1);

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Transfer entered during native move");
      })
    );

    for (const [tool, args] of movementTools) {

      const blocked = await call(tool, {
        ids: [other.id],
        ...args
      });

      assert.equal(blocked.ok, false);
      assert.equal(blocked.error.code, "refused");
    }

  } finally {

    release();

    if (pending) await pending;

    messenger.messages.move = move;

    for (
      let i = 0;
      i < 100 && nativeOrganisationPending() !== 0;
      i++
    ) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  assert.equal(nativeOrganisationPending(), 0);
  assert.equal(mock.calls.move.length, 1);

  const r = await call("mail_trash", {
    ids: [other.id]
  });

  assert.deepEqual(r.content.done, [other.id]);
  assert.equal(mock.calls.delete.length, 0);
});

test("Move refuses revoked destination permission during preparation", async () => {

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  const m = add("a1", "INBOX", 508);
  const get = messenger.messages.get;

  let revoked = false;

  messenger.messages.get = async id => {

    const h = await get(id);

    if (
      id === m.num &&
      nativeOrganisationPending() > 0 &&
      !revoked
    ) {

      revoked = true;

      await save({
        excludedFolders: [
          { accountId: "a1", path: "Work" }
        ]
      });
    }

    return h;
  };

  try {

    const r = await call("mail_move", {
      ids: [m.id],
      folder: "Work"
    });

    assert.equal(revoked, true);
    assert.equal(r.ok, true);
    assert.deepEqual(r.content.done, []);
    assert.equal(r.content.failed.length, 1);

    noOrganiseCalls();

  } finally {

    messenger.messages.get = get;
  }
});

/*
 * MCP for Thunderbird - Paulo Edition
 * Persistent resource reservation tests.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  install,
  fetchFrom
} from "./mocks/messenger.js";

import { save } from "../src/settings.js";

import {
  prepareTransfer,
  transitionTransfer,
  listTransfers,
  JOURNAL_KEY
} from "../src/transfer-journal.js";

import {
  assertMessageUnreserved,
  assertHierarchyUnreserved
} from "../src/transfer-reservations.js";

const messageId = "reservation@example.invalid";

const source = {
  account: "a1",
  folder: "/Historical/Original"
};

const destination = {
  account: "a2",
  folder: "/Archive/Received"
};

let mock;

beforeEach(async () => {

  mock = install();

  globalThis.fetch = fetchFrom({});

  await save({
    accounts: {
      a1: true,
      a2: true,
      a3: true
    }
  });
});

async function reserve() {

  return prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source,
    destination,
    fingerprint: {
      version: 1,
      algorithm: "SHA-256",
      bytes: 1024,
      digest: "a".repeat(64)
    }
  });
}

const refused = { code: "refused" };

test("Empty journal permits unrelated operations", async () => {

  await assertMessageUnreserved(messageId, [source]);

  await assertHierarchyUnreserved([source, destination]);

  assert.deepEqual(await listTransfers(), []);
});

test("Both message endpoints are reserved", async () => {

  const record = await reserve();

  for (const location of [source, destination]) {

    await assert.rejects(
      () => assertMessageUnreserved(messageId, [location]),
      refused
    );
  }

  assert.equal((await listTransfers())[0].id, record.id);
});

test("A different Message-ID in the same folder remains available", async () => {

  await reserve();

  await assertMessageUnreserved(
    "different@example.invalid",
    [source, destination]
  );
});

test("The same Message-ID in an unrelated folder remains available", async () => {

  await reserve();

  await assertMessageUnreserved(messageId, [{
    account: "a1",
    folder: "/Unrelated"
  }]);

  await assertMessageUnreserved(messageId, [{
    account: "a3",
    folder: source.folder
  }]);
});

test("A reserved destination cannot be reached through an unrelated source", async () => {

  await reserve();

  await assert.rejects(
    () => assertMessageUnreserved(messageId, [
      {
        account: "a2",
        folder: "/Other"
      },
      destination
    ]),
    refused
  );
});

test("Reserved hierarchies protect ancestors and descendants", async () => {

  await reserve();

  for (const location of [
    source,
    destination,
    { account: "a1", folder: "/" },
    { account: "a1", folder: "/Historical" },
    { account: "a1", folder: "/Historical/Original/Subfolder" },
    { account: "a2", folder: "/Archive" },
    { account: "a2", folder: "/Archive/Received/Child" }
  ]) {

    await assert.rejects(
      () => assertHierarchyUnreserved([location]),
      refused
    );
  }
});

test("Sibling hierarchies and similar prefixes do not conflict", async () => {

  await reserve();

  await assertHierarchyUnreserved([
    { account: "a1", folder: "/Historical/Other" },
    { account: "a1", folder: "/Historical/Original2" },
    { account: "a1", folder: "/Historical2" },
    { account: "a3", folder: "/" }
  ]);
});

test("Reservation comparisons conservatively handle path case and slashes", async () => {

  await reserve();

  const alternate = {
    account: "a1",
    folder: "historical/original/"
  };

  await assert.rejects(
    () => assertMessageUnreserved(messageId, [alternate]),
    refused
  );

  await assert.rejects(
    () => assertHierarchyUnreserved([alternate]),
    refused
  );
});

test("Permission revocation does not release a reservation", async () => {

  const record = await reserve();

  await save({
    accounts: {
      a1: true,
      a2: false,
      a3: true
    }
  });

  await assert.rejects(
    () => assertMessageUnreserved(messageId, [source]),
    refused
  );

  await assert.rejects(
    () => assertHierarchyUnreserved([source]),
    refused
  );

  assert.equal((await listTransfers())[0].id, record.id);
});

test("Completed transfers no longer reserve resources", async () => {

  const record = await reserve();

  await transitionTransfer(
    record.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    record.id, "copy_started", "copy_verified"
  );

  await transitionTransfer(
    record.id, "copy_verified", "completed"
  );

  await assertMessageUnreserved(
    messageId, [source, destination]
  );

  await assertHierarchyUnreserved([
    source, destination
  ]);

  assert.equal(
    (await listTransfers())[0].state,
    "completed"
  );
});

test("Failed transfers no longer reserve resources", async () => {

  const record = await reserve();

  await transitionTransfer(
    record.id, "prepared", "failed"
  );

  await assertMessageUnreserved(messageId, [source]);

  await assertHierarchyUnreserved([destination]);
});

test("Journal access failure refuses potentially conflicting writes", async () => {

  const get = messenger.storage.local.get;

  try {

    messenger.storage.local.get = async key => {

      if (key === JOURNAL_KEY) {
        throw new Error("Simulated storage failure");
      }

      return get(key);
    };

    await assert.rejects(
      () => assertMessageUnreserved(messageId, [source]),
      refused
    );

    await assert.rejects(
      () => assertHierarchyUnreserved([destination]),
      refused
    );

  } finally {

    messenger.storage.local.get = get;
  }
});

test("Reservation checks never disclose protected transfer identifiers", async () => {

  const record = await reserve();

  try {

    await assertMessageUnreserved(messageId, [source]);

    assert.fail("Reservation check should refuse");

  } catch (error) {

    assert.equal(error.code, "refused");

    assert.equal(
      error.message.includes(record.id),
      false
    );

    assert.equal(
      error.message.includes(destination.folder),
      false
    );
  }
});

test("Reservation checks never modify the journal", async () => {

  await reserve();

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

    await assert.rejects(
      () => assertMessageUnreserved(messageId, [source]),
      refused
    );

    await assertMessageUnreserved(
      "another@example.invalid",
      [source]
    );

    await assert.rejects(
      () => assertHierarchyUnreserved([source]),
      refused
    );

  } finally {

    messenger.storage.local.set = set;
  }

  assert.equal(writes, 0);

  assert.deepEqual(await listTransfers(), before);
});

test("Invalid reservation requests are refused", async () => {

  await assert.rejects(
    () => assertMessageUnreserved("", [source]),
    { code: "invalid_argument" }
  );

  await assert.rejects(
    () => assertMessageUnreserved(messageId, []),
    { code: "invalid_argument" }
  );

  await assert.rejects(
    () => assertHierarchyUnreserved([]),
    { code: "invalid_argument" }
  );

  await assert.rejects(
    () => assertHierarchyUnreserved([
      { account: "", folder: "/" }
    ]),
    { code: "invalid_argument" }
  );
});

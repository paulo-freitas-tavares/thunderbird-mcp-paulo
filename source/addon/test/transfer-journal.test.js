/*
 * MCP for Thunderbird - Paulo Edition
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  JOURNAL_KEY,
  prepareTransfer,
  transitionTransfer,
  listTransfers
} from "../src/transfer-journal.js";

let stored;
let failWrite;

beforeEach(() => {

  stored = {};
  failWrite = false;

  globalThis.messenger = {
    storage: {
      local: {
        async get(key) {
          return structuredClone({
            [key]: stored[key]
          });
        },

        async set(patch) {

          if (failWrite) {
            throw new Error("Simulated storage failure");
          }

          Object.assign(
            stored,
            structuredClone(patch)
          );
        }
      }
    }
  };
});

function input(operation = "copy") {

  return {
    operation,
    message_id: "test@example.invalid",

    source: {
      account: "account1",
      folder: "/Original"
    },

    destination: {
      account: "account2",
      folder: "/Archive"
    },

    fingerprint: {
      version: 1,
      algorithm: "SHA-256",
      bytes: 1234,
      digest: "a".repeat(64)
    }
  };
}

test("Empty journal", async () => {
  assert.deepEqual(await listTransfers(), []);
});

test("Transfer intention is persistently recorded", async () => {

  const r = await prepareTransfer(input());

  assert.equal(r.state, "prepared");
  assert.match(r.id, /^[0-9a-f-]{36}$/);
  assert.equal(r.history.length, 1);

  assert.deepEqual(
    stored[JOURNAL_KEY].records[0],
    r
  );
});

test("Complete copy lifecycle", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "pending_verification"
  );

  await transitionTransfer(
    r.id, "pending_verification", "copy_verified"
  );

  const final = await transitionTransfer(
    r.id, "copy_verified", "completed"
  );

  assert.equal(final.state, "completed");
  assert.equal(final.history.length, 5);

  assert.deepEqual(
    await listTransfers({ unresolvedOnly: true }),
    []
  );
});

test("Complete move lifecycle", async () => {

  const r = await prepareTransfer(input("move"));

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "copy_verified"
  );

  await transitionTransfer(
    r.id, "copy_verified", "removal_started"
  );

  await transitionTransfer(
    r.id, "removal_started", "removal_verified"
  );

  const final = await transitionTransfer(
    r.id, "removal_verified", "completed"
  );

  assert.equal(final.state, "completed");
});

test("Cannot skip copy verification", async () => {

  const r = await prepareTransfer(input("move"));

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "prepared", "removal_started"
    )
  );

  assert.equal(
    (await listTransfers())[0].state,
    "prepared"
  );
});

test("Copy cannot enter source removal state", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "copy_verified"
  );

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "copy_verified", "removal_started"
    )
  );
});

test("Move cannot complete before source removal", async () => {

  const r = await prepareTransfer(input("move"));

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "copy_verified"
  );

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "copy_verified", "completed"
    )
  );
});

test("Stale state transition is refused", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "prepared", "failed"
    )
  );
});

test("Duplicate unresolved transfer is refused", async () => {

  await prepareTransfer(input());

  await assert.rejects(
    () => prepareTransfer(input()),
    /Unresolved transfer/
  );
});

test("Overlapping reverse transfer is refused", async () => {

  const request = input();

  await prepareTransfer(request);

  await assert.rejects(() =>
    prepareTransfer({
      ...request,
      source: request.destination,
      destination: request.source
    })
  );
});

test("Independent messages can be registered", async () => {

  await prepareTransfer(input());

  await prepareTransfer({
    ...input(),
    message_id: "another@example.invalid"
  });

  assert.equal(
    (await listTransfers()).length,
    2
  );
});

test("Concurrent duplicate requests are serialised", async () => {

  const result = await Promise.allSettled([
    prepareTransfer(input()),
    prepareTransfer(input())
  ]);

  assert.equal(
    result.filter(r => r.status === "fulfilled").length,
    1
  );

  assert.equal(
    result.filter(r => r.status === "rejected").length,
    1
  );

  assert.equal(
    (await listTransfers()).length,
    1
  );
});

test("Storage failure prevents preparation", async () => {

  failWrite = true;

  await assert.rejects(() =>
    prepareTransfer(input())
  );

  failWrite = false;

  assert.deepEqual(await listTransfers(), []);
});

test("Storage failure preserves previous state", async () => {

  const r = await prepareTransfer(input());

  failWrite = true;

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "prepared", "copy_started"
    )
  );

  failWrite = false;

  assert.equal(
    (await listTransfers())[0].state,
    "prepared"
  );
});

test("Unresolved operations survive module reload", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  const reloaded = await import(
    "../src/transfer-journal.js?restart-test"
  );

  const pending = await reloaded.listTransfers({
    unresolvedOnly: true
  });

  assert.equal(pending.length, 1);
  assert.equal(pending[0].id, r.id);
  assert.equal(pending[0].state, "copy_started");
});

test("Returned records cannot mutate the journal", async () => {

  const r = await prepareTransfer(input());

  r.state = "completed";

  const list = await listTransfers();
  list[0].state = "failed";

  assert.equal(
    (await listTransfers())[0].state,
    "prepared"
  );
});

test("Invalid fingerprint is refused", async () => {

  const request = input();
  request.fingerprint.digest = "invalid";

  await assert.rejects(() =>
    prepareTransfer(request)
  );

  assert.deepEqual(await listTransfers(), []);
});

test("Identical source and destination are refused", async () => {

  const request = input();
  request.destination = request.source;

  await assert.rejects(() =>
    prepareTransfer(request)
  );
});

test("Corrupted journal is not overwritten", async () => {

  stored[JOURNAL_KEY] = {
    version: 999,
    records: []
  };

  await assert.rejects(() =>
    prepareTransfer(input())
  );

  assert.equal(
    stored[JOURNAL_KEY].version,
    999
  );
});

test("Failed preparation releases its reservation", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "failed"
  );

  const next = await prepareTransfer(input());

  assert.notEqual(next.id, r.id);

  assert.equal(
    (await listTransfers({
      unresolvedOnly: true
    })).length,
    1
  );
});

test("Uncertain operation blocks another transfer", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "needs_review"
  );

  await assert.rejects(() =>
    prepareTransfer(input())
  );

  const pending = await listTransfers({
    unresolvedOnly: true
  });

  assert.equal(pending[0].state, "needs_review");
});

test("Completed record cannot be reopened", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "copy_verified"
  );

  await transitionTransfer(
    r.id, "copy_verified", "completed"
  );

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "completed", "prepared"
    )
  );
});


async function verifiedMove() {

  const r = await prepareTransfer(input("move"));

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "copy_verified"
  );

  return r;
}

test("Move cannot complete immediately after removal starts", async () => {

  const r = await verifiedMove();

  await transitionTransfer(
    r.id, "copy_verified", "removal_started"
  );

  await assert.rejects(() =>
    transitionTransfer(
      r.id, "removal_started", "completed"
    )
  );

  assert.equal(
    (await listTransfers())[0].state,
    "removal_started"
  );
});

test("Uncertain removal cannot return to copying", async () => {

  const r = await verifiedMove();

  await transitionTransfer(
    r.id, "copy_verified", "removal_started"
  );

  await transitionTransfer(
    r.id, "removal_started", "removal_uncertain"
  );

  for (const state of [
    "prepared",
    "copy_started",
    "pending_verification",
    "copy_verified",
    "needs_review"
  ]) {

    await assert.rejects(() =>
      transitionTransfer(
        r.id, "removal_uncertain", state
      )
    );
  }
});

test("Uncertain removal cannot be repeated", async () => {

  const r = await verifiedMove();

  await transitionTransfer(
    r.id, "copy_verified", "removal_started"
  );

  await transitionTransfer(
    r.id, "removal_started", "removal_uncertain"
  );

  await assert.rejects(() =>
    transitionTransfer(
      r.id,
      "removal_uncertain",
      "removal_started"
    )
  );

  await assert.rejects(
    () => prepareTransfer(input("move")),
    /Unresolved transfer/
  );
});

test("Uncertain removal can complete after verification", async () => {

  const r = await verifiedMove();

  await transitionTransfer(
    r.id, "copy_verified", "removal_started"
  );

  await transitionTransfer(
    r.id, "removal_started", "removal_uncertain"
  );

  await transitionTransfer(
    r.id, "removal_uncertain", "removal_verified"
  );

  const final = await transitionTransfer(
    r.id, "removal_verified", "completed"
  );

  assert.equal(final.state, "completed");

  assert.deepEqual(
    await listTransfers({ unresolvedOnly: true }),
    []
  );
});

test("Uncertain removal survives module reload", async () => {

  const r = await verifiedMove();

  await transitionTransfer(
    r.id, "copy_verified", "removal_started"
  );

  await transitionTransfer(
    r.id, "removal_started", "removal_uncertain"
  );

  const reloaded = await import(
    "../src/transfer-journal.js?removal-restart"
  );

  const records = await reloaded.listTransfers({
    unresolvedOnly: true
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].id, r.id);
  assert.equal(
    records[0].state,
    "removal_uncertain"
  );

  await assert.rejects(() =>
    reloaded.prepareTransfer(input("move"))
  );
});

test("Corrupted stored fingerprint is refused", async () => {

  await prepareTransfer(input());

  stored[JOURNAL_KEY].records[0]
    .fingerprint.digest = "corrupted";

  const before = structuredClone(stored);

  await assert.rejects(() => listTransfers());

  await assert.rejects(() =>
    prepareTransfer(input())
  );

  assert.deepEqual(stored, before);
});

test("Corrupted state history is refused", async () => {

  await prepareTransfer(input("move"));

  const r = stored[JOURNAL_KEY].records[0];

  r.state = "removal_started";

  r.history.push({
    state: "removal_started",
    time: r.updated_at
  });

  const before = structuredClone(stored);

  await assert.rejects(() => listTransfers());

  assert.deepEqual(stored, before);
});

test("Stored state inconsistent with history is refused", async () => {

  await prepareTransfer(input());

  stored[JOURNAL_KEY].records[0]
    .state = "completed";

  await assert.rejects(() => listTransfers());
});

test("Copy with forged removal history is refused", async () => {

  const r = await prepareTransfer(input());

  await transitionTransfer(
    r.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    r.id, "copy_started", "copy_verified"
  );

  const record =
    stored[JOURNAL_KEY].records[0];

  record.state = "removal_started";

  record.history.push({
    state: "removal_started",
    time: record.updated_at
  });

  await assert.rejects(() => listTransfers());
});

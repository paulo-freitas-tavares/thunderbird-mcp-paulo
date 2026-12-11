/*
 * MCP for Thunderbird - Paulo Edition
 * Persistent transfer reconciliation tests.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
  test,
  beforeEach,
  afterEach
} from "node:test";

import assert from "node:assert/strict";

import {
  install,
  fetchFrom
} from "./mocks/messenger.js";

import { save } from "../src/settings.js";

import {
  executeVerifiedCopy,
  COPY
} from "../src/transfer-copy.js";

import {
  JOURNAL_KEY,
  listTransfers
} from "../src/transfer-journal.js";

import {
  fingerprintMessage,
  sameFingerprint
} from "../src/transfer-integrity.js";

import {
  findUniqueMessage,
  clearIdCache
} from "../src/ids.js";

const source = {
  account: "a1",
  folder: "/Original"
};

const destination = {
  account: "a2",
  folder: "/Archive"
};

const messageId = "transfer-test@example.invalid";

const attachment = Buffer.from(
  Array.from(
    { length: 1024 },
    (_, i) => i % 256
  )
);

const raw = Buffer.from([
  "From: sender@example.invalid",
  "To: receiver@example.invalid",
  `Message-ID: <${messageId}>`,
  "Subject: Transactional copy test",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="test"',
  "",
  "--test",
  "Content-Type: text/plain",
  "",
  "Historical correspondence.",
  "--test",
  "Content-Type: application/octet-stream",
  "Content-Transfer-Encoding: base64",
  'Content-Disposition: attachment; filename="test.bin"',
  "",
  attachment.toString("base64"),
  "--test--",
  ""
].join("\r\n"));

let mock;
let original;
let request;

beforeEach(async () => {

  clearIdCache();

  globalThis.fetch = fetchFrom({});

  mock = install({
    accounts: [
      {
        id: "a1",
        name: "Original",
        type: "none",
        folders: ["/Original"]
      },
      {
        id: "a2",
        name: "Remote",
        type: "imap",
        folders: [
          "/Archive",
          "/Trash",
          "/Trash/Subfolder",
          "/Outbox"
        ],
        specialUse: {
          "/Trash": ["trash"],
          "/Outbox": ["outbox"]
        }
      }
    ]
  });

  await save({
    accounts: {
      a1: true,
      a2: true
    },
    groups: {
      read: true,
      organise: true
    },
    paused: false,
    excludedFolders: [],
    knownFolders: {},
    allowedFolderTrees: {}
  });

  original = mock.addMessage(
    "a1",
    "/Original",
    {
      headerMessageId: messageId,
      rawSource: raw,
      attachments: [{
        name: "test.bin",
        contentType: "application/octet-stream",
        partName: "1.2",
        size: attachment.length,
        content: attachment
      }]
    }
  );

  request = {
    source: structuredClone(source),
    destination: structuredClone(destination),
    message_id: messageId
  };
});

afterEach(() => {

  COPY.preparationBudgetMs = 10000;
  COPY.nativeBudgetMs = 15000;

  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});


import {
  reconcileTransfer,
  inspectPendingTransfer
} from "../src/transfer-reconcile.js";

import {
  prepareTransfer,
  transitionTransfer
} from "../src/transfer-journal.js";

async function registerTransfer(
  operation = "copy"
) {

  return prepareTransfer({
    ...request,
    operation,
    fingerprint:
      await fingerprintMessage(original.id)
  });
}

async function copyWithoutConfirmation() {

  const nativeCopy = messenger.messages.copy;

  messenger.messages.copy = async (...args) => {

    await nativeCopy(...args);

    throw new Error("Confirmation lost");
  };

  try {

    return await executeVerifiedCopy(request);

  } finally {

    messenger.messages.copy = nativeCopy;
  }
}

test("Copy hidden by IMAP can be reconciled later", async () => {

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const pending =
    await executeVerifiedCopy(request);

  assert.equal(pending.status, "pending");
  assert.equal(mock.calls.copy.length, 1);

  mock.behaviour.queryBlind = null;

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(mock.calls.copy.length, 1);

  assert.deepEqual(
    await listTransfers({ unresolvedOnly: true }),
    []
  );
});

test("Lost native confirmation can be reconciled", async () => {

  const pending =
    await copyWithoutConfirmation();

  assert.equal(pending.status, "pending");

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(mock.calls.copy.length, 1);
});

test("Reconciliation survives restart and numeric ID changes", async () => {

  const pending =
    await copyWithoutConfirmation();

  const before = await findUniqueMessage(
    "a1", "/Original", messageId
  );

  mock.restart();

  const after = await findUniqueMessage(
    "a1", "/Original", messageId
  );

  assert.notEqual(before.id, after.id);

  const reloaded = await import(
    "../src/transfer-reconcile.js?restart"
  );

  const result =
    await reloaded.reconcileTransfer(
      pending.transfer_id
    );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(mock.calls.copy.length, 1);
});

test("Missing destination remains pending without retry", async () => {

  mock.behaviour.fail =
    op => op === "copy";

  const pending =
    await executeVerifiedCopy(request);

  mock.behaviour.fail = null;

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "pending");

  assert.equal(
    result.inspection.assessment,
    "destination_not_found"
  );

  assert.equal(mock.calls.copy.length, 1);

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Corrupted destination remains unresolved", async () => {

  const pending =
    await copyWithoutConfirmation();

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

      bytes[bytes.length - 1] ^= 1;

      return new Blob([bytes]);
    };

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "pending");
  assert.equal(result.journal_state, "needs_review");
  assert.equal(result.integrity_verified, false);
  assert.equal(mock.calls.copy.length, 1);
});

test("Previously uncertain copy can be verified again", async () => {

  const pending =
    await copyWithoutConfirmation();

  await transitionTransfer(
    pending.transfer_id,
    "pending_verification",
    "needs_review"
  );

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(mock.calls.copy.length, 1);
});

test("Prepared transfer is never automatically started", async () => {

  const record = await registerTransfer();

  const result = await reconcileTransfer(
    record.id
  );

  assert.equal(result.status, "manual_review");
  assert.equal(result.journal_state, "prepared");
  assert.equal(mock.calls.copy.length, 0);
});

test("Prepared record with existing destination requires review", async () => {

  const record = await registerTransfer();

  mock.addMessage(
    "a2", "/Archive",
    {
      headerMessageId: messageId,
      rawSource: raw
    }
  );

  const result = await reconcileTransfer(
    record.id
  );

  assert.equal(
    result.inspection.assessment,
    "both_verified"
  );

  assert.equal(result.status, "manual_review");
  assert.equal(result.journal_state, "prepared");
  assert.equal(mock.calls.copy.length, 0);
});

test("Interrupted move is never resumed automatically", async () => {

  const record =
    await registerTransfer("move");

  await transitionTransfer(
    record.id, "prepared", "copy_started"
  );

  await transitionTransfer(
    record.id, "copy_started", "copy_verified"
  );

  await transitionTransfer(
    record.id, "copy_verified", "removal_started"
  );

  await transitionTransfer(
    record.id,
    "removal_started",
    "removal_uncertain"
  );

  mock.addMessage(
    "a2", "/Archive",
    {
      headerMessageId: messageId,
      rawSource: raw
    }
  );

  const result = await reconcileTransfer(
    record.id
  );

  assert.equal(result.status, "manual_review");

  assert.equal(
    result.journal_state,
    "removal_uncertain"
  );

  assert.ok(mock.store.has(original.id));
  assert.equal(mock.calls.copy.length, 0);
});

test("Completed transfer is not executed or inspected again", async () => {

  const completed =
    await executeVerifiedCopy(request);

  const reads = mock.calls.getRaw.length;

  const result = await reconcileTransfer(
    completed.transfer_id
  );

  assert.equal(result.status, "already_terminal");
  assert.equal(result.inspection_performed, false);

  assert.equal(mock.calls.getRaw.length, reads);
  assert.equal(mock.calls.copy.length, 1);
});

test("Failed preparation is never restarted by reconciliation", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id, "prepared", "failed"
  );

  const result = await reconcileTransfer(
    record.id
  );

  assert.equal(result.status, "already_terminal");
  assert.equal(result.journal_state, "failed");
  assert.equal(mock.calls.copy.length, 0);
});

test("Read-only inspection leaves journal unchanged", async () => {

  const pending =
    await copyWithoutConfirmation();

  const before = await listTransfers();

  const inspection =
    await inspectPendingTransfer(
      pending.transfer_id
    );

  assert.equal(
    inspection.assessment,
    "both_verified"
  );

  assert.deepEqual(
    await listTransfers(),
    before
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Revoked destination permission prevents reconciliation", async () => {

  const pending =
    await copyWithoutConfirmation();

  const before = await listTransfers();
  const reads = mock.calls.getRaw.length;

  await save({
    accounts: {
      a1: true,
      a2: false
    }
  });

  await assert.rejects(() =>
    reconcileTransfer(pending.transfer_id)
  );

  assert.deepEqual(
    await listTransfers(),
    before
  );

  assert.equal(mock.calls.getRaw.length, reads);
  assert.equal(mock.calls.copy.length, 1);
});

test("Concurrent reconciliation of same record is refused", async () => {

  const pending =
    await copyWithoutConfirmation();

  const results = await Promise.allSettled([
    reconcileTransfer(pending.transfer_id),
    reconcileTransfer(pending.transfer_id)
  ]);

  assert.equal(
    results.filter(
      r => r.status === "fulfilled"
    ).length,
    1
  );

  assert.equal(
    results.filter(
      r => r.status === "rejected"
    ).length,
    1
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Unknown transfer identifier is refused", async () => {

  await assert.rejects(() =>
    reconcileTransfer(
      "nonexistent-transfer"
    )
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Copy verified before journal failure can be completed later", async () => {

  const set = messenger.storage.local.set;

  messenger.storage.local.set =
    async (patch) => {

      const journal = patch[JOURNAL_KEY];

      if (journal?.records.some(
        r => r.state === "completed"
      )) {
        throw new Error("Journal failure");
      }

      return set(patch);
    };

  const pending =
    await executeVerifiedCopy(request);

  assert.equal(pending.status, "pending");
  assert.equal(pending.journal_state, "copy_verified");

  messenger.storage.local.set = set;

  const reads = mock.calls.getRaw.length;

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);

  assert.ok(mock.calls.getRaw.length > reads);
  assert.equal(mock.calls.copy.length, 1);
});

test("Reconciliation cannot interfere with an active copy", async () => {

  const nativeCopy = messenger.messages.copy;

  let release;
  let entered;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  const started = new Promise(resolve => {
    entered = resolve;
  });

  messenger.messages.copy = async (...args) => {

    entered();

    await gate;

    return nativeCopy(...args);
  };

  const copying = executeVerifiedCopy(request);

  try {

    await started;

    const records = await listTransfers({
      unresolvedOnly: true
    });

    assert.equal(records.length, 1);
    assert.equal(records[0].state, "copy_started");

    await assert.rejects(
      () => reconcileTransfer(records[0].id),
      /Another transfer operation is running/
    );

    assert.equal(
      (await listTransfers())[0].state,
      "copy_started"
    );

  } finally {

    release();

    const result = await copying;

    assert.equal(result.status, "completed");
  }

  assert.equal(mock.calls.copy.length, 1);
});

test("Copy cannot interfere with active reconciliation", async () => {

  const pending =
    await copyWithoutConfirmation();

  const getRaw = messenger.messages.getRaw;

  let release;
  let entered;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  const started = new Promise(resolve => {
    entered = resolve;
  });

  messenger.messages.getRaw =
    async (...args) => {

      entered();

      await gate;

      return getRaw(...args);
    };

  const reconciliation =
    reconcileTransfer(pending.transfer_id);

  try {

    await started;

    await assert.rejects(
      () => executeVerifiedCopy(request),
      /Another transfer operation is running/
    );

    assert.equal(mock.calls.copy.length, 1);

  } finally {

    release();

    const result = await reconciliation;

    assert.equal(result.status, "completed");
  }

  assert.equal(mock.calls.copy.length, 1);
});

test("Native timeout releases lock but preserves reservation", async () => {

  const { transferBusy } = await import(
    "../src/transfer-lock.js"
  );

  COPY.nativeBudgetMs = 30;

  mock.behaviour.stall =
    op => op === "copy";

  const pending =
    await executeVerifiedCopy(request);

  assert.equal(pending.status, "pending");
  assert.equal(transferBusy(), false);

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "pending");

  assert.equal(
    result.reason,
    "native_operation_running"
  );

  assert.equal(result.inspection_performed, false);
  assert.equal(result.integrity_verified, false);
  assert.equal(transferBusy(), false);

  await assert.rejects(
    () => executeVerifiedCopy(request),
    /Unresolved transfer/
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Late native copy can be reconciled without repeating it", async () => {

  COPY.nativeBudgetMs = 30;

  const nativeCopy = messenger.messages.copy;

  let release;
  let lateOperation;
  let invocations = 0;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.copy = (...args) => {

    invocations++;

    lateOperation = gate.then(() =>
      nativeCopy(...args)
    );

    return lateOperation;
  };

  try {

    const pending =
      await executeVerifiedCopy(request);

    assert.equal(pending.status, "pending");
    assert.equal(invocations, 1);

    const early = await reconcileTransfer(
      pending.transfer_id
    );

    assert.equal(early.status, "pending");

    assert.equal(
      early.reason,
      "native_operation_running"
    );

    assert.equal(early.inspection_performed, false);
    assert.equal(early.integrity_verified, false);

    await assert.rejects(() =>
      executeVerifiedCopy(request)
    );

    assert.equal(invocations, 1);

    release();

    await lateOperation;

    const recovered = await reconcileTransfer(
      pending.transfer_id
    );

    assert.equal(recovered.status, "completed");
    assert.equal(recovered.integrity_verified, true);

    assert.equal(invocations, 1);
    assert.equal(mock.calls.copy.length, 1);

    assert.deepEqual(
      await listTransfers({
        unresolvedOnly: true
      }),
      []
    );

  } finally {

    release();

    if (lateOperation) {
      await lateOperation;
    }
  }
});

test("Sequential duplicate request cannot copy again", async () => {

  const first =
    await executeVerifiedCopy(request);

  assert.equal(first.status, "completed");

  await assert.rejects(
    () => executeVerifiedCopy(request),
    error => {

      assert.equal(error.name, "TransferConflictError");
      assert.equal(error.kind, "completed");

      assert.equal(error.transferIds.length, 1);

      return true;
    }
  );

  assert.equal(mock.calls.copy.length, 1);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed");
});

test("Visible destination cannot be reconciled while native copy is running", async () => {

  COPY.nativeBudgetMs = 30;

  const nativeCopy = messenger.messages.copy;

  let release;
  let nativeOperation;
  let invocations = 0;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  messenger.messages.copy = (...args) => {

    invocations++;

    nativeOperation = (async () => {

      const result = await nativeCopy(...args);

      // Destination already exists, but the
      // native operation has not yet returned.

      await gate;

      return result;
    })();

    return nativeOperation;
  };

  try {

    const pending =
      await executeVerifiedCopy(request);

    assert.equal(pending.status, "pending");

    assert.ok(await findUniqueMessage(
      "a2", "/Archive", messageId
    ));

    const before = await listTransfers();
    const reads = mock.calls.getRaw.length;

    const early = await reconcileTransfer(
      pending.transfer_id
    );

    assert.equal(early.status, "pending");

    assert.equal(
      early.reason,
      "native_operation_running"
    );

    assert.equal(early.inspection_performed, false);
    assert.equal(early.integrity_verified, false);

    assert.equal(mock.calls.getRaw.length, reads);

    assert.deepEqual(
      await listTransfers(),
      before
    );

    assert.equal(invocations, 1);

    // Allow the native operation to finish.

    release();

    await nativeOperation;

    const recovered = await reconcileTransfer(
      pending.transfer_id
    );

    assert.equal(recovered.status, "completed");
    assert.equal(recovered.integrity_verified, true);

    assert.equal(invocations, 1);
    assert.equal(mock.calls.copy.length, 1);
    assert.equal(mock.calls.move.length, 0);
    assert.equal(mock.calls.delete.length, 0);

  } finally {

    release();

    if (nativeOperation) {
      await nativeOperation;
    }

    messenger.messages.copy = nativeCopy;
  }
});

test("Copy not invoked preserves complete journal history", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  const stopped = await transitionTransfer(
    record.id,
    "copy_started",
    "copy_not_invoked"
  );

  assert.equal(stopped.state, "copy_not_invoked");

  assert.deepEqual(
    stopped.history.map(entry => entry.state),
    [
      "prepared",
      "copy_started",
      "copy_not_invoked"
    ]
  );

  assert.equal(mock.calls.copy.length, 0);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "copy_not_invoked");
});

test("Copy not invoked releases persistent reservation", async () => {

  const first = await registerTransfer();

  await transitionTransfer(
    first.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    first.id,
    "copy_started",
    "copy_not_invoked"
  );

  assert.deepEqual(
    await listTransfers({
      unresolvedOnly: true
    }),
    []
  );

  const second = await registerTransfer();

  assert.notEqual(first.id, second.id);
  assert.equal(second.state, "prepared");

  const records = await listTransfers();

  assert.equal(records.length, 2);
  assert.equal(mock.calls.copy.length, 0);
});

test("Copy not invoked cannot be reopened", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "copy_not_invoked"
  );

  for (const state of [
    "prepared",
    "copy_started",
    "pending_verification",
    "copy_verified",
    "completed",
    "failed"
  ]) {

    await assert.rejects(() =>
      transitionTransfer(
        record.id,
        "copy_not_invoked",
        state
      )
    );
  }

  assert.equal(
    (await listTransfers())[0].state,
    "copy_not_invoked"
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Uncertain native copy cannot be declared not invoked", async () => {

  const record = await registerTransfer();

  await assert.rejects(() =>
    transitionTransfer(
      record.id,
      "prepared",
      "copy_not_invoked"
    )
  );

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "pending_verification"
  );

  await assert.rejects(() =>
    transitionTransfer(
      record.id,
      "pending_verification",
      "copy_not_invoked"
    )
  );

  assert.equal(
    (await listTransfers())[0].state,
    "pending_verification"
  );

  assert.equal(
    (await listTransfers({
      unresolvedOnly: true
    })).length,
    1
  );
});

test("Copy not invoked survives journal module reload", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "copy_not_invoked"
  );

  const reloaded = await import(
    "../src/transfer-journal.js?not-invoked-restart"
  );

  const records = await reloaded.listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].id, record.id);
  assert.equal(records[0].state, "copy_not_invoked");

  assert.deepEqual(
    await reloaded.listTransfers({
      unresolvedOnly: true
    }),
    []
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Copy not invoked cannot be reconciled as completed", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "copy_not_invoked"
  );

  // An identical message appears independently
  // at the destination.

  mock.addMessage(
    "a2",
    "/Archive",
    {
      headerMessageId: messageId,
      rawSource: raw
    }
  );

  const before = await listTransfers();
  const reads = mock.calls.getRaw.length;

  const result = await reconcileTransfer(
    record.id
  );

  assert.equal(result.status, "already_terminal");
  assert.equal(result.journal_state, "copy_not_invoked");
  assert.equal(result.inspection_performed, false);

  assert.equal(mock.calls.getRaw.length, reads);
  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);

  assert.deepEqual(
    await listTransfers(),
    before
  );
});

test("Prepared transfer records explicit non-invocation evidence", async () => {

  const record = await registerTransfer();

  assert.equal(record.native_outcome, "not_invoked");

  assert.equal(
    record.history[0].native_outcome,
    "not_invoked"
  );

  const started = await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  assert.equal(started.native_outcome, "unknown");

  assert.deepEqual(
    started.history.map(e => e.native_outcome),
    ["not_invoked", "unknown"]
  );
});

test("Native acknowledgement is preserved through completion", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  const acknowledged = await transitionTransfer(
    record.id,
    "copy_started",
    "pending_verification",
    { nativeAcknowledged: true }
  );

  assert.equal(
    acknowledged.native_outcome,
    "acknowledged"
  );

  await transitionTransfer(
    record.id,
    "pending_verification",
    "copy_verified"
  );

  const completed = await transitionTransfer(
    record.id,
    "copy_verified",
    "completed"
  );

  assert.equal(
    completed.native_outcome,
    "acknowledged"
  );

  assert.deepEqual(
    completed.history.map(e => e.native_outcome),
    [
      "not_invoked",
      "unknown",
      "acknowledged",
      "acknowledged",
      "acknowledged"
    ]
  );
});

test("Native acknowledgement cannot be introduced during verification", async () => {

  const record = await registerTransfer();

  await assert.rejects(() =>
    transitionTransfer(
      record.id,
      "prepared",
      "copy_started",
      { nativeAcknowledged: true }
    )
  );

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "pending_verification"
  );

  await assert.rejects(() =>
    transitionTransfer(
      record.id,
      "pending_verification",
      "copy_verified",
      { nativeAcknowledged: true }
    )
  );

  const stored = (await listTransfers())[0];

  assert.equal(stored.native_outcome, "unknown");

  assert.equal(
    stored.state,
    "pending_verification"
  );
});

test("Cryptographic reconciliation cannot invent native acknowledgement", async () => {

  const pending =
    await copyWithoutConfirmation();

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);

  const stored = (await listTransfers())[0];

  assert.equal(stored.state, "completed");
  assert.equal(stored.native_outcome, "unknown");

  assert.ok(
    stored.history.every(
      e => e.native_outcome !== "acknowledged"
    )
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Native acknowledgement survives journal module reload", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "pending_verification",
    { nativeAcknowledged: true }
  );

  const reloaded = await import(
    "../src/transfer-journal.js?native-evidence-restart"
  );

  const stored = (await reloaded.listTransfers())[0];

  assert.equal(stored.id, record.id);

  assert.equal(
    stored.native_outcome,
    "acknowledged"
  );
});

test("Corrupted native evidence inconsistent with history is refused", async () => {

  await registerTransfer();

  const journal = structuredClone(
    mock.local.get(JOURNAL_KEY)
  );

  journal.records[0].native_outcome =
    "acknowledged";

  mock.local.set(JOURNAL_KEY, journal);

  await assert.rejects(() =>
    listTransfers()
  );
});

test("Forged acknowledgement in verification history is refused", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "pending_verification"
  );

  await transitionTransfer(
    record.id,
    "pending_verification",
    "copy_verified"
  );

  const journal = structuredClone(
    mock.local.get(JOURNAL_KEY)
  );

  const stored = journal.records[0];

  stored.native_outcome = "acknowledged";

  stored.history.at(-1).native_outcome =
    "acknowledged";

  mock.local.set(JOURNAL_KEY, journal);

  await assert.rejects(() =>
    listTransfers()
  );
});

test("Legacy journal reconciliation preserves unknown native outcome", async () => {

  const pending =
    await copyWithoutConfirmation();

  const journal = structuredClone(
    mock.local.get(JOURNAL_KEY)
  );

  for (const record of journal.records) {

    delete record.native_outcome;

    for (const entry of record.history) {

      delete entry.native_outcome;
    }
  }

  mock.local.set(JOURNAL_KEY, journal);

  const legacy = (await listTransfers())[0];

  assert.equal(
    legacy.native_outcome ?? "unknown",
    "unknown"
  );

  const result = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);

  const stored = (await listTransfers())[0];

  assert.equal(stored.native_outcome, "unknown");

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Successful native copy persists acknowledged outcome", async () => {

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(result.native_outcome, "acknowledged");

  const stored = (await listTransfers())[0];

  assert.equal(stored.state, "completed");
  assert.equal(stored.native_outcome, "acknowledged");

  assert.deepEqual(
    stored.history.map(e => e.native_outcome),
    [
      "not_invoked",
      "unknown",
      "acknowledged",
      "acknowledged",
      "acknowledged"
    ]
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Acknowledged copy hidden by IMAP retains native evidence", async () => {

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const pending =
    await executeVerifiedCopy(request);

  assert.equal(pending.status, "pending");
  assert.equal(pending.native_outcome, "acknowledged");
  assert.equal(pending.integrity_verified, false);

  mock.behaviour.queryBlind = null;

  const recovered = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(recovered.status, "completed");
  assert.equal(recovered.native_outcome, "acknowledged");
  assert.equal(recovered.integrity_verified, true);

  assert.equal(mock.calls.copy.length, 1);
});

test("Lost native confirmation remains unknown after reconciliation", async () => {

  const pending =
    await copyWithoutConfirmation();

  assert.equal(pending.status, "pending");
  assert.equal(pending.native_outcome, "unknown");

  const recovered = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(recovered.status, "completed");
  assert.equal(recovered.integrity_verified, true);
  assert.equal(recovered.native_outcome, "unknown");

  const stored = (await listTransfers())[0];

  assert.equal(stored.native_outcome, "unknown");

  assert.equal(mock.calls.copy.length, 1);
});

test("Externally introduced identical message does not establish native acknowledgement", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "pending_verification"
  );

  // Destination message created independently
  // of the transactional executor.

  mock.addMessage(
    "a2",
    "/Archive",
    {
      headerMessageId: messageId,
      rawSource: raw
    }
  );

  const result = await reconcileTransfer(
    record.id
  );

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(result.native_outcome, "unknown");

  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);

  const stored = (await listTransfers())[0];

  assert.equal(stored.native_outcome, "unknown");
});

test("Lost journal acknowledgement preserves persisted native evidence", async () => {

  const set = messenger.storage.local.set;

  let injected = false;
  let pending;

  try {

    messenger.storage.local.set =
      async patch => {

        const journal = patch[JOURNAL_KEY];

        if (
          !injected &&
          journal?.records.some(
            r =>
              r.state === "pending_verification" &&
              r.native_outcome === "acknowledged"
          )
        ) {

          // Persist successfully, then lose
          // the acknowledgement of that write.

          await set(patch);

          injected = true;

          throw new Error(
            "Journal write acknowledgement lost"
          );
        }

        return set(patch);
      };

    pending = await executeVerifiedCopy(request);

    assert.equal(injected, true);
    assert.equal(pending.status, "pending");
    assert.equal(pending.integrity_verified, false);
    assert.equal(mock.calls.copy.length, 1);

  } finally {

    messenger.storage.local.set = set;
  }

  const stored = (await listTransfers())[0];

  assert.equal(stored.state, "pending_verification");
  assert.equal(stored.native_outcome, "acknowledged");

  assert.equal(
    stored.id,
    pending.transfer_id
  );

  const recovered = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(recovered.status, "completed");
  assert.equal(recovered.integrity_verified, true);
  assert.equal(recovered.native_outcome, "acknowledged");

  assert.equal(mock.calls.copy.length, 1);
});

test("Lost completion acknowledgement never causes another native copy", async () => {

  const set = messenger.storage.local.set;

  let injected = false;
  let pending;

  try {

    messenger.storage.local.set =
      async patch => {

        const journal = patch[JOURNAL_KEY];

        if (
          !injected &&
          journal?.records.some(
            r => r.state === "completed"
          )
        ) {

          await set(patch);

          injected = true;

          throw new Error(
            "Completion acknowledgement lost"
          );
        }

        return set(patch);
      };

    pending = await executeVerifiedCopy(request);

    assert.equal(injected, true);
    assert.equal(pending.status, "pending");
    assert.equal(mock.calls.copy.length, 1);

  } finally {

    messenger.storage.local.set = set;
  }

  const stored = (await listTransfers())[0];

  assert.equal(stored.state, "completed");
  assert.equal(stored.native_outcome, "acknowledged");

  const recovered = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(recovered.status, "already_terminal");
  assert.equal(recovered.journal_state, "completed");
  assert.equal(recovered.native_outcome, "acknowledged");

  assert.equal(recovered.inspection_performed, false);

  // Even if IMAP temporarily hides the destination,
  // the completed journal entry must block repetition.

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Unresolved conflict returns original transfer UUID", async () => {

  const { TransferConflictError } = await import(
    "../src/transfer-journal.js"
  );

  const first = await registerTransfer();

  await assert.rejects(
    () => registerTransfer(),
    error => {

      assert.ok(error instanceof TransferConflictError);

      assert.equal(error.kind, "unresolved");

      assert.deepEqual(
        error.transferIds,
        [first.id]
      );

      return true;
    }
  );

  assert.equal(mock.calls.copy.length, 0);
  assert.equal((await listTransfers()).length, 1);
});

test("Completed historical conflict returns original transfer UUID", async () => {

  const { TransferConflictError } = await import(
    "../src/transfer-journal.js"
  );

  const first =
    await executeVerifiedCopy(request);

  assert.equal(first.status, "completed");

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  await assert.rejects(
    () => executeVerifiedCopy(request),
    error => {

      assert.ok(error instanceof TransferConflictError);

      assert.equal(error.kind, "completed");

      assert.deepEqual(
        error.transferIds,
        [first.transfer_id]
      );

      return true;
    }
  );

  assert.equal(mock.calls.copy.length, 1);
  assert.equal((await listTransfers()).length, 1);
});

test("Reverse overlapping transfer returns conflicting UUID", async () => {

  const { TransferConflictError } = await import(
    "../src/transfer-journal.js"
  );

  const first = await registerTransfer();

  await assert.rejects(
    () => prepareTransfer({
      operation: "copy",
      message_id: messageId,
      source: request.destination,
      destination: request.source,
      fingerprint: first.fingerprint
    }),
    error => {

      assert.ok(error instanceof TransferConflictError);
      assert.equal(error.kind, "unresolved");

      assert.deepEqual(
        error.transferIds,
        [first.id]
      );

      return true;
    }
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Multiple overlapping transfers return all conflicting UUIDs", async () => {

  const { TransferConflictError } = await import(
    "../src/transfer-journal.js"
  );

  const first = await registerTransfer();

  const second = await prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source: {
      account: "a1",
      folder: "/IndependentSource"
    },
    destination: {
      account: "a2",
      folder: "/IndependentDestination"
    },
    fingerprint: first.fingerprint
  });

  await assert.rejects(
    () => prepareTransfer({
      operation: "copy",
      message_id: messageId,
      source: first.source,
      destination: second.destination,
      fingerprint: first.fingerprint
    }),
    error => {

      assert.ok(error instanceof TransferConflictError);

      assert.equal(error.kind, "unresolved");

      assert.deepEqual(
        new Set(error.transferIds),
        new Set([first.id, second.id])
      );

      return true;
    }
  );

  assert.equal((await listTransfers()).length, 2);
  assert.equal(mock.calls.copy.length, 0);
});

test("Conflict UUID collection cannot be mutated", async () => {

  const first = await registerTransfer();

  await assert.rejects(
    () => registerTransfer(),
    error => {

      assert.equal(
        Object.isFrozen(error.transferIds),
        true
      );

      assert.throws(() =>
        error.transferIds.push("forged-transfer")
      );

      assert.deepEqual(
        error.transferIds,
        [first.id]
      );

      return true;
    }
  );

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].id, first.id);
});

test("Transfer access permits records with both endpoints authorised", async () => {

  const {
    listAccessibleTransfers,
    getAccessibleTransfer
  } = await import("../src/transfer-access.js");

  const record = await registerTransfer();

  const records = await listAccessibleTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].id, record.id);

  const retrieved =
    await getAccessibleTransfer(record.id);

  assert.equal(retrieved.id, record.id);
});

test("Transfer access refuses records when source account is disabled", async () => {

  const {
    listAccessibleTransfers,
    getAccessibleTransfer
  } = await import("../src/transfer-access.js");

  const record = await registerTransfer();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a1: false
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  await assert.rejects(
    () => getAccessibleTransfer(record.id),
    /Transfer record unavailable/
  );

  assert.equal((await listTransfers()).length, 1);
});

test("Transfer access refuses records when destination account is disabled", async () => {

  const {
    listAccessibleTransfers,
    getAccessibleTransfer
  } = await import("../src/transfer-access.js");

  const record = await registerTransfer();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a2: false
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  await assert.rejects(
    () => getAccessibleTransfer(record.id),
    /Transfer record unavailable/
  );

  assert.equal((await listTransfers()).length, 1);
});

test("Paused organisation prevents transfer journal access", async () => {

  const {
    listAccessibleTransfers,
    getAccessibleTransfer,
    accessibleConflictIds
  } = await import("../src/transfer-access.js");

  const record = await registerTransfer();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    paused: true
  });

  await assert.rejects(
    () => listAccessibleTransfers(),
    /Transfer journal access is disabled/
  );

  await assert.rejects(
    () => getAccessibleTransfer(record.id)
  );

  await assert.rejects(
    () => accessibleConflictIds([record.id])
  );
});

test("Disabled organise group prevents transfer journal access", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  await registerTransfer();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    groups: {
      ...settings.groups,
      organise: false
    }
  });

  await assert.rejects(
    () => listAccessibleTransfers(),
    /Transfer journal access is disabled/
  );
});

test("Protected and nonexistent transfer identifiers are indistinguishable", async () => {

  const {
    getAccessibleTransfer
  } = await import("../src/transfer-access.js");

  const record = await registerTransfer();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a2: false
    }
  });

  async function errorMessage(id) {

    try {

      await getAccessibleTransfer(id);

    } catch (error) {

      return error.message;
    }

    assert.fail("Unexpected transfer access");
  }

  assert.equal(
    await errorMessage(record.id),
    await errorMessage(crypto.randomUUID())
  );
});

test("Conflict disclosure excludes protected transfer UUIDs", async () => {

  const {
    accessibleConflictIds
  } = await import("../src/transfer-access.js");

  const first = await registerTransfer();

  const second = await prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source: {
      account: "a1",
      folder: "/IndependentSource"
    },
    destination: {
      account: "a1",
      folder: "/IndependentDestination"
    },
    fingerprint: first.fingerprint
  });

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a2: false
    }
  });

  const visible = await accessibleConflictIds([
    first.id,
    second.id,
    second.id,
    crypto.randomUUID()
  ]);

  assert.deepEqual(visible, [second.id]);

  assert.equal((await listTransfers()).length, 2);
});

test("Historical completed transfers respect current account permissions", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "completed");

  assert.equal(
    (await listAccessibleTransfers()).length,
    1
  );

  assert.deepEqual(
    await listAccessibleTransfers({
      unresolvedOnly: true
    }),
    []
  );

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a2: false
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  const stored = (await listTransfers())[0];

  assert.equal(stored.state, "completed");
  assert.equal(mock.calls.copy.length, 1);
});

test("Restoring account permission restores access without modifying journal", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  await registerTransfer();

  const before = await listTransfers();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a2: false
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  await save(settings);

  assert.deepEqual(
    await listAccessibleTransfers(),
    before
  );

  assert.deepEqual(
    await listTransfers(),
    before
  );

  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Transfer access respects explicit source folder exclusion", async () => {

  const {
    listAccessibleTransfers,
    getAccessibleTransfer
  } = await import("../src/transfer-access.js");

  const record = await registerTransfer();

  await save({
    excludedFolders: [{
      accountId: "a1",
      path: "/Original"
    }]
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  await assert.rejects(
    () => getAccessibleTransfer(record.id),
    /Transfer record unavailable/
  );

  assert.equal((await listTransfers()).length, 1);
});

test("Transfer access respects explicit destination folder exclusion", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  await registerTransfer();

  await save({
    excludedFolders: [{
      accountId: "a2",
      path: "/Archive"
    }]
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  assert.equal((await listTransfers()).length, 1);
});

test("Transfer access respects excluded ancestor folders", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  const first = await registerTransfer();

  const nested = await prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source: {
      account: "a1",
      folder: "/Private/Correspondence/2020"
    },
    destination: {
      account: "a2",
      folder: "/IndependentArchive"
    },
    fingerprint: first.fingerprint
  });

  await save({
    excludedFolders: [{
      accountId: "a1",
      path: "/Private"
    }]
  });

  const visible = await listAccessibleTransfers();

  assert.deepEqual(
    visible.map(r => r.id),
    [first.id]
  );

  assert.ok(
    !(visible.some(r => r.id === nested.id))
  );

  assert.equal((await listTransfers()).length, 2);
});

test("Transfer access permits authorised hierarchy roots and descendants", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  const first = await registerTransfer();

  const nested = await prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source: {
      account: "a1",
      folder: "/Original/Correspondence/2020"
    },
    destination: {
      account: "a2",
      folder: "/Archive/Correspondence/2020"
    },
    fingerprint: first.fingerprint
  });

  await save({
    allowedFolderTrees: {
      a1: ["/Original"],
      a2: ["/Archive"]
    }
  });

  const visible = await listAccessibleTransfers();

  assert.deepEqual(
    visible.map(r => r.id),
    [first.id, nested.id]
  );
});

test("Similar folder prefix does not grant transfer access", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  const first = await registerTransfer();

  await prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source: {
      account: "a1",
      folder: "/OriginalPrivate"
    },
    destination: {
      account: "a2",
      folder: "/ArchivePrivate"
    },
    fingerprint: first.fingerprint
  });

  await save({
    allowedFolderTrees: {
      a1: ["/Original"],
      a2: ["/Archive"]
    }
  });

  const visible = await listAccessibleTransfers();

  assert.deepEqual(
    visible.map(r => r.id),
    [first.id]
  );

  assert.equal((await listTransfers()).length, 2);
});

test("Empty authorised hierarchy list denies transfer access", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  await registerTransfer();

  await save({
    allowedFolderTrees: {
      a2: []
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  assert.equal((await listTransfers()).length, 1);
});

test("Explicit folder exclusion overrides authorised hierarchy", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  await registerTransfer();

  await save({
    allowedFolderTrees: {
      a1: ["/Original"],
      a2: ["/Archive"]
    },
    excludedFolders: [{
      accountId: "a2",
      path: "/Archive"
    }]
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );
});

test("Transfer access respects unseen folder protection", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  await registerTransfer();

  await save({
    knownFolders: {
      a2: {
        "/Other": true
      }
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  await save({
    knownFolders: {
      a2: {
        "/Other": true,
        "/Archive": true
      }
    }
  });

  assert.equal(
    (await listAccessibleTransfers()).length,
    1
  );
});

test("Conflict disclosure respects current folder hierarchy permissions", async () => {

  const {
    accessibleConflictIds
  } = await import("../src/transfer-access.js");

  const first = await registerTransfer();

  const second = await prepareTransfer({
    operation: "copy",
    message_id: messageId,
    source: {
      account: "a1",
      folder: "/Original/Allowed"
    },
    destination: {
      account: "a2",
      folder: "/Archive/Allowed"
    },
    fingerprint: first.fingerprint
  });

  await save({
    allowedFolderTrees: {
      a1: ["/Original/Allowed"],
      a2: ["/Archive/Allowed"]
    }
  });

  assert.deepEqual(
    await accessibleConflictIds([
      first.id,
      second.id
    ]),
    [second.id]
  );

  assert.equal((await listTransfers()).length, 2);
});

test("Revoked hierarchy access preserves journal and unresolved reservation", async () => {

  const {
    listAccessibleTransfers
  } = await import("../src/transfer-access.js");

  const { TransferConflictError } = await import(
    "../src/transfer-journal.js"
  );

  const first = await registerTransfer();

  await save({
    allowedFolderTrees: {
      a1: ["/Original"],
      a2: ["/Archive"]
    }
  });

  assert.equal(
    (await listAccessibleTransfers()).length,
    1
  );

  const before = await listTransfers();

  await save({
    allowedFolderTrees: {
      a1: ["/Original"],
      a2: ["/Other"]
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    []
  );

  await assert.rejects(
    () => registerTransfer(),
    error => {

      assert.ok(
        error instanceof TransferConflictError
      );

      assert.deepEqual(
        error.transferIds,
        [first.id]
      );

      return true;
    }
  );

  assert.deepEqual(
    await listTransfers(),
    before
  );

  await save({
    allowedFolderTrees: {
      a1: ["/Original"],
      a2: ["/Archive"]
    }
  });

  assert.deepEqual(
    await listAccessibleTransfers(),
    before
  );

  assert.equal(mock.calls.copy.length, 0);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Protected completed transfer cannot disclose terminal reconciliation result", async () => {

  const completed = await executeVerifiedCopy(request);

  assert.equal(completed.status, "completed");

  const before = await listTransfers();

  const { load } = await import("../src/settings.js");

  const settings = await load();

  await save({
    ...settings,
    accounts: {
      ...settings.accounts,
      a2: false
    }
  });

  await assert.rejects(
    () => reconcileTransfer(completed.transfer_id),
    /Transfer record unavailable/
  );

  assert.deepEqual(await listTransfers(), before);
  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);
});

test("Protected non-invocation record cannot disclose terminal state", async () => {

  const record = await registerTransfer();

  await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  await transitionTransfer(
    record.id,
    "copy_started",
    "copy_not_invoked"
  );

  const before = await listTransfers();

  await save({
    allowedFolderTrees: {
      a2: ["/Other"]
    }
  });

  await assert.rejects(
    () => reconcileTransfer(record.id),
    /Transfer record unavailable/
  );

  assert.deepEqual(await listTransfers(), before);
  assert.equal(mock.calls.copy.length, 0);
});

test("Protected and nonexistent records produce identical reconciliation errors", async () => {

  const record = await registerTransfer();

  await save({
    allowedFolderTrees: {
      a2: ["/Other"]
    }
  });

  async function errorMessage(id) {

    try {

      await reconcileTransfer(id);

    } catch (error) {

      return error.message;
    }

    assert.fail("Unexpected reconciliation access");
  }

  assert.equal(
    await errorMessage(record.id),
    await errorMessage(crypto.randomUUID())
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Protected transfer cannot be inspected", async () => {

  const record = await registerTransfer();

  const before = await listTransfers();

  await save({
    allowedFolderTrees: {
      a2: ["/Other"]
    }
  });

  const getRaw = messenger.messages.getRaw;

  let reads = 0;

  try {

    messenger.messages.getRaw = async (...args) => {

      reads++;

      return getRaw(...args);
    };

    await assert.rejects(
      () => inspectPendingTransfer(record.id),
      /Transfer record unavailable/
    );

    assert.equal(reads, 0);

  } finally {

    messenger.messages.getRaw = getRaw;
  }

  assert.deepEqual(await listTransfers(), before);
});

test("Permission revoked during inspection prevents reconciliation", async () => {

  const pending = await copyWithoutConfirmation();

  assert.equal(pending.status, "pending");

  const before = await listTransfers();

  const getRaw = messenger.messages.getRaw;

  let revoked = false;

  try {

    messenger.messages.getRaw = async (...args) => {

      const value = await getRaw(...args);

      if (!revoked) {

        revoked = true;

        await save({
          allowedFolderTrees: {
            a2: ["/Other"]
          }
        });
      }

      return value;
    };

    await assert.rejects(
      () => reconcileTransfer(pending.transfer_id)
    );

    assert.equal(revoked, true);

  } finally {

    messenger.messages.getRaw = getRaw;
  }

  assert.deepEqual(await listTransfers(), before);

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);

  // Restoring access must permit reconciliation.

  await save({
    allowedFolderTrees: {}
  });

  const recovered = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(recovered.status, "completed");
  assert.equal(recovered.integrity_verified, true);

  assert.equal(mock.calls.copy.length, 1);
});

test("Permission revoked during final journal write prevents result disclosure", async () => {

  const pending = await copyWithoutConfirmation();

  assert.equal(pending.status, "pending");

  const set = messenger.storage.local.set;

  let revoked = false;

  try {

    messenger.storage.local.set = async patch => {

      const result = await set(patch);

      if (
        !revoked &&
        patch[JOURNAL_KEY]?.records.some(
          r => r.state === "completed"
        )
      ) {

        revoked = true;

        await save({
          allowedFolderTrees: {
            a2: ["/Other"]
          }
        });
      }

      return result;
    };

    await assert.rejects(
      () => reconcileTransfer(pending.transfer_id),
      /Transfer record unavailable/
    );

    assert.equal(revoked, true);

  } finally {

    messenger.storage.local.set = set;
  }

  // The committed transition remains valid,
  // but its result must not be disclosed.

  const stored = (await listTransfers())[0];

  assert.equal(stored.state, "completed");

  assert.equal(mock.calls.copy.length, 1);
  assert.equal(mock.calls.move.length, 0);
  assert.equal(mock.calls.delete.length, 0);

  await save({
    allowedFolderTrees: {}
  });

  const recovered = await reconcileTransfer(
    pending.transfer_id
  );

  assert.equal(recovered.status, "already_terminal");
  assert.equal(recovered.journal_state, "completed");
  assert.equal(mock.calls.copy.length, 1);
});

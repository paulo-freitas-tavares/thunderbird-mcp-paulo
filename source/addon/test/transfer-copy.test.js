/*
 * MCP for Thunderbird - Paulo Edition
 * Transactional copy executor tests.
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
  COPY.visibilityRetryDelaysMs = [2, 4, 8];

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

test("Complete verified copy preserves original and attachment", async () => {

  const before =
    await fingerprintMessage(original.id);

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(mock.calls.copy.length, 1);

  const copy = await findUniqueMessage(
    "a2", "/Archive", messageId
  );

  assert.ok(copy);
  assert.notEqual(copy.id, original.id);

  assert.equal(
    sameFingerprint(
      before,
      await fingerprintMessage(copy.id)
    ),
    true
  );

  assert.equal(
    sameFingerprint(
      before,
      await fingerprintMessage(original.id)
    ),
    true
  );

  const file =
    await messenger.messages.getAttachmentFile(
      copy.id, "1.2"
    );

  assert.deepEqual(
    Buffer.from(await file.arrayBuffer()),
    attachment
  );

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed");
});

test("Copy is durably registered before native invocation", async () => {

  const nativeCopy = messenger.messages.copy;

  let observed = false;

  messenger.messages.copy = async (...args) => {

    const stored = mock.local.get(JOURNAL_KEY);

    assert.ok(stored);
    assert.equal(stored.records.length, 1);
    assert.equal(
      stored.records[0].state,
      "copy_started"
    );

    observed = true;

    return nativeCopy(...args);
  };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(observed, true);
  assert.equal(result.status, "completed");
});

test("Pre-existing destination message prevents copying", async () => {

  mock.addMessage(
    "a2", "/Archive",
    { headerMessageId: messageId }
  );

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
  assert.deepEqual(await listTransfers(), []);
});

test("Ambiguous source prevents copying", async () => {

  mock.addMessage(
    "a1", "/Original",
    { headerMessageId: messageId }
  );

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Missing source prevents copying", async () => {

  mock.removeMessage(original.id);

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Disabled destination account prevents copying", async () => {

  await save({
    accounts: {
      a1: true,
      a2: false
    }
  });

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Unauthorised destination hierarchy prevents copying", async () => {

  await save({
    allowedFolderTrees: {
      a2: ["/Other"]
    }
  });

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Trash descendants can receive verified copies", async () => {

  request.destination.folder =
    "/Trash/Subfolder";

  await executeVerifiedCopy(request);

  assert.equal(mock.calls.copy.length, 1);
});

test("Outbox cannot receive copies", async () => {

  request.destination.folder = "/Outbox";

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Journal preparation failure prevents native copy", async () => {

  const set = messenger.storage.local.set;

  messenger.storage.local.set =
    async (patch) => {

      if (Object.hasOwn(patch, JOURNAL_KEY)) {
        throw new Error("Storage failure");
      }

      return set(patch);
    };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Failure to persist copy_started prevents native copy", async () => {

  const set = messenger.storage.local.set;

  messenger.storage.local.set =
    async (patch) => {

      const journal = patch[JOURNAL_KEY];

      if (journal?.records.some(
        r => r.state === "copy_started"
      )) {
        throw new Error("Storage failure");
      }

      return set(patch);
    };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);

  const pending = await listTransfers({
    unresolvedOnly: true
  });

  assert.equal(pending.length, 1);
  assert.equal(pending[0].state, "prepared");
});

test("Native rejection leaves an unresolved reservation", async () => {

  mock.behaviour.fail =
    op => op === "copy";

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(result.integrity_verified, false);
  assert.equal(result.mayHaveCompleted, true);
  assert.equal(mock.calls.copy.length, 1);

  const pending = await listTransfers({
    unresolvedOnly: true
  });

  assert.equal(pending.length, 1);

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Native timeout never triggers an automatic retry", async () => {

  COPY.nativeBudgetMs = 30;

  mock.behaviour.stall =
    op => op === "copy";

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(result.mayHaveCompleted, true);
  assert.equal(mock.calls.copy.length, 1);

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Copy hidden by IMAP synchronisation stays pending", async () => {

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(result.integrity_verified, false);
  assert.equal(mock.calls.copy.length, 1);

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);

  mock.behaviour.queryBlind = null;

  const found = await findUniqueMessage(
    "a2", "/Archive", messageId
  );

  assert.ok(found);
});

test("Copy performed before native rejection is not repeated", async () => {

  const nativeCopy = messenger.messages.copy;

  messenger.messages.copy = async (...args) => {

    await nativeCopy(...args);

    throw new Error("Confirmation lost");
  };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(mock.calls.copy.length, 1);

  assert.ok(await findUniqueMessage(
    "a2", "/Archive", messageId
  ));

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Corrupted destination is never marked completed", async () => {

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

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(result.integrity_verified, false);
  assert.equal(result.journal_state, "needs_review");

  assert.equal(mock.calls.copy.length, 1);
  assert.ok(mock.store.has(original.id));
});

test("Journal failure after native copy preserves uncertainty", async () => {

  const set = messenger.storage.local.set;

  messenger.storage.local.set =
    async (patch) => {

      const journal = patch[JOURNAL_KEY];

      if (journal?.records.some(
        r => r.state === "pending_verification"
      )) {
        throw new Error("Storage failure");
      }

      return set(patch);
    };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(result.mayHaveCompleted, true);
  assert.equal(mock.calls.copy.length, 1);

  const pending = await listTransfers({
    unresolvedOnly: true
  });

  assert.equal(pending[0].state, "copy_started");
});

test("Concurrent identical requests invoke native copy only once", async () => {

  const results = await Promise.allSettled([
    executeVerifiedCopy(request),
    executeVerifiedCopy(request)
  ]);

  const completed = results.filter(r =>
    r.status === "fulfilled" &&
    r.value.status === "completed"
  );

  assert.equal(completed.length, 1);
  assert.equal(mock.calls.copy.length, 1);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed");
});

test("Native copy completing after timeout is not repeated", async () => {

  COPY.nativeBudgetMs = 30;

  const nativeCopy = messenger.messages.copy;

  let finishCopy;
  let invocations = 0;

  const gate = new Promise(resolve => {
    finishCopy = resolve;
  });

  let lateOperation;

  messenger.messages.copy = (...args) => {

    invocations++;

    lateOperation = gate.then(() =>
      nativeCopy(...args)
    );

    return lateOperation;
  };

  try {

    const result =
      await executeVerifiedCopy(request);

    assert.equal(result.status, "pending");
    assert.equal(result.mayHaveCompleted, true);
    assert.equal(invocations, 1);

    assert.equal(
      await findUniqueMessage(
        "a2", "/Archive", messageId
      ),
      null
    );

    await assert.rejects(() =>
      executeVerifiedCopy(request)
    );

    assert.equal(invocations, 1);

    // Allow the original native operation to finish.

    finishCopy();

    await lateOperation;

    const found = await findUniqueMessage(
      "a2", "/Archive", messageId
    );

    assert.ok(found);

    assert.equal(
      sameFingerprint(
        await fingerprintMessage(original.id),
        await fingerprintMessage(found.id)
      ),
      true
    );

    await assert.rejects(() =>
      executeVerifiedCopy(request)
    );

    assert.equal(invocations, 1);
    assert.equal(mock.calls.copy.length, 1);

    const pending = await listTransfers({
      unresolvedOnly: true
    });

    assert.equal(pending.length, 1);

  } finally {

    finishCopy();

    if (lateOperation) {
      await lateOperation;
    }
  }
});

test("Changed source identity during preparation prevents copy", async () => {

  const getRaw = messenger.messages.getRaw;

  let changed = false;

  messenger.messages.getRaw =
    async (id, options) => {

      const file = await getRaw(id, options);

      if (!changed) {

        changed = true;

        mock.restart();
      }

      return file;
    };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Changed source contents during preparation prevent copy", async () => {

  const getRaw = messenger.messages.getRaw;

  let sourceReads = 0;

  messenger.messages.getRaw =
    async (id, options) => {

      const file = await getRaw(id, options);

      if (id !== original.id) {
        return file;
      }

      sourceReads++;

      if (sourceReads === 1) {
        return file;
      }

      const bytes = new Uint8Array(
        await file.arrayBuffer()
      );

      bytes[bytes.length - 1] ^= 1;

      return new Blob([bytes]);
    };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "failed");
});

test("Destination collision during preparation prevents copy", async () => {

  const getRaw = messenger.messages.getRaw;

  let inserted = false;

  messenger.messages.getRaw =
    async (id, options) => {

      const file = await getRaw(id, options);

      if (!inserted) {

        inserted = true;

        mock.addMessage(
          "a2",
          "/Archive",
          {
            headerMessageId: messageId,
            rawSource: raw
          }
        );
      }

      return file;
    };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "failed");
});

test("Permission revoked during preparation prevents copy", async () => {

  const getRaw = messenger.messages.getRaw;

  let revoked = false;

  messenger.messages.getRaw =
    async (id, options) => {

      const file = await getRaw(id, options);

      if (!revoked) {

        revoked = true;

        await save({
          accounts: {
            a1: true,
            a2: false
          }
        });
      }

      return file;
    };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 0);
});

test("Failure to persist completion never reports success", async () => {

  const set = messenger.storage.local.set;

  messenger.storage.local.set =
    async (patch) => {

      const journal = patch[JOURNAL_KEY];

      if (journal?.records.some(
        r => r.state === "completed"
      )) {

        throw new Error(
          "Simulated final journal failure"
        );
      }

      return set(patch);
    };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(result.status, "pending");
  assert.equal(result.mayHaveCompleted, true);
  assert.equal(mock.calls.copy.length, 1);

  const records = await listTransfers({
    unresolvedOnly: true
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "copy_verified");

  assert.ok(await findUniqueMessage(
    "a1", "/Original", messageId
  ));

  assert.ok(await findUniqueMessage(
    "a2", "/Archive", messageId
  ));

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Completed copy hidden by IMAP cannot be repeated", async () => {

  const first =
    await executeVerifiedCopy(request);

  assert.equal(first.status, "completed");
  assert.equal(mock.calls.copy.length, 1);

  // Simulate temporary loss of destination visibility.

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  assert.equal(
    await findUniqueMessage(
      "a2", "/Archive", messageId
    ),
    null
  );

  await assert.rejects(
    () => executeVerifiedCopy(request),
    /A completed transfer to this destination already exists/
  );

  assert.equal(mock.calls.copy.length, 1);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed");

  mock.behaviour.queryBlind = null;

  assert.ok(await findUniqueMessage(
    "a2", "/Archive", messageId
  ));
});

test("Completed transfer protection survives restart", async () => {

  const first =
    await executeVerifiedCopy(request);

  assert.equal(first.status, "completed");

  mock.restart();

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  await assert.rejects(
    () => executeVerifiedCopy(request),
    /A completed transfer to this destination already exists/
  );

  assert.equal(mock.calls.copy.length, 1);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed");
});

test("Previous copy from another source blocks duplicate destination", async () => {

  const first =
    await executeVerifiedCopy(request);

  assert.equal(first.status, "completed");

  mock.createFolder(
    "a1", "/AnotherOriginal"
  );

  mock.addMessage(
    "a1",
    "/AnotherOriginal",
    {
      headerMessageId: messageId,
      rawSource: raw
    }
  );

  mock.behaviour.queryBlind =
    h => h.folder.accountId === "a2";

  await assert.rejects(
    () => executeVerifiedCopy({
      ...request,
      source: {
        account: "a1",
        folder: "/AnotherOriginal"
      }
    }),
    /A completed transfer to this destination already exists/
  );

  assert.equal(mock.calls.copy.length, 1);
});

test("Completed transfer does not block a different destination", async () => {

  const first =
    await executeVerifiedCopy(request);

  assert.equal(first.status, "completed");

  mock.createFolder(
    "a2", "/AnotherArchive"
  );

  const second = await executeVerifiedCopy({
    ...request,
    destination: {
      account: "a2",
      folder: "/AnotherArchive"
    }
  });

  assert.equal(second.status, "completed");
  assert.equal(second.integrity_verified, true);

  assert.equal(mock.calls.copy.length, 2);

  const records = await listTransfers();

  assert.equal(records.length, 2);

  assert.ok(records.every(
    r => r.state === "completed"
  ));
});

test("Expired global deadline prevents native copy", async () => {

  const previous = COPY.totalBudgetMs;

  try {

    COPY.totalBudgetMs = 0;

    await assert.rejects(() =>
      executeVerifiedCopy(request)
    );

    assert.equal(mock.calls.copy.length, 0);

  } finally {

    COPY.totalBudgetMs = previous;
  }
});

test("Global deadline overrides longer preparation budget", async () => {

  const previous = COPY.totalBudgetMs;
  const getRaw = messenger.messages.getRaw;

  try {

    COPY.totalBudgetMs = 30;

    messenger.messages.getRaw = async (...args) => {

      await new Promise(resolve =>
        setTimeout(resolve, 80)
      );

      return getRaw(...args);
    };

    await assert.rejects(() =>
      executeVerifiedCopy(request)
    );

    assert.equal(mock.calls.copy.length, 0);

  } finally {

    messenger.messages.getRaw = getRaw;
    COPY.totalBudgetMs = previous;
  }
});

test("Global deadline overrides longer native copy budget", async () => {

  const previous = COPY.totalBudgetMs;
  const nativeCopy = messenger.messages.copy;

  let release;
  let lateOperation;
  let invocations = 0;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  try {

    COPY.totalBudgetMs = 100;

    messenger.messages.copy = (...args) => {

      invocations++;

      lateOperation = gate.then(() =>
        nativeCopy(...args)
      );

      return lateOperation;
    };

    const result =
      await executeVerifiedCopy(request);

    assert.equal(result.status, "pending");
    assert.equal(result.integrity_verified, false);
    assert.equal(result.mayHaveCompleted, true);
    assert.equal(invocations, 1);

    assert.equal(
      (await listTransfers({
        unresolvedOnly: true
      })).length,
      1
    );

  } finally {

    release();

    if (lateOperation) {
      await lateOperation;
    }

    messenger.messages.copy = nativeCopy;
    COPY.totalBudgetMs = previous;
  }
});

test("Verification cannot extend exhausted global deadline", async () => {

  const previous = COPY.totalBudgetMs;
  const getRaw = messenger.messages.getRaw;

  let destinationReads = 0;

  try {

    COPY.totalBudgetMs = 100;

    messenger.messages.getRaw =
      async (id, options) => {

        const h = await messenger.messages.get(id);

        if (h.folder.accountId === "a2") {

          destinationReads++;

          await new Promise(resolve =>
            setTimeout(resolve, 180)
          );
        }

        return getRaw(id, options);
      };

    const result =
      await executeVerifiedCopy(request);

    assert.equal(result.status, "pending");
    assert.equal(result.integrity_verified, false);

    assert.equal(mock.calls.copy.length, 1);
    assert.equal(destinationReads, 1);

    assert.equal(
      (await listTransfers({
        unresolvedOnly: true
      })).length,
      1
    );

  } finally {

    messenger.messages.getRaw = getRaw;
    COPY.totalBudgetMs = previous;
  }
});

test("Source identity changed during second fingerprint prevents copy", async () => {

  const getRaw = messenger.messages.getRaw;

  let reads = 0;

  messenger.messages.getRaw = async (...args) => {

    const file = await getRaw(...args);

    reads++;

    if (reads === 2) {
      mock.restart();
    }

    return file;
  };

  await assert.rejects(() =>
    executeVerifiedCopy(request)
  );

  assert.equal(reads, 2);
  assert.equal(mock.calls.copy.length, 0);

  const records = await listTransfers();

  assert.equal(records.length, 1);
  assert.equal(records[0].state, "failed");
});

test("Destination identity changed at final native guard prevents copy", async () => {

  const query = messenger.folders.query;

  let changed = false;

  messenger.folders.query = async (...args) => {

    const folders = await query(...args);

    const records = await listTransfers();

    if (records.some(r => r.state === "copy_started")) {

      return folders.map(folder => {

        if (
          folder.accountId === "a2" &&
          folder.path === "/Archive"
        ) {

          changed = true;

          return {
            ...folder,
            id: folder.id + "-replacement"
          };
        }

        return folder;
      });
    }

    return folders;
  };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(changed, true);
  assert.equal(result.status, "failed");
    assert.equal(result.journal_state, "copy_not_invoked");
    assert.equal(result.native_invoked, false);
    assert.equal(result.mayHaveCompleted, false);
  assert.equal(result.integrity_verified, false);
  assert.equal(mock.calls.copy.length, 0);

  assert.equal(
    (await listTransfers({
      unresolvedOnly: true
    })).length,
    0
  );
});

test("Destination capabilities revoked at final guard prevent copy", async () => {

  const capabilities =
    messenger.folders.getFolderCapabilities;

  let revoked = false;

  messenger.folders.getFolderCapabilities =
    async (...args) => {

      const caps = await capabilities(...args);

      const records = await listTransfers();

      if (
        records.some(
          r => r.state === "copy_started"
        )
      ) {

        revoked = true;

        return {
          ...caps,
          canAddMessages: false
        };
      }

      return caps;
    };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(revoked, true);
  assert.equal(result.status, "failed");
    assert.equal(result.journal_state, "copy_not_invoked");
    assert.equal(result.native_invoked, false);
    assert.equal(result.mayHaveCompleted, false);
  assert.equal(result.integrity_verified, false);
  assert.equal(mock.calls.copy.length, 0);
});

test("Destination collision introduced after copy_started prevents native copy", async () => {

  const set = messenger.storage.local.set;

  let injected = false;

  messenger.storage.local.set =
    async (patch) => {

      const result = await set(patch);

      if (
        !injected &&
        patch[JOURNAL_KEY]?.records.some(
          r => r.state === "copy_started"
        )
      ) {

        injected = true;

        mock.addMessage(
          "a2",
          "/Archive",
          {
            headerMessageId: messageId,
            rawSource: raw
          }
        );
      }

      return result;
    };

  const result =
    await executeVerifiedCopy(request);

  assert.equal(injected, true);
  assert.equal(result.status, "failed");
    assert.equal(result.journal_state, "copy_not_invoked");
    assert.equal(result.native_invoked, false);
    assert.equal(result.mayHaveCompleted, false);
  assert.equal(result.integrity_verified, false);
  assert.equal(mock.calls.copy.length, 0);

  assert.ok(await findUniqueMessage(
    "a2", "/Archive", messageId
  ));
});

test("Expired final guard cannot invoke a late native copy", async () => {

  const capabilities =
    messenger.folders.getFolderCapabilities;

  const {
    nativeTransferPending
  } = await import(
    "../src/transfer-native.js"
  );

  COPY.nativeBudgetMs = 100;

  let release;
  let entered = false;
  let finished;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  const completion = new Promise(resolve => {
    finished = resolve;
  });

  messenger.folders.getFolderCapabilities =
    async (...args) => {

      const caps = await capabilities(...args);

      const records = await listTransfers();

      if (
        records.some(
          r => r.state === "copy_started"
        )
      ) {

        entered = true;

        await gate;

        finished();
      }

      return caps;
    };

  const copying = executeVerifiedCopy(request);

  try {

    const result = await copying;

    assert.equal(result.status, "failed");
    assert.equal(result.journal_state, "copy_not_invoked");
    assert.equal(result.native_invoked, false);
    assert.equal(result.mayHaveCompleted, false);
    assert.equal(result.integrity_verified, false);

    assert.equal(
      entered,
      true,
      "Final guard must have been entered"
    );

    assert.equal(mock.calls.copy.length, 0);

    assert.equal(
      nativeTransferPending(result.transfer_id),
      true
    );

    release();

    await completion;

    // Allow the tracked guard to settle.

    await new Promise(resolve =>
      setImmediate(resolve)
    );

    assert.equal(
      nativeTransferPending(result.transfer_id),
      false
    );

    assert.equal(mock.calls.copy.length, 0);

    assert.equal(
      (await listTransfers({
        unresolvedOnly: true
      })).length,
      0
    );

  } finally {

    release();

    messenger.folders.getFolderCapabilities =
      capabilities;
  }
});

test("Failure to persist non-invocation preserves uncertainty", async () => {

  const set = messenger.storage.local.set;
  const capabilities =
    messenger.folders.getFolderCapabilities;

  try {

    messenger.folders.getFolderCapabilities =
      async (...args) => {

        const caps = await capabilities(...args);

        const records = await listTransfers();

        if (
          records.some(
            r => r.state === "copy_started"
          )
        ) {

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

    const result =
      await executeVerifiedCopy(request);

    assert.equal(result.status, "pending");
    assert.equal(result.integrity_verified, false);
    assert.equal(result.mayHaveCompleted, true);

    assert.equal(
      result.reason,
      "non_invocation_journal_uncertain"
    );

    assert.equal(mock.calls.copy.length, 0);

    const records = await listTransfers({
      unresolvedOnly: true
    });

    assert.equal(records.length, 1);
    assert.equal(records[0].state, "copy_started");

  } finally {

    messenger.storage.local.set = set;

    messenger.folders.getFolderCapabilities =
      capabilities;
  }
});

test("Synchronous native exception is not proof of non-invocation", async () => {

  const nativeCopy = messenger.messages.copy;

  let invocations = 0;

  try {

    messenger.messages.copy = () => {

      invocations++;

      throw new Error(
        "Simulated synchronous native exception"
      );
    };

    const result =
      await executeVerifiedCopy(request);

    assert.equal(invocations, 1);

    assert.equal(result.status, "pending");
    assert.equal(result.integrity_verified, false);
    assert.equal(result.mayHaveCompleted, true);

    assert.equal(
      result.journal_state,
      "pending_verification"
    );

    const records = await listTransfers({
      unresolvedOnly: true
    });

    assert.equal(records.length, 1);

    assert.equal(
      records[0].state,
      "pending_verification"
    );

  } finally {

    messenger.messages.copy = nativeCopy;
  }
});

// Count real destination queries after acknowledgement, not mock predicate
// evaluations (the mock evaluates visibility even for unrelated folders).
function hideAfterCopy(shouldHide) {
  const copy = messenger.messages.copy;
  const query = messenger.messages.query;
  let acknowledged = false;
  let reads = 0;
  messenger.messages.copy = async (...args) => {
    const result = await copy(...args);
    acknowledged = true;
    return result;
  };
  messenger.messages.query = async q => {
    if (!acknowledged || q.accountId !== "a2") return query(q);
    reads++;
    mock.behaviour.queryBlind = h => h.folder.accountId === "a2" && shouldHide(reads);
    try { return await query(q); }
    finally { mock.behaviour.queryBlind = null; }
  };
  return () => reads;
}

test("Acknowledged copy becomes visible after two read-only rechecks", async () => {
  const reads = hideAfterCopy(n => n <= 2);
  const result = await executeVerifiedCopy(request);
  assert.equal(result.status, "completed");
  assert.equal(result.integrity_verified, true);
  assert.equal(reads(), 4); // two absent, then lookup and identity recheck
  assert.equal(mock.calls.copy.length, 1);
  assert.equal((await listTransfers()).length, 1);
});

test("Visibility retries stop at configured limit without repeating copy", async () => {
  const reads = hideAfterCopy(() => true);
  const result = await executeVerifiedCopy(request);
  assert.equal(result.status, "pending");
  assert.equal(result.reason, "destination_not_found");
  assert.equal(reads(), 4);
  assert.equal(mock.calls.copy.length, 1);
  assert.equal((await listTransfers({unresolvedOnly:true})).length, 1);
});

test("Visibility retries respect remaining transfer deadline", async () => {
  const previous = COPY.totalBudgetMs;
  COPY.totalBudgetMs = 1000;
  COPY.visibilityRetryDelaysMs = [2000];
  const reads = hideAfterCopy(() => true);
  try {
    const result = await executeVerifiedCopy(request);
    assert.equal(result.status, "pending");
    assert.equal(reads(), 1);
    assert.equal(mock.calls.copy.length, 1);
  } finally { COPY.totalBudgetMs = previous; }
});

test("Permission revoked during visibility wait prevents further inspection", async () => {
  COPY.visibilityRetryDelaysMs = [50, 100];
  let revoked;
  const reads = hideAfterCopy(n => {
    if (n === 1 && !revoked) {
      revoked = new Promise((resolve, reject) => setTimeout(() => {
        save({accounts:{a1:true,a2:false}}).then(resolve, reject);
      }, 5));
    }
    return true;
  });
  const result = await executeVerifiedCopy(request);
  await revoked;
  assert.equal(result.status, "pending");
  assert.equal(reads(), 1);
  assert.equal(mock.calls.copy.length, 1);
});

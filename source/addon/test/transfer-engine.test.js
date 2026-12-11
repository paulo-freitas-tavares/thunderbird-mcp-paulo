/*
 * MCP for Thunderbird - Paulo Edition
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  inspectTransfer,
  classifyInspection
} from "../src/transfer-engine.js";

import {
  fingerprintBytes
} from "../src/transfer-integrity.js";

const raw = Buffer.from(
  "From: sender@example.invalid\r\n" +
  "To: receiver@example.invalid\r\n" +
  "Message-ID: <test@example.invalid>\r\n" +
  "Subject: Historical message\r\n" +
  "\r\n" +
  "Original message contents.\r\n"
);

const source = {
  account: "account1",
  folder: "/Original"
};

const destination = {
  account: "account2",
  folder: "/Archive"
};

let settings;
let messages;
let record;
let writes;
let reads;

function header(id, endpoint) {

  return {
    id,
    headerMessageId: "test@example.invalid",
    folder: {
      accountId: endpoint.account,
      path: endpoint.folder
    }
  };
}

beforeEach(async () => {

  writes = 0;
  reads = 0;

  settings = {
    instance: "a".repeat(32),
    accounts: {
      account1: true,
      account2: true
    },
    groups: {
      read: true,
      organise: true
    },
    paused: false,
    excludedFolders: [],
    knownFolders: {},
    allowedFolderTrees: {}
  };

  messages = [
    { header: header(1, source), raw },
    { header: header(2, destination), raw }
  ];

  record = {
    id: "test-transfer",
    operation: "copy",
    message_id: "test@example.invalid",
    source,
    destination,
    state: "pending_verification",
    fingerprint: await fingerprintBytes(raw)
  };

  const folders = [
    {
      id: "folder1",
      accountId: source.account,
      path: source.folder
    },
    {
      id: "folder2",
      accountId: destination.account,
      path: destination.folder
    }
  ];

  function forbiddenWrite() {
    writes++;
    throw new Error("Unexpected write operation");
  }

  globalThis.messenger = {

    storage: {
      local: {
        async get(key) {
          return {
            [key]: structuredClone(settings)
          };
        },

        async set() {
          forbiddenWrite();
        }
      }
    },

    folders: {

      async query(q) {

        return folders.filter(f =>
          f.accountId === q.accountId &&
          f.path === q.path
        );
      }
    },

    messages: {

      async query(q) {

        const folder = folders.find(
          f => f.id === q.folderId
        );

        return {
          id: null,
          messages: messages
            .map(m => m.header)
            .filter(h =>
              h.folder.accountId === q.accountId &&
              h.folder.path === folder?.path &&
              h.headerMessageId === q.headerMessageId
            )
        };
      },

      async getRaw(id, options) {

        reads++;

        assert.equal(options.data_format, "File");
        assert.equal(options.decrypt, false);

        const m = messages.find(
          m => m.header.id === id
        );

        if (!m) throw new Error("Missing message");

        return new Blob([m.raw]);
      },

      copy: forbiddenWrite,
      move: forbiddenWrite,
      delete: forbiddenWrite,
      update: forbiddenWrite
    }
  };
});

test("Both endpoints have verified contents", async () => {

  const result = await inspectTransfer(record);

  assert.equal(result.source.state, "verified");
  assert.equal(result.destination.state, "verified");
  assert.equal(result.assessment, "both_verified");
  assert.equal(writes, 0);
});

test("Missing destination is not confirmed as copied", async () => {

  messages = messages.filter(
    m => m.header.id !== 2
  );

  const result = await inspectTransfer(record);

  assert.equal(result.source.state, "verified");
  assert.equal(result.destination.state, "not_found");
  assert.equal(result.assessment, "destination_not_found");
  assert.equal(writes, 0);
});

test("Missing source is reported without assuming deletion", async () => {

  messages = messages.filter(
    m => m.header.id !== 1
  );

  const result = await inspectTransfer(record);

  assert.equal(result.source.state, "not_found");
  assert.equal(result.destination.state, "verified");
  assert.equal(result.assessment, "source_not_found");
  assert.equal(writes, 0);
});

test("Both messages missing is reported separately", async () => {

  messages = [];

  const result = await inspectTransfer(record);

  assert.equal(result.assessment, "neither_found");
  assert.equal(writes, 0);
});

test("Corrupted destination is detected", async () => {

  messages[1].raw = Buffer.from(raw);
  messages[1].raw[messages[1].raw.length - 1] ^= 1;

  const result = await inspectTransfer(record);

  assert.equal(result.source.state, "verified");
  assert.equal(result.destination.state, "different");
  assert.equal(result.assessment, "content_mismatch");
  assert.equal(writes, 0);
});

test("Changed source is detected", async () => {

  messages[0].raw = Buffer.concat([
    raw,
    Buffer.from("Additional contents")
  ]);

  const result = await inspectTransfer(record);

  assert.equal(result.source.state, "different");
  assert.equal(result.assessment, "content_mismatch");
  assert.equal(writes, 0);
});

test("Duplicate destination Message-ID is inconclusive", async () => {

  messages.push({
    header: header(3, destination),
    raw
  });

  const result = await inspectTransfer(record);

  assert.equal(result.destination.state, "unknown");
  assert.equal(result.assessment, "inconclusive");
  assert.equal(writes, 0);
});

test("Duplicate source Message-ID is inconclusive", async () => {

  messages.push({
    header: header(3, source),
    raw
  });

  const result = await inspectTransfer(record);

  assert.equal(result.source.state, "unknown");
  assert.equal(result.assessment, "inconclusive");
  assert.equal(writes, 0);
});

test("Raw read failure does not establish absence", async () => {

  const getRaw = messenger.messages.getRaw;

  messenger.messages.getRaw = async (id, options) => {

    if (id === 2) {
      throw new Error("Simulated IMAP read failure");
    }

    return getRaw(id, options);
  };

  const result = await inspectTransfer(record);

  assert.equal(result.destination.state, "unknown");
  assert.equal(result.assessment, "inconclusive");
  assert.equal(writes, 0);
});

test("Changed numeric identity invalidates verification", async () => {

  const getRaw = messenger.messages.getRaw;

  messenger.messages.getRaw = async (id, options) => {

    const result = await getRaw(id, options);

    if (id === 2) {
      messages[1].header.id = 99;
    }

    return result;
  };

  const result = await inspectTransfer(record);

  assert.equal(result.destination.state, "unknown");
  assert.equal(result.assessment, "inconclusive");
  assert.equal(writes, 0);
});

test("Disabled destination account prevents inspection", async () => {

  settings.accounts.account2 = false;

  await assert.rejects(() =>
    inspectTransfer(record)
  );

  assert.equal(reads, 0);
  assert.equal(writes, 0);
});

test("Restricted destination prevents inspection", async () => {

  settings.allowedFolderTrees = {
    account2: ["/Other"]
  };

  await assert.rejects(() =>
    inspectTransfer(record)
  );

  assert.equal(reads, 0);
  assert.equal(writes, 0);
});

test("Paused organisation prevents inspection", async () => {

  settings.paused = true;

  await assert.rejects(() =>
    inspectTransfer(record)
  );

  assert.equal(reads, 0);
  assert.equal(writes, 0);
});

test("Revoked permission interrupts inspection", async () => {

  const getRaw = messenger.messages.getRaw;

  messenger.messages.getRaw = async (id, options) => {

    const result = await getRaw(id, options);

    settings.accounts.account2 = false;

    return result;
  };

  await assert.rejects(() =>
    inspectTransfer(record)
  );

  assert.equal(reads, 1);
  assert.equal(writes, 0);
});

test("Inspection does not modify the journal record", async () => {

  const before = structuredClone(record);

  await inspectTransfer(record);

  assert.deepEqual(record, before);
  assert.equal(writes, 0);
});

test("Unknown state takes precedence over apparent absence", () => {

  assert.equal(
    classifyInspection(
      { state: "unknown" },
      { state: "not_found" }
    ),
    "inconclusive"
  );
});

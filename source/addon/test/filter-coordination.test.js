/*
 * MCP for Thunderbird - Paulo Edition
 * Filter execution coordination tests.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  install,
  fetchFrom
} from "./mocks/messenger.js";

import { HANDLERS } from "../src/rpc.js";
import { save } from "../src/settings.js";

import {
  prepareTransfer
} from "../src/transfer-journal.js";

import {
  withTransferLock
} from "../src/transfer-lock.js";

import {
  nativeOrganisationPending
} from "../src/transfer-native.js";

import "../src/handlers/filters.js";

let calls;
let actions;

const account = "a1";
const folder = "/Source";
const name = "Coordination test";

beforeEach(async () => {

  install({
    accounts: [{
      id: account,
      name: "Test",
      type: "none",
      folders: [
        "/Source",
        "/Destination",
        "/Unrelated"
      ]
    }]
  });

  globalThis.fetch = fetchFrom({});

  await save({
    accounts: { a1: true },

    groups: {
      read: true,
      organise: true
    },

    excludedFolders: [],
    knownFolders: {},
    allowedFolderTrees: {},
    paused: false
  });

  calls = [];

  actions = [{
    type: 1,
    destination: {
      account,
      path: "/Destination"
    }
  }];

  messenger.pauloFilters = {

    preview: async () => ({
      executable: true,
      actions: structuredClone(actions),
      matched: 1
    }),

    run: async (...args) => {

      calls.push(args);

      return { success: true };
    }
  };
});

async function preview() {

  const r = await HANDLERS.filter_run_preview({
    account,
    folder,
    name
  });

  assert.equal(
    typeof r.preview_id,
    "string"
  );

  return r.preview_id;
}

function run(id) {

  return HANDLERS.filter_run({
    account,
    preview_id: id,
    confirm: true
  });
}

async function reserve(path) {

  return prepareTransfer({
    operation: "copy",
    message_id: "filter-reservation@example.invalid",

    source: {
      account,
      folder: path
    },

    destination: {
      account: "hidden",
      folder: "/Archive"
    },

    fingerprint: {
      version: 1,
      algorithm: "SHA-256",
      bytes: 100,
      digest: "b".repeat(64)
    }
  });
}

test("Filter execution refuses a reserved source", async () => {

  const id = await preview();

  await reserve("/Source");

  await assert.rejects(
    run(id),
    { code: "refused" }
  );

  assert.equal(calls.length, 0);
});

test("Filter execution refuses a reserved destination hierarchy", async () => {

  const id = await preview();

  await reserve("/Destination/1998");

  await assert.rejects(
    run(id),
    { code: "refused" }
  );

  assert.equal(calls.length, 0);
});

test("Filter execution permits unrelated reservations", async () => {

  const id = await preview();

  await reserve("/Unrelated");

  const r = await run(id);

  assert.equal(r.success, true);
  assert.equal(calls.length, 1);
});

test("Filter execution refuses active transfer", async () => {

  const id = await preview();

  await withTransferLock(async () => {

    await assert.rejects(
      run(id),
      { code: "refused" }
    );
  });

  assert.equal(calls.length, 0);
});

test("Native filter execution excludes concurrent transfers", async () => {

  const id = await preview();

  const original = messenger.pauloFilters.run;

  messenger.pauloFilters.run = async (...args) => {

    assert.equal(nativeOrganisationPending(), 1);

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Transfer entered during filter run");
      })
    );

    return original(...args);
  };

  const result = await run(id);

  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
  assert.equal(nativeOrganisationPending(), 0);
});

test("Filter reservation refusal consumes its confirmation token", async () => {

  const id = await preview();

  const record = await reserve("/Source");

  await assert.rejects(
    run(id),
    { code: "refused" }
  );

  const { transitionTransfer } =
    await import("../src/transfer-journal.js");

  await transitionTransfer(
    record.id, "prepared", "failed"
  );

  await assert.rejects(
    run(id),
    { code: "refused" }
  );

  assert.equal(calls.length, 0);

  const fresh = await preview();

  const result = await run(fresh);

  assert.equal(result.success, true);
  assert.equal(calls.length, 1);
});

test("all filter modification handlers share the organisation lock", async () => {
  await withTransferLock(async () => {
    for (const name of ["filter_create", "filter_update", "filter_add_sender", "filter_enable", "filter_delete"]) {
      await assert.rejects(HANDLERS[name]({ account }), { code: "refused" });
    }
  });
  assert.equal(calls.length, 0);
});

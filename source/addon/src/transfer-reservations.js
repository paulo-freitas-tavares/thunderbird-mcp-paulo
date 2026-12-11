/*
 * MCP for Thunderbird - Paulo Edition
 * Persistent resource reservation checks.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { listTransfers } from "./transfer-journal.js";
import { fail } from "./errors.js";
import { assertDeletionUnreserved } from "./folder-deletion-journal.js";

const REFUSAL =
  "Cannot safely perform this operation. Review pending transfers before retrying.";

function validText(value) {

  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 8192 &&
    !/[\x00-\x1f\x7f]/.test(value);
}

// Conservative comparison for reservation purposes only.
// Never use this normalisation to resolve a physical folder.

function normalPath(path) {

  if (!validText(path)) {
    fail("invalid_argument", "Invalid reservation folder.");
  }

  return (
    "/" + path.replace(/^\/+|\/+$/g, "")
  ).toLowerCase();
}

function endpoint(value) {

  if (!value || !validText(value.account)) {
    fail("invalid_argument", "Invalid reservation account.");
  }

  return {
    account: value.account,
    folder: normalPath(value.folder)
  };
}

function within(path, root) {

  return root === "/" ||
    path === root ||
    path.startsWith(root + "/");
}

function sameFolder(a, b) {

  return a.account === b.account &&
    a.folder === b.folder;
}

function overlappingTrees(a, b) {

  return a.account === b.account &&
    (
      within(a.folder, b.folder) ||
      within(b.folder, a.folder)
    );
}

async function unresolvedRecords() {

  try {

    return await listTransfers({
      unresolvedOnly: true
    });

  } catch {

    // A missing or unreadable safety check
    // must never authorise a write.

    fail("refused", REFUSAL);
  }
}

// Check one Message-ID at one or more endpoints.
// Both ends of every unresolved transfer are reserved.

export async function assertMessageUnreserved(
  messageId,
  locations
) {

  if (
    !validText(messageId) ||
    !Array.isArray(locations) ||
    locations.length === 0
  ) {
    fail("invalid_argument", "Invalid message reservation.");
  }

  const requested = locations.map(endpoint);

  await assertDeletionUnreserved(requested);
  const records = await unresolvedRecords();

  for (const record of records) {

    if (record.message_id !== messageId) continue;

    const reserved = [
      endpoint(record.source),
      endpoint(record.destination),
      ...(record.retention ? [endpoint(record.retention)] : [])
    ];

    if (requested.some(a =>
      reserved.some(b => sameFolder(a, b))
    )) {
      fail("refused", REFUSAL);
    }
  }
}

// Check a folder hierarchy, including ancestors
// and descendants of reserved endpoints.

export async function assertHierarchyUnreserved(
  locations
) {

  if (
    !Array.isArray(locations) ||
    locations.length === 0
  ) {
    fail("invalid_argument", "Invalid hierarchy reservation.");
  }

  const requested = locations.map(endpoint);

  await assertDeletionUnreserved(requested);
  const records = await unresolvedRecords();

  for (const record of records) {

    const reserved = [
      endpoint(record.source),
      endpoint(record.destination),
      ...(record.retention ? [endpoint(record.retention)] : [])
    ];

    if (requested.some(a =>
      reserved.some(b => overlappingTrees(a, b))
    )) {
      fail("refused", REFUSAL);
    }
  }
}

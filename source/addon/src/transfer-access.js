/*
 * MCP for Thunderbird - Paulo Edition
 * Access control for persistent transfer records.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { load } from "./settings.js";

import {
  assertAccountEnabled,
  assertFolderAllowed
} from "./policy.js";

import {
  listTransfers
} from "./transfer-journal.js";

export function assertTransferAccess(
  record,
  settings
) {

  if (
    !settings ||
    settings.paused ||
    !settings.groups?.organise
  ) {

    throw new Error(
      "Transfer journal access is disabled."
    );
  }

  if (
    !record?.source ||
    !record?.destination
  ) {

    throw new Error(
      "Invalid transfer record."
    );
  }

  for (const endpoint of [
    record.source,
    record.destination,
    ...(record.retention ? [record.retention] : [])
  ]) {

    assertAccountEnabled(
      endpoint.account,
      settings
    );

    assertFolderAllowed(
      endpoint.account,
      endpoint.folder,
      settings
    );
  }
}

export function transferAccessible(
  record,
  settings
) {

  try {

    assertTransferAccess(
      record,
      settings
    );

    return true;

  } catch {

    return false;
  }
}

export async function listAccessibleTransfers({
  unresolvedOnly = false
} = {}) {

  const records = await listTransfers({
    unresolvedOnly
  });

  // Load current permissions after reading
  // the journal, before returning any record.

  const settings = await load();

  if (
    settings.paused ||
    !settings.groups?.organise
  ) {

    throw new Error(
      "Transfer journal access is disabled."
    );
  }

  return records.filter(record =>
    transferAccessible(
      record,
      settings
    )
  );
}

export async function getAccessibleTransfer(id) {

  if (
    typeof id !== "string" ||
    id.length === 0
  ) {

    throw new Error(
      "Invalid transfer identifier."
    );
  }

  const records =
    await listAccessibleTransfers();

  const record = records.find(
    r => r.id === id
  );

  // Deliberately indistinguishable responses
  // for nonexistent and protected records.

  if (!record) {

    throw new Error(
      "Transfer record unavailable."
    );
  }

  return record;
}

export async function accessibleConflictIds(ids) {

  if (
    !Array.isArray(ids) ||
    !ids.every(id =>
      typeof id === "string" &&
      id.length > 0
    )
  ) {

    throw new Error(
      "Invalid transfer identifiers."
    );
  }

  const requested = new Set(ids);

  const records =
    await listAccessibleTransfers();

  return records
    .filter(record =>
      requested.has(record.id)
    )
    .map(record => record.id);
}

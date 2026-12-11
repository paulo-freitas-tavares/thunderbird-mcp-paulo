/*
 * MCP for Thunderbird - Paulo Edition
 * Transfer inspection and reconciliation engine.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
  fingerprintMessage,
  sameFingerprint
} from "./transfer-integrity.js";

import {
  findUniqueMessage
} from "./ids.js";

import {
  assertAccountEnabled,
  assertFolderAllowed
} from "./policy.js";

import { load } from "./settings.js";

import {
  call,
  newRun,
  TIMEOUT
} from "./handlers/read.js";

export const TRANSFER = Object.freeze({
  inspectionBudgetMs: 45000
});

// Check current permissions before accessing
// either endpoint.

async function authorise(record) {

  const settings = await load();

  if (
    settings.paused ||
    !settings.groups?.organise
  ) {
    throw new Error(
      "Transfer organisation is disabled."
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

function sameIdentity(header, endpoint, messageId) {

  return Boolean(
    header &&
    Number.isSafeInteger(header.id) &&
    header.id > 0 &&
    header.headerMessageId === messageId &&
    header.folder?.accountId === endpoint.account &&
    header.folder?.path === endpoint.folder
  );
}

async function locate(run, endpoint, messageId) {

  return call(run, () =>
    findUniqueMessage(
      endpoint.account,
      endpoint.folder,
      messageId
    )
  );
}

// Absence means not found in Thunderbird's
// current view, not proven absence on the server.

async function inspectEndpoint(
  run, record, endpoint
) {

  try {

    await authorise(record);

    const header = await locate(
      run,
      endpoint,
      record.message_id
    );

    if (header === TIMEOUT) {
      return {
        state: "unknown",
        reason: "lookup_timeout"
      };
    }

    if (header === null) {
      return {
        state: "not_found"
      };
    }

    if (!sameIdentity(
      header,
      endpoint,
      record.message_id
    )) {
      return {
        state: "unknown",
        reason: "identity_mismatch"
      };
    }

    // Keep an immutable numeric identity.
    // The returned header object may be mutable.

    const originalId = header.id;

    await authorise(record);

    const fingerprint = await call(
      run,
      () => fingerprintMessage(originalId)
    );

    if (fingerprint === TIMEOUT) {
      return {
        state: "unknown",
        reason: "fingerprint_timeout"
      };
    }

    // Recheck identity after reading the message.
    // Do not trust a stale numeric message ID.

    await authorise(record);

    const after = await locate(
      run,
      endpoint,
      record.message_id
    );

    if (
      after === TIMEOUT ||
      !sameIdentity(
        after,
        endpoint,
        record.message_id
      ) ||
      after.id !== originalId
    ) {
      return {
        state: "unknown",
        reason: "identity_changed"
      };
    }

    return {
      state: sameFingerprint(
        record.fingerprint,
        fingerprint
      ) ? "verified" : "different"
    };

  } catch {

    return {
      state: "unknown",
      reason: "inspection_refused_or_failed"
    };
  }
}

export function classifyInspection(
  source, destination
) {

  if (
    source.state === "unknown" ||
    destination.state === "unknown"
  ) {
    return "inconclusive";
  }

  if (
    source.state === "different" ||
    destination.state === "different"
  ) {
    return "content_mismatch";
  }

  if (
    source.state === "verified" &&
    destination.state === "verified"
  ) {
    return "both_verified";
  }

  if (
    source.state === "verified" &&
    destination.state === "not_found"
  ) {
    return "destination_not_found";
  }

  if (
    source.state === "not_found" &&
    destination.state === "verified"
  ) {
    return "source_not_found";
  }

  if (
    source.state === "not_found" &&
    destination.state === "not_found"
  ) {
    return "neither_found";
  }

  return "inconclusive";
}

// Read-only inspection.
// Never copies, moves or deletes a message.
// Never advances a journal state automatically.

export async function inspectTransfer(
  record,
  { deadline = Infinity } = {}
) {

  await authorise(record);

  const run = newRun(
    TRANSFER.inspectionBudgetMs
  );

  run.deadline = Math.min(
    run.deadline,
    deadline
  );

  const source = await inspectEndpoint(
    run, record, record.source
  );

  const destination = await inspectEndpoint(
    run, record, record.destination
  );

  const retention = record.retention
    ? await inspectEndpoint(run, record, record.retention)
    : null;

  await authorise(record);

  return {
    ...(retention ? { retention } : {}),
    transfer_id: record.id,
    journal_state: record.state,
    source,
    destination,
    assessment: classifyInspection(
      source,
      destination
    ),
    inspected_at: new Date().toISOString()
  };
}

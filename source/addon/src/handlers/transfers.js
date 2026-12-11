/*
 * MCP for Thunderbird - Paulo Edition
 * Transaction journal MCP handlers.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { HANDLERS } from "../rpc.js";
import { fail } from "../errors.js";

import {
  listAccessibleTransfers
} from "../transfer-access.js";

import {
  inspectPendingTransfer,
  reconcileTransfer
} from "../transfer-reconcile.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function validateArgs(args, allowed) {

  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args)
  ) {
    fail("invalid_argument", "Invalid transfer arguments.");
  }

  for (const key of Object.keys(args)) {

    if (!allowed.includes(key)) {

      fail(
        "invalid_argument",
        "Unsupported transfer argument."
      );
    }
  }
}

function transferId(args) {

  validateArgs(args, ["transfer_id"]);

  const id = args.transfer_id;

  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
  ) {

    fail(
      "invalid_argument",
      "transfer_id must be a valid UUID."
    );
  }

  return id;
}

function summarise(record) {

  return {
    transfer_id: record.id,
    operation: record.operation,
    message_id: record.message_id,
    source: record.source,
    destination: record.destination,
    ...(record.retention ? { retention: record.retention } : {}),
    journal_state: record.state,
    native_outcome:
      record.native_outcome ?? "unknown",
    created_at: record.created_at,
    updated_at: record.updated_at
  };
}

async function mailTransferList(args = {}) {

  validateArgs(args, [
    "unresolved_only",
    "limit",
    "offset"
  ]);

  const {
    unresolved_only = true,
    limit = DEFAULT_LIMIT,
    offset = 0
  } = args;

  if (typeof unresolved_only !== "boolean") {

    fail(
      "invalid_argument",
      "unresolved_only must be a boolean."
    );
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_LIMIT
  ) {

    fail(
      "invalid_argument",
      "limit must be an integer between 1 and 100."
    );
  }

  if (
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {

    fail(
      "invalid_argument",
      "offset must be a nonnegative integer."
    );
  }

  let records;

  try {

    records = await listAccessibleTransfers({
      unresolvedOnly: unresolved_only
    });

  } catch {

    fail(
      "refused",
      "Transfer journal unavailable."
    );
  }

  // Pagination applies exclusively to authorised
  // records, never to the unrestricted journal.

  const transfers = records
    .slice(offset, offset + limit)
    .map(summarise);

  const hasMore =
    offset + transfers.length < records.length;

  return {
    transfers,
    unresolved_only,
    total: records.length,
    offset,
    limit,
    has_more: hasMore,
    next_offset: hasMore
      ? offset + transfers.length
      : null
  };
}

async function mailTransferInspect(args = {}) {

  const id = transferId(args);

  try {

    return await inspectPendingTransfer(id);

  } catch {

    fail(
      "refused",
      "Transfer inspection unavailable."
    );
  }
}

async function mailTransferReconcile(args = {}) {

  const id = transferId(args);

  try {

    return await reconcileTransfer(id);

  } catch {

    fail(
      "refused",
      "Transfer reconciliation unavailable. Consult the journal before retrying."
    );
  }
}

HANDLERS.mail_transfer_list = mailTransferList;
HANDLERS.mail_transfer_inspect = mailTransferInspect;
HANDLERS.mail_transfer_reconcile = mailTransferReconcile;

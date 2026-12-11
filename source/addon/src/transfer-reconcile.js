import { nativeTransferPending } from "./transfer-native.js";

import { withTransferLock } from "./transfer-lock.js";

/*
 * MCP for Thunderbird - Paulo Edition
 * Persistent transfer reconciliation.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
  transitionTransfer
} from "./transfer-journal.js";

import {
  getAccessibleTransfer
} from "./transfer-access.js";

import {
  inspectTransfer
} from "./transfer-engine.js";

import { retirementVerified } from "./transfer-copy.js";

const active = new Set();

function result(record, status, extra = {}) {

  return {
    transfer_id: record.id,
    operation: record.operation,
    journal_state: record.state,
    native_outcome:
      record.native_outcome ?? "unknown",
    status,
    ...extra
  };
}

async function findRecord(id) {

  return getAccessibleTransfer(id);
}

// Reconciliation never invokes native copy,
// move, delete or message modification.
//
// Only journal states may be changed.

async function reconcileTransferUnlocked(id) {

  if (
    typeof id !== "string" ||
    id.length === 0
  ) {
    throw new Error(
      "Invalid transfer identifier."
    );
  }

  if (active.has(id)) {
    throw new Error(
      "Transfer reconciliation already running."
    );
  }

  active.add(id);

  try {

    let record = await findRecord(id);

    if (
      record.state === "completed" ||
      record.state === "failed" ||
      record.state === "copy_not_invoked"
    ) {

      return result(
        record,
        "already_terminal",
        {
          inspection_performed: false
        }
      );
    }

    if (nativeTransferPending(record.id)) {

      return {
        transfer_id: record.id,
        operation: record.operation,
        journal_state: record.state,
        native_outcome:
          record.native_outcome ?? "unknown",
        status: "pending",
        reason: "native_operation_running",
        integrity_verified: false,
        inspection_performed: false,
        mayHaveCompleted: true
      };
    }

    const inspection = await inspectTransfer(record);

    await getAccessibleTransfer(record.id);

    // Only positive verification of both retained and destination messages
    // can resolve a retirement. Never replay any native operation.
    if (record.operation === "move" && record.retention &&
        ["removal_started", "removal_uncertain", "removal_verified"].includes(record.state) &&
        retirementVerified(inspection)) {
      if (record.state !== "removal_verified") {
        await getAccessibleTransfer(record.id);
        record = await transitionTransfer(record.id, record.state, "removal_verified");
      }
      await getAccessibleTransfer(record.id);
      record = await transitionTransfer(record.id, "removal_verified", "completed");
      return result(record, "completed", {inspection, integrity_verified: true,
        source_retained_at_inspection: true, source_absent_in_thunderbird_view: true});
    }

    // All move records require a separate
    // reconciliation policy.

    if (record.operation !== "copy") {

      return result(
        record,
        "manual_review",
        {
          inspection,
          integrity_verified: false
        }
      );
    }

    // A prepared record is not proof that
    // a native copy was ever requested.

    if (record.state === "prepared") {

      return result(
        record,
        "manual_review",
        {
          inspection,
          integrity_verified: false
        }
      );
    }

    const recoverable = [
      "copy_started",
      "pending_verification",
      "needs_review",
      "copy_verified"
    ];

    if (!recoverable.includes(record.state)) {

      return result(
        record,
        "manual_review",
        {
          inspection,
          integrity_verified: false
        }
      );
    }

    if (
      inspection.assessment !==
        "both_verified"
    ) {

      if (
        inspection.assessment ===
          "content_mismatch" &&
        record.state !== "needs_review"
      ) {

        await getAccessibleTransfer(record.id);

        record = await transitionTransfer(
          record.id,
          record.state,
          "needs_review"
        );
      }

      return result(
        record,
        "pending",
        {
          inspection,
          integrity_verified: false,
          mayHaveCompleted: true
        }
      );
    }

    // Both endpoints match the original
    // cryptographic fingerprint.

    if (record.state === "needs_review") {

      await getAccessibleTransfer(record.id);

      record = await transitionTransfer(
        record.id,
        "needs_review",
        "pending_verification"
      );
    }

    if (
      record.state === "copy_started" ||
      record.state === "pending_verification"
    ) {

      await getAccessibleTransfer(record.id);

      record = await transitionTransfer(
        record.id,
        record.state,
        "copy_verified"
      );
    }

    if (record.state === "copy_verified") {

      await getAccessibleTransfer(record.id);

      record = await transitionTransfer(
        record.id,
        "copy_verified",
        "completed"
      );
    }

    return result(
      record,
      "completed",
      {
        inspection,
        integrity_verified: true,
        source_preserved_at_inspection: true
      }
    );

  } finally {

    active.delete(id);
  }
}

// Inspect one unresolved operation without
// changing its journal state.

export async function inspectPendingTransfer(id) {

  const record = await findRecord(id);

  const inspection = await inspectTransfer(record);

  await getAccessibleTransfer(record.id);

  return inspection;
}

export async function reconcileTransfer(id) {

  return withTransferLock(async () => {

    await getAccessibleTransfer(id);

    const outcome =
      await reconcileTransferUnlocked(id);

    await getAccessibleTransfer(id);

    return outcome;
  });
}

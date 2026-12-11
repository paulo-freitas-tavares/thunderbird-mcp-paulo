import { trackNativeTransfer } from "./transfer-native.js";

import { withTransferLock } from "./transfer-lock.js";

/*
 * MCP for Thunderbird - Paulo Edition
 * Transactional message copy executor.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
  fingerprintMessage,
  sameFingerprint
} from "./transfer-integrity.js";

import {
  checkTransferConflicts,
  prepareTransfer,
  transitionTransfer
} from "./transfer-journal.js";

import {
  inspectTransfer
} from "./transfer-engine.js";

import {
  findUniqueMessage
} from "./ids.js";

import {
  assertAccountEnabled,
  assertFolderAllowed
} from "./policy.js";

import { load } from "./settings.js";
import { fail } from "./errors.js";

import {
  call,
  newRun,
  TIMEOUT
} from "./handlers/read.js";

export const COPY = {
  totalBudgetMs: 45000,
  preparationBudgetMs: 10000,
  nativeBudgetMs: 15000,
  visibilityRetryDelaysMs: Object.freeze([250, 500, 1000, 2000, 3000])
};

async function authorise(source, destination, retention) {

  const settings = await load();

  if (
    settings.paused ||
    !settings.groups?.organise
  ) {
    throw new Error(
      "Transfer organisation is disabled."
    );
  }

  for (const endpoint of [source, destination, retention].filter(Boolean)) {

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

async function checked(run, fn) {

  const result = await call(run, fn);

  if (result === TIMEOUT) {
    throw new Error("Transfer operation timed out.");
  }

  return result;
}

async function locate(run, endpoint, messageId) {

  return checked(run, () =>
    findUniqueMessage(
      endpoint.account,
      endpoint.folder,
      messageId
    )
  );
}

function identityMatches(
  h, endpoint, messageId
) {

  return Boolean(
    h &&
    Number.isSafeInteger(h.id) &&
    h.id > 0 &&
    h.headerMessageId === messageId &&
    h.folder?.accountId === endpoint.account &&
    h.folder?.path === endpoint.folder
  );
}

async function targetFolder(run, endpoint) {

  const folders = await checked(run, () =>
    messenger.folders.query({
      accountId: endpoint.account
    })
  );

  if (!Array.isArray(folders)) {
    throw new Error("Invalid destination folders.");
  }

  const physical = folders.filter(f =>
    f.accountId === endpoint.account &&
    !f.isVirtual &&
    !f.isUnified &&
    !f.isTag &&
    !f.isRoot
  );

  const matches = physical.filter(f =>
    f.path === endpoint.folder
  );

  if (matches.length !== 1) {
    throw new Error(
      "Destination folder is ambiguous or missing."
    );
  }

  const target = matches[0];

  const forbidden = [
    "outbox"
  ];

  for (const folder of physical) {

    const uses = folder.specialUse || [];

    if (
      forbidden.some(use => uses.includes(use)) &&
      (
        target.path === folder.path ||
        target.path.startsWith(
          folder.path.replace(/\/+$/, "") + "/"
        )
      )
    ) {
      throw new Error(
        "Forbidden transfer destination."
      );
    }
  }

  const caps = await checked(run, () =>
    messenger.folders.getFolderCapabilities(
      target.id
    )
  );

  if (caps?.canAddMessages !== true) {
    throw new Error(
      "Cannot establish destination capabilities."
    );
  }

  return target;
}

function assertSourceIdentity(
  header, source, messageId, originalId
) {

  if (
    !identityMatches(header, source, messageId) ||
    header.id !== originalId
  ) {

    fail(
      "refused",
      "Source identity changed."
    );
  }
}

function assertTransferDeadline(run) {

  if (
    run.timedOut ||
    Date.now() >= run.deadline
  ) {

    throw new Error(
      "Transfer deadline expired before native copy."
    );
  }
}

// Acknowledgement can precede IMAP visibility. Repeat only read-only
// inspection, never a native mutation. Stop on mismatch, ambiguous identity,
// failed inspection, changed permissions, or an exhausted shared deadline.
async function inspectAfterAcknowledgement(record, deadline, retiring = false) {
  const retryable = inspection => {
    if (!retiring) {
      return inspection.source.state === "verified" &&
        inspection.destination.state === "not_found" &&
        (!record.retention || inspection.retention?.state === "not_found");
    }
    return inspection.destination.state === "verified" &&
      ["verified", "not_found"].includes(inspection.source.state) &&
      ["verified", "not_found"].includes(inspection.retention?.state) &&
      !retirementVerified(inspection);
  };
  let inspection = await inspectTransfer(record, {deadline});
  for (const delay of COPY.visibilityRetryDelaysMs) {
    if (!retryable(inspection) || Date.now() + delay >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (Date.now() >= deadline) break;
    // inspectTransfer rechecks all endpoint permissions before native reads.
    inspection = await inspectTransfer(record, {deadline});
  }
  return inspection;
}

// Never report an uncertain native operation
// as an ordinary failure that is safe to retry.

function pending(record, reason) {

  return {
    transfer_id: record.id,
    status: "pending",
    journal_state: record.state,
    native_outcome:
      record.native_outcome ?? "unknown",
    integrity_verified: false,
    mayHaveCompleted: true,
    reason
  };
}

// Internal executor. Not exposed to MCP yet.

// Internal entry point: caller must already hold the shared organisation lock.
export async function executeVerifiedCopyUnlocked(input, { deadline: outerDeadline = Infinity } = {}) {

  const source = structuredClone(input.source);
  const destination = structuredClone(
    input.destination
  );

  const messageId = input.message_id;
  const retention = input.retention === undefined ? undefined : structuredClone(input.retention);
  const operation = retention ? "move" : "copy";
  if (input.retention !== undefined && (!retention ||
      retention.account !== source.account || source.account === destination.account)) {
    fail("invalid_argument", "Invalid retention endpoint.");
  }

  if (
    source.account === destination.account &&
    source.folder === destination.folder
  ) {
    throw new Error("Source equals destination.");
  }

  const deadline =
    Math.min(Date.now() + COPY.totalBudgetMs, outerDeadline);

  const run = newRun(
    COPY.preparationBudgetMs
  );

  run.deadline = Math.min(
    run.deadline,
    deadline
  );

  await authorise(source, destination, retention);

  // Recover existing transfer identifiers before
  // physical destination collision checks.
  // This read-only check does not replace the
  // atomic conflict check in prepareTransfer.

  await checked(run, () =>
    checkTransferConflicts({
      message_id: messageId,
      source,
      destination, operation,
      ...(retention ? { retention } : {})
    })
  );

  await authorise(source, destination, retention);

  assertTransferDeadline(run);

  const target = await targetFolder(
    run, destination
  );

  const targetId = target.id;
  if (retention) {
    await retentionFolder(run, retention);
    if (await locate(run, retention, messageId) !== null) {
      fail("refused", "Retention Message-ID collision.");
    }
    await sourceRemovalCapability(run, source);
  }

  const original = await locate(
    run, source, messageId
  );

  if (!identityMatches(
    original, source, messageId
  )) {
    throw new Error(
      "Cannot identify source message."
    );
  }

  const originalId = original.id;

  const existing = await locate(
    run, destination, messageId
  );

  if (existing !== null) {
    fail(
      "refused",
      "Destination already contains this Message-ID."
    );
  }

  await authorise(source, destination, retention);

  const fingerprint = await checked(
    run,
    () => fingerprintMessage(originalId)
  );

  let record = await prepareTransfer({
    operation,
    ...(retention ? { retention } : {}),
    message_id: messageId,
    source,
    destination,
    fingerprint
  });

  // Everything up to copy_started is read-only
  // with respect to the actual messages.

  try {

    await authorise(source, destination, retention);

    const currentTarget = await targetFolder(
      run, destination
    );

    if (currentTarget.id !== targetId) {
      throw new Error(
        "Destination folder changed."
      );
    }

    const currentSource = await locate(
      run, source, messageId
    );

    if (
      !identityMatches(
        currentSource, source, messageId
      ) ||
      currentSource.id !== originalId
    ) {
      throw new Error(
        "Source identity changed."
      );
    }

    const currentFingerprint = await checked(
      run,
      () => fingerprintMessage(originalId)
    );

    if (!sameFingerprint(
      fingerprint,
      currentFingerprint
    )) {
      throw new Error(
        "Source content changed."
      );
    }

    const finalSource = await locate(
      run, source, messageId
    );

    assertSourceIdentity(
      finalSource,
      source,
      messageId,
      originalId
    );

    const finalTarget = await targetFolder(
      run, destination
    );

    if (finalTarget.id !== targetId) {

      fail(
        "refused",
        "Destination folder changed."
      );
    }

    const collision = await locate(
      run, destination, messageId
    );

    if (collision !== null) {
      fail(
        "refused",
        "Destination collision."
      );
    }

    await authorise(source, destination, retention);

    assertTransferDeadline(run);

  } catch (error) {

    await transitionTransfer(
      record.id,
      "prepared",
      "failed"
    );

    throw error;
  }

  // Persist the operation before invoking Thunderbird.

  record = await transitionTransfer(
    record.id,
    "prepared",
    "copy_started"
  );

  let nativeInvoked = false;
  let invocationForbidden = false;

  try {

    await authorise(source, destination, retention);

    const nativeRun = newRun(
      COPY.nativeBudgetMs
    );

    nativeRun.deadline = Math.min(
      nativeRun.deadline,
      deadline
    );

    // This is the only native copy invocation.
    // No retry is performed, even after timeout.

    await checked(nativeRun, () =>
      trackNativeTransfer(
        record.id,
        async () => {

          await authorise(source, destination, retention);

          assertTransferDeadline(nativeRun);

          const collision = await findUniqueMessage(
            destination.account,
            destination.folder,
            messageId
          );

          if (collision !== null) {

            fail(
              "refused",
              "Destination collision before native copy."
            );
          }

          assertTransferDeadline(nativeRun);

          const finalSource = await findUniqueMessage(
            source.account,
            source.folder,
            messageId
          );

          assertSourceIdentity(
            finalSource,
            source,
            messageId,
            originalId
          );

          assertTransferDeadline(nativeRun);

          // Direct calls within the existing limiter slot.

          const folders = await messenger.folders.query({
            accountId: destination.account
          });

          assertTransferDeadline(nativeRun);

          if (!Array.isArray(folders)) {

            throw new Error(
              "Invalid destination folders."
            );
          }

          const physical = folders.filter(f =>
            f.accountId === destination.account &&
            !f.isVirtual &&
            !f.isUnified &&
            !f.isTag &&
            !f.isRoot
          );

          const matches = physical.filter(f =>
            f.path === destination.folder
          );

          if (
            matches.length !== 1 ||
            matches[0].id !== targetId
          ) {

            fail(
              "refused",
              "Destination folder changed before native copy."
            );
          }

          for (const folder of physical) {

            const uses = folder.specialUse || [];

            if (
              ["outbox"].some(
                use => uses.includes(use)
              ) &&
              (
                folder.path === destination.folder ||
                destination.folder.startsWith(
                  folder.path.replace(/\/+$/, "") + "/"
                )
              )
            ) {

              fail(
                "refused",
                "Forbidden transfer destination."
              );
            }
          }

          const caps =
            await messenger.folders.getFolderCapabilities(
              targetId
            );

          if (caps?.canAddMessages !== true) {

            fail(
              "refused",
              "Destination capabilities changed."
            );
          }

          assertTransferDeadline(nativeRun);

          const header =
            await messenger.messages.get(originalId);

          assertSourceIdentity(
            header,
            source,
            messageId,
            originalId
          );

          await authorise(source, destination, retention);

          assertTransferDeadline(nativeRun);

          // No further asynchronous preparation
          // between the final deadline check and copy.

          if (invocationForbidden) {

            throw new Error(
              "Native invocation permanently forbidden."
            );
          }

          nativeInvoked = true;

          return messenger.messages.copy(
            [originalId],
            targetId
          );
        }
      )
    );

  } catch {

    // Close the invocation gate synchronously.
    // A delayed guard can never invoke the copy after this.

    invocationForbidden = true;

    if (!nativeInvoked) {

      try {

        record = await transitionTransfer(
          record.id,
          "copy_started",
          "copy_not_invoked"
        );

      } catch {

        return pending(
          record,
          "non_invocation_journal_uncertain"
        );
      }

      return {
        transfer_id: record.id,
        status: "failed",
        journal_state: record.state,
        native_outcome:
          record.native_outcome ?? "unknown",
        integrity_verified: false,
        mayHaveCompleted: false,
        native_invoked: false,
        reason: "native_copy_not_invoked"
      };
    }

    try {

      record = await transitionTransfer(
        record.id,
        "copy_started",
        "pending_verification"
      );

    } catch {
      // Keep the unresolved durable reservation.
    }

    return pending(
      record,
      "native_result_uncertain"
    );
  }

  try {

    record = await transitionTransfer(
      record.id,
      "copy_started",
      "pending_verification",
      { nativeAcknowledged: true }
    );

    const inspection =
      await inspectAfterAcknowledgement(record, deadline);

    if (
      inspection.assessment !== "both_verified"
    ) {

      if (
        inspection.assessment ===
          "content_mismatch"
      ) {

        record = await transitionTransfer(
          record.id,
          "pending_verification",
          "needs_review"
        );
      }

      return pending(
        record,
        inspection.assessment
      );
    }

    record = await transitionTransfer(
      record.id,
      "pending_verification",
      "copy_verified"
    );

    if (retention) {
      return await retireVerifiedSource(record, deadline);
    }

    record = await transitionTransfer(
      record.id,
      "copy_verified",
      "completed"
    );

    return {
      transfer_id: record.id,
      status: "completed",
      journal_state: record.state,
      native_outcome:
        record.native_outcome ?? "unknown",
      integrity_verified: true,
      source_preserved_at_inspection: true
    };

  } catch {

    return pending(
      record,
      "verification_or_journal_uncertain"
    );
  }
}

// Retention must be an existing ordinary folder in the source account.
async function retentionFolder(run, retention) {
  const folder = await targetFolder(run, retention);
  const folders = await checked(run, () => messenger.folders.query({accountId: retention.account}));
  if (!Array.isArray(folders) || folders.some(f =>
      (f.specialUse || []).length > 0 &&
      (retention.folder === f.path || retention.folder.startsWith(f.path.replace(/\/+$/, "") + "/")))) {
    fail("refused", "Retention must be an ordinary folder.");
  }
  return folder;
}

async function sourceRemovalCapability(run, source) {
  const folders = await checked(run, () => messenger.folders.query({accountId: source.account}));
  const matching = folders.filter(f => f.accountId === source.account && f.path === source.folder &&
    !f.isVirtual && !f.isUnified && !f.isTag && !f.isRoot);
  if (matching.length !== 1) fail("refused", "Source folder unavailable.");
  const caps = await checked(run, () => messenger.folders.getFolderCapabilities(matching[0].id));
  if (caps?.canDeleteMessages !== true) fail("refused", "Source does not support movement.");
  return matching[0].id;
}

// Called only after an acknowledged, positively verified copy, under the
// existing transfer lock. No native retry, even after a timeout.
async function retireVerifiedSource(record, deadline) {
  const {source, destination, retention, message_id: messageId} = record;
  const run = newRun(COPY.nativeBudgetMs);
  run.deadline = Math.min(run.deadline, deadline);
  let invoked = false;
  let forbidden = false;
  try {
    await authorise(source, destination, retention);
    const target = await retentionFolder(run, retention);
    const targetId = target.id;
    await sourceRemovalCapability(run, source);
    const original = await locate(run, source, messageId);
    if (!identityMatches(original, source, messageId)) throw new Error("Source unavailable.");
    const originalId = original.id;
    const inspection = await inspectTransfer(record, {deadline: run.deadline});
    if (inspection.assessment !== "both_verified" || inspection.retention?.state !== "not_found") {
      return pending(record, "retirement_preconditions_not_verified");
    }
    assertTransferDeadline(run);
    await authorise(source, destination, retention);
    record = await transitionTransfer(record.id, "copy_verified", "removal_started");
    await checked(run, () => trackNativeTransfer(record.id, async () => {
      // Direct native reads in this limiter slot. Check the content again
      // after durable intent and before invoking a same-account move.
      await authorise(source, destination, retention);
      assertTransferDeadline(run);
      const folders = await messenger.folders.query({accountId: retention.account});
      const targets = folders.filter(f => f.accountId === retention.account && f.path === retention.folder &&
        !f.isRoot && !f.isVirtual && !f.isUnified && !f.isTag);
      if (targets.length !== 1 || targets[0].id !== targetId || folders.some(f =>
          (f.specialUse || []).length && (retention.folder === f.path || retention.folder.startsWith(f.path.replace(/\/+$/, "") + "/")))) {
        throw new Error("Retention folder changed.");
      }
      const sources = folders.filter(f => f.accountId === source.account && f.path === source.folder &&
        !f.isRoot && !f.isVirtual && !f.isUnified && !f.isTag);
      if (sources.length !== 1 || (await messenger.folders.getFolderCapabilities(sources[0].id))?.canDeleteMessages !== true ||
          (await messenger.folders.getFolderCapabilities(targetId))?.canAddMessages !== true) {
        throw new Error("Folder capability changed.");
      }
      assertTransferDeadline(run);
      if (await findUniqueMessage(retention.account, retention.folder, messageId) !== null) throw new Error("Retention collision.");
      const copied = await findUniqueMessage(destination.account, destination.folder, messageId);
      if (!identityMatches(copied, destination, messageId) || !sameFingerprint(record.fingerprint, await fingerprintMessage(copied.id))) {
        throw new Error("Destination content not verified.");
      }
      const afterCopy = await findUniqueMessage(destination.account, destination.folder, messageId);
      assertSourceIdentity(afterCopy, destination, messageId, copied.id);
      assertTransferDeadline(run);
      const header = await findUniqueMessage(source.account, source.folder, messageId);
      assertSourceIdentity(header, source, messageId, originalId);
      if (!sameFingerprint(record.fingerprint, await fingerprintMessage(originalId))) throw new Error("Source content changed.");
      // Recheck the retained path and uniqueness after hashing, not only
      // before. These are still snapshots of Thunderbird's current view.
      if (await findUniqueMessage(retention.account, retention.folder, messageId) !== null) {
        throw new Error("Retention collision before movement.");
      }
      const finalSource = await findUniqueMessage(source.account, source.folder, messageId);
      assertSourceIdentity(finalSource, source, messageId, originalId);
      assertSourceIdentity(await messenger.messages.get(originalId), source, messageId, originalId);
      await authorise(source, destination, retention);
      assertTransferDeadline(run);
      if (forbidden) throw new Error("Retirement invocation forbidden.");
      invoked = true;
      return messenger.messages.move([originalId], targetId);
    }));
    const after = await inspectAfterAcknowledgement(record, deadline, true);
    if (!retirementVerified(after)) {
      record = await transitionTransfer(record.id, "removal_started", "removal_uncertain");
      return pending(record, "retirement_not_verified");
    }
    await authorise(source, destination, retention);
    record = await transitionTransfer(record.id, "removal_started", "removal_verified");
    await authorise(source, destination, retention);
    record = await transitionTransfer(record.id, "removal_verified", "completed");
    return {transfer_id: record.id, status: "completed", journal_state: record.state,
      native_outcome: record.native_outcome, integrity_verified: true,
      source_retained_at_inspection: true, source_absent_in_thunderbird_view: true};
  } catch {
    forbidden = true;
    if (record.state === "removal_started") {
      try { record = await transitionTransfer(record.id, "removal_started", "removal_uncertain"); } catch {}
    }
    return pending(record, invoked ? "retirement_result_uncertain" : "retirement_not_invoked_or_journal_uncertain");
  }
}

export function retirementVerified(inspection) {
  return inspection.source.state === "not_found" && inspection.destination.state === "verified" &&
    inspection.retention?.state === "verified";
}

export async function executeVerifiedMove(input) {
  if (!input?.retention) fail("invalid_argument", "Explicit retention folder required.");
  return withTransferLock(() => executeVerifiedCopyUnlocked(input));
}

export async function executeVerifiedCopy(input) {
  if (input?.retention !== undefined) fail("invalid_argument", "Copy cannot retire its source.");

  return withTransferLock(
    () => executeVerifiedCopyUnlocked(input)
  );
}

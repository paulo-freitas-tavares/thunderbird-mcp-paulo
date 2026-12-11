/*
 * MCP for Thunderbird - Paulo Edition
 * Persistent transfer journal.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const JOURNAL_KEY = "pauloTransferJournalV1";

export const JOURNAL_LIMIT = 10000;

export class TransferConflictError extends Error {

  constructor(kind, records) {

    const message = kind === "unresolved"
      ? "Unresolved transfer already exists."
      : "A completed transfer to this destination already exists. Review the journal before repeating it.";

    super(message);

    this.name = "TransferConflictError";
    this.kind = kind;

    this.transferIds = Object.freeze(
      records.map(record => record.id)
    );
  }
}

const STATES = Object.freeze({
  prepared: [
    "copy_started",
    "failed"
  ],
  copy_started: [
    "copy_not_invoked",
    "pending_verification",
    "copy_verified",
    "needs_review"
  ],
  pending_verification: [
    "copy_verified",
    "needs_review"
  ],
  copy_verified: [
    "completed",
    "removal_started",
    "needs_review"
  ],
  removal_started: [
    "removal_verified",
    "removal_uncertain"
  ],
  removal_uncertain: [
    "removal_verified"
  ],
  removal_verified: [
    "completed"
  ],
  needs_review: [
    "pending_verification"
  ],
  completed: [],
  failed: [],
  copy_not_invoked: []
});

const NATIVE_OUTCOMES = Object.freeze([
  "not_invoked",
  "unknown",
  "acknowledged"
]);

let queue = Promise.resolve();

function serial(fn) {

  const locked = () => {

    const locks = globalThis.navigator?.locks;

    return locks
      ? locks.request(JOURNAL_KEY, fn)
      : fn();
  };

  const next = queue.then(locked, locked);

  queue = next.catch(() => {});

  return next;
}

function storage() {
  const local = globalThis.messenger?.storage?.local;

  if (
    typeof local?.get !== "function" ||
    typeof local?.set !== "function"
  ) {
    throw new Error("Transfer journal unavailable.");
  }

  return local;
}

async function readJournal() {

  const stored = await storage().get(JOURNAL_KEY);
  const journal = stored[JOURNAL_KEY];

  if (journal === undefined) {
    return [];
  }

  if (
    !journal ||
    journal.version !== 1 ||
    !Array.isArray(journal.records)
  ) {
    throw new Error("Invalid transfer journal.");
  }

  const seen = new Set();

  for (const record of journal.records) {

    if (
      !record ||
      typeof record.id !== "string" ||
      !Object.hasOwn(STATES, record.state) ||
      seen.has(record.id)
    ) {
      throw new Error("Invalid transfer record.");
    }

    validateRecord(record);
    seen.add(record.id);
  }

  return journal.records;
}

function validateRecord(record) {

  const invalid = () => {
    throw new Error("Invalid stored transfer record.");
  };

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(record.id) ||
    !["copy", "move"].includes(record.operation) ||
    !validText(record.message_id)
  ) {
    invalid();
  }

  const source = endpoint(record.source);
  const destination = endpoint(record.destination);

  if (sameEndpoint(source, destination)) invalid();
  if (Object.hasOwn(record, "retention")) {
    validateRetention(record.operation, source, destination, record.retention);
  }

  const f = record.fingerprint;

  if (
    !f ||
    f.version !== 1 ||
    f.algorithm !== "SHA-256" ||
    typeof f.digest !== "string" ||
    !/^[0-9a-f]{64}$/.test(f.digest) ||
    !Number.isSafeInteger(f.bytes) ||
    f.bytes <= 0 ||
    f.bytes > 50 * 1024 * 1024
  ) {
    invalid();
  }

  if (
    !Array.isArray(record.history) ||
    record.history.length === 0 ||
    record.history[0]?.state !== "prepared" ||
    record.history.at(-1)?.state !== record.state
  ) {
    invalid();
  }

  if (
    record.created_at !== record.history[0].time ||
    record.updated_at !== record.history.at(-1).time
  ) {
    invalid();
  }

  for (let i = 0; i < record.history.length; i++) {

    const entry = record.history[i];

    if (
      !entry ||
      !Object.hasOwn(STATES, entry.state) ||
      typeof entry.time !== "string" ||
      !Number.isFinite(Date.parse(entry.time))
    ) {
      invalid();
    }

    if (
      i > 0 &&
      !STATES[record.history[i - 1].state]
        .includes(entry.state)
    ) {
      invalid();
    }

    if (
      record.operation === "copy" &&
      entry.state.startsWith("removal_")
    ) {
      invalid();
    }

    if (
      record.operation === "move" &&
      entry.state === "completed" &&
      record.history[i - 1]?.state !==
        "removal_verified"
    ) {
      invalid();
    }
  }

  validateNativeOutcome(record);
}

function validateNativeOutcome(record) {

  const invalid = () => {
    throw new Error(
      "Invalid stored native transfer outcome."
    );
  };

  const hasOutcome = Object.hasOwn(
    record, "native_outcome"
  );

  const hasHistoryOutcome = record.history.some(
    entry => Object.hasOwn(entry, "native_outcome")
  );

  // Legacy records contain no native evidence.
  // Never infer acknowledgement from completion.

  if (!hasOutcome && !hasHistoryOutcome) {
    return;
  }

  if (
    !hasOutcome ||
    !NATIVE_OUTCOMES.includes(record.native_outcome)
  ) {
    invalid();
  }

  let previousState = null;
  let previousOutcome = "unknown";
  let evidenceStarted = false;

  for (const entry of record.history) {

    const present = Object.hasOwn(
      entry, "native_outcome"
    );

    if (!present) {

      if (evidenceStarted) {
        invalid();
      }

      previousState = entry.state;
      continue;
    }

    evidenceStarted = true;

    const outcome = entry.native_outcome;

    if (!NATIVE_OUTCOMES.includes(outcome)) {
      invalid();
    }

    let expected = previousOutcome;

    if (
      entry.state === "prepared" ||
      entry.state === "failed" ||
      entry.state === "copy_not_invoked"
    ) {

      expected = "not_invoked";

    } else if (entry.state === "copy_started") {

      expected = "unknown";

    } else if (
      previousState === "copy_started" &&
      entry.state === "pending_verification" &&
      outcome === "acknowledged"
    ) {

      expected = "acknowledged";
    }

    if (outcome !== expected) {
      invalid();
    }

    previousState = entry.state;
    previousOutcome = outcome;
  }

  if (
    !evidenceStarted ||
    record.native_outcome !== previousOutcome
  ) {
    invalid();
  }
}

async function writeJournal(records) {

  await storage().set({
    [JOURNAL_KEY]: {
      version: 1,
      records
    }
  });
}

function validText(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 8192 &&
    !/[\x00-\x1f\x7f]/.test(value);
}

function endpoint(value) {

  if (
    !value ||
    !validText(value.account) ||
    !validText(value.folder)
  ) {
    throw new Error("Invalid transfer endpoint.");
  }

  return {
    account: value.account,
    folder: value.folder
  };
}

function sameEndpoint(a, b) {
  return a.account === b.account &&
    a.folder === b.folder;
}

// Conservative equality for journal reservations, not physical lookup.
function reservationEndpoint(a, b) {
  const norm = p => ("/" + p.replace(/^\/+|\/+$/g, "")).toLowerCase();
  return a.account === b.account && norm(a.folder) === norm(b.folder);
}

function validateRetention(operation, source, destination, value) {
  const retention = endpoint(value);
  if (operation !== "move" || retention.account !== source.account ||
      source.account === destination.account ||
      reservationEndpoint(retention, source) || reservationEndpoint(retention, destination)) {
    throw new Error("Invalid retention endpoint.");
  }
  return retention;
}

function terminal(record) {
  return [
    "completed",
    "failed",
    "copy_not_invoked"
  ].includes(
    record.state
  );
}

function assertNoTransferConflict(
  records,
  messageId,
  source,
  destination, retention
) {

  // Block overlapping unfinished transfers
  // involving the same Message-ID and endpoint.

  const conflicts = records.filter(r =>
    !terminal(r) &&
    r.message_id === messageId &&
    [r.source, r.destination, r.retention].filter(Boolean).some(a =>
      [source, destination, retention].filter(Boolean).some(b =>
        reservationEndpoint(a, b)))
  );

  if (conflicts.length > 0) {

    throw new TransferConflictError(
      "unresolved",
      conflicts
    );
  }

  // A completed transfer remains evidence of a
  // previous successful operation, even when IMAP
  // temporarily hides the destination message.

  const previouslyCompleted = records.filter(r =>
    r.state === "completed" &&
    r.message_id === messageId &&
    [r.destination, r.retention].filter(Boolean).some(a =>
      [destination, retention].filter(Boolean).some(b =>
        reservationEndpoint(a, b)))
  );

  if (previouslyCompleted.length > 0) {

    throw new TransferConflictError(
      "completed",
      previouslyCompleted
    );
  }
}

export function checkTransferConflicts(input) {

  return serial(async () => {

    if (!input || !validText(input.message_id)) {
      throw new Error("Invalid transfer Message-ID.");
    }

    const source = endpoint(input.source);
    const destination = endpoint(input.destination);
    const retention = Object.hasOwn(input, "retention")
      ? validateRetention(input.operation, source, destination, input.retention)
      : undefined;

    if (sameEndpoint(source, destination)) {
      throw new Error("Source equals destination.");
    }

    const records = await readJournal();

    assertNoTransferConflict(
      records,
      input.message_id,
      source,
      destination, retention
    );
  });
}

export function prepareTransfer(input) {

  return serial(async () => {

    if (!input ||
        !["copy", "move"].includes(input.operation)) {
      throw new Error("Invalid transfer operation.");
    }

    if (!validText(input.message_id)) {
      throw new Error("Invalid transfer Message-ID.");
    }

    const source = endpoint(input.source);
    const destination = endpoint(input.destination);
    const retention = Object.hasOwn(input, "retention")
      ? validateRetention(input.operation, source, destination, input.retention)
      : undefined;

    if (sameEndpoint(source, destination)) {
      throw new Error("Source equals destination.");
    }

    const f = input.fingerprint;

    if (
      !f ||
      f.version !== 1 ||
      f.algorithm !== "SHA-256" ||
      typeof f.digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(f.digest) ||
      !Number.isSafeInteger(f.bytes) ||
      f.bytes <= 0 ||
      f.bytes > 50 * 1024 * 1024
    ) {
      throw new Error("Invalid transfer fingerprint.");
    }

    const records = await readJournal();

    if (records.length >= JOURNAL_LIMIT) {
      throw new Error("Transfer journal limit reached.");
    }

    assertNoTransferConflict(
      records,
      input.message_id,
      source,
      destination, retention
    );

    const now = new Date().toISOString();

    const record = {
      id: globalThis.crypto.randomUUID(),
      operation: input.operation,
      message_id: input.message_id,
      source,
      destination,
      ...(retention ? { retention } : {}),
      fingerprint: {
        version: f.version,
        algorithm: f.algorithm,
        bytes: f.bytes,
        digest: f.digest
      },
      state: "prepared",
      native_outcome: "not_invoked",
      created_at: now,
      updated_at: now,
      history: [
        {
          state: "prepared",
          time: now,
          native_outcome: "not_invoked"
        }
      ]
    };

    records.push(record);

    // Failure here must prevent the transfer.

    await writeJournal(records);

    return structuredClone(record);
  });
}

export function transitionTransfer(
  id,
  expectedState,
  nextState,
  { nativeAcknowledged = false } = {}
) {

  return serial(async () => {

    const records = await readJournal();

    const record = records.find(r => r.id === id);

    if (!record) {
      throw new Error("Transfer record not found.");
    }

    if (record.state !== expectedState) {
      throw new Error("Transfer state changed.");
    }

    if (!STATES[record.state].includes(nextState)) {
      throw new Error("Invalid transfer transition.");
    }

    if (
      nextState === "removal_started" &&
      record.operation !== "move"
    ) {
      throw new Error("A copy cannot remove its source.");
    }

    if (
      nextState === "completed" &&
      record.operation === "move" &&
      record.state !== "removal_verified"
    ) {
      throw new Error(
        "Move requires verified source removal."
      );
    }

    if (
      typeof nativeAcknowledged !== "boolean" ||
      (
        nativeAcknowledged &&
        (
          record.state !== "copy_started" ||
          nextState !== "pending_verification"
        )
      )
    ) {

      throw new Error(
        "Invalid native acknowledgement transition."
      );
    }

    let outcome =
      record.native_outcome ?? "unknown";

    if (
      nextState === "failed" ||
      nextState === "copy_not_invoked"
    ) {

      outcome = "not_invoked";

    } else if (nextState === "copy_started") {

      outcome = "unknown";

    } else if (nativeAcknowledged) {

      outcome = "acknowledged";
    }

    const now = new Date().toISOString();

    record.native_outcome = outcome;
    record.state = nextState;
    record.updated_at = now;

    record.history.push({
      state: nextState,
      time: now,
      native_outcome: outcome
    });

    validateRecord(record);

    await writeJournal(records);

    return structuredClone(record);
  });
}

export function listTransfers({
  unresolvedOnly = false
} = {}) {

  return serial(async () => {

    const records = await readJournal();

    return structuredClone(
      unresolvedOnly
        ? records.filter(r => !terminal(r))
        : records
    );
  });
}

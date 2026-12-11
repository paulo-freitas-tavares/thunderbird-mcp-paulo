/*
 * MCP for Thunderbird - Paulo Edition
 * Tracking of unsettled native transfer operations.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const active = new Map();
const organisationWrites = new Set();

export function nativeTransferPending(id) {

  return active.has(id);
}

export function nativeTransfersPending() {

  return active.size;
}

export async function trackNativeTransfer(id, fn) {

  if (
    typeof id !== "string" ||
    id.length === 0 ||
    typeof fn !== "function"
  ) {

    throw new TypeError(
      "Invalid native transfer operation."
    );
  }

  if (active.has(id)) {

    throw new Error(
      "Native transfer operation is still running."
    );
  }

  const token = Symbol(id);

  active.set(id, token);

  try {

    return await fn();

  } finally {

    if (active.get(id) === token) {

      active.delete(id);
    }
  }
}

export function nativeOrganisationPending() {

  return organisationWrites.size;
}

export async function trackOrganisationWrite(fn) {

  if (typeof fn !== "function") {
    throw new TypeError("Invalid native organisation operation.");
  }

  const token = Symbol("organisation");

  organisationWrites.add(token);

  try {

    return await fn();

  } finally {

    organisationWrites.delete(token);
  }
}

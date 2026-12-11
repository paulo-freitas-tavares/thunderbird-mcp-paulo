/*
 * MCP for Thunderbird - Paulo Edition
 * Shared transactional exclusion.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nativeOrganisationPending } from "./transfer-native.js";

export const TRANSFER_LOCK_KEY =
  "paulo-transfer-execution-v1";

let active = false;

export function transferBusy() {
  return active;
}

// Refuse concurrent operations rather than
// silently queueing another transfer.

export async function withTransferLock(fn) {

  if (typeof fn !== "function") {
    throw new TypeError("Invalid transfer operation.");
  }

  if (nativeOrganisationPending() > 0) {

    throw new Error(
      "A native organisation operation is still running."
    );
  }

  if (active) {
    throw new Error(
      "Another transfer operation is running."
    );
  }

  active = true;

  try {

    const locks = globalThis.navigator?.locks;

    if (typeof locks?.request === "function") {

      return await locks.request(
        TRANSFER_LOCK_KEY,
        { ifAvailable: true },
        async lock => {

          if (!lock) {
            throw new Error(
              "Another transfer operation is running."
            );
          }

          return await fn();
        }
      );
    }

    // Single background-context fallback.

    return await fn();

  } finally {

    active = false;
  }
}

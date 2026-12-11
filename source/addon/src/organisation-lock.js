/*
 * MCP for Thunderbird - Paulo Edition
 * Shared organisation and transfer coordination.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {
  withTransferLock
} from "./transfer-lock.js";

import {
  nativeTransfersPending,
  nativeOrganisationPending,
  trackOrganisationWrite
} from "./transfer-native.js";

import { fail, isToolError } from "./errors.js";

export { trackOrganisationWrite };

const REFUSAL =
  "Another organisation or transfer operation is still running. Check its result before retrying.";

export async function withOrganisationLock(fn) {

  if (typeof fn !== "function") {
    throw new TypeError("Invalid organisation operation.");
  }

  let entered = false;

  try {

    return await withTransferLock(async () => {

      if (
        nativeTransfersPending() > 0 ||
        nativeOrganisationPending() > 0
      ) {

        fail("refused", REFUSAL);
      }

      entered = true;

      return await fn();
    });

  } catch (error) {

    // Map lock contention without masking errors
    // raised by the operation itself.

    if (!entered && !isToolError(error)) {

      fail("refused", REFUSAL);
    }

    throw error;
  }
}

/*
 * MCP for Thunderbird - Paulo Edition
 * Organisation and transfer coordination tests.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withTransferLock,
  transferBusy
} from "../src/transfer-lock.js";

import {
  trackNativeTransfer,
  nativeTransfersPending,
  nativeOrganisationPending
} from "../src/transfer-native.js";

import {
  withOrganisationLock,
  trackOrganisationWrite
} from "../src/organisation-lock.js";

function deferred() {

  let resolve;
  let reject;

  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });

  return { promise, resolve, reject };
}

test("Organisation lock returns the operation result", async () => {

  assert.equal(
    await withOrganisationLock(async () => 42),
    42
  );

  assert.equal(transferBusy(), false);
});

test("Active transfer excludes organisation", async () => {

  await withTransferLock(async () => {

    await assert.rejects(
      () => withOrganisationLock(async () => {
        assert.fail("Concurrent organisation entered");
      }),
      { code: "refused" }
    );
  });

  assert.equal(transferBusy(), false);
});

test("Active organisation excludes transfer", async () => {

  await withOrganisationLock(async () => {

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Concurrent transfer entered");
      })
    );
  });

  assert.equal(transferBusy(), false);
});

test("Active organisation excludes another organisation", async () => {

  await withOrganisationLock(async () => {

    await assert.rejects(
      () => withOrganisationLock(async () => {
        assert.fail("Concurrent organisation entered");
      }),
      { code: "refused" }
    );
  });

  assert.equal(transferBusy(), false);
});

test("Unsettled native transfer excludes organisation", async () => {

  const gate = deferred();

  const pending = trackNativeTransfer(
    "native-transfer-test",
    () => gate.promise
  );

  try {

    assert.equal(nativeTransfersPending(), 1);

    await assert.rejects(
      () => withOrganisationLock(async () => {
        assert.fail("Native transfer was not protected");
      }),
      { code: "refused" }
    );

  } finally {

    gate.resolve();
    await pending;
  }

  assert.equal(nativeTransfersPending(), 0);

  assert.equal(
    await withOrganisationLock(async () => true),
    true
  );
});

test("Late native organisation write excludes transfers", async () => {

  const gate = deferred();

  let pending;

  await withOrganisationLock(async () => {

    pending = trackOrganisationWrite(
      () => gate.promise
    );
  });

  assert.equal(transferBusy(), false);
  assert.equal(nativeOrganisationPending(), 1);

  try {

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Late write was not protected");
      })
    );

  } finally {

    gate.resolve();
    await pending;
  }

  assert.equal(nativeOrganisationPending(), 0);
});

test("Late native organisation write excludes organisation", async () => {

  const gate = deferred();

  let pending;

  await withOrganisationLock(async () => {

    pending = trackOrganisationWrite(
      () => gate.promise
    );
  });

  assert.equal(transferBusy(), false);

  try {

    await assert.rejects(
      () => withOrganisationLock(async () => {
        assert.fail("Late write was not protected");
      }),
      { code: "refused" }
    );

  } finally {

    gate.resolve();
    await pending;
  }

  assert.equal(nativeOrganisationPending(), 0);

  assert.equal(
    await withOrganisationLock(async () => "ready"),
    "ready"
  );
});

test("Multiple native writes remain protected until all settle", async () => {

  const first = deferred();
  const second = deferred();

  const a = trackOrganisationWrite(
    () => first.promise
  );

  const b = trackOrganisationWrite(
    () => second.promise
  );

  try {

    assert.equal(nativeOrganisationPending(), 2);

    first.resolve();
    await a;

    assert.equal(nativeOrganisationPending(), 1);

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Remaining write was not protected");
      })
    );

    await assert.rejects(
      () => withOrganisationLock(async () => {
        assert.fail("Remaining write was not protected");
      }),
      { code: "refused" }
    );

  } finally {

    first.resolve();
    second.resolve();

    await Promise.all([a, b]);
  }

  assert.equal(nativeOrganisationPending(), 0);

  assert.equal(
    await withTransferLock(async () => true),
    true
  );
});

test("Native write rejection clears its registration", async () => {

  await assert.rejects(
    () => trackOrganisationWrite(async () => {
      throw new Error("Native failure");
    }),
    /Native failure/
  );

  assert.equal(nativeOrganisationPending(), 0);
});

test("Synchronous native write failure clears its registration", async () => {

  await assert.rejects(
    () => trackOrganisationWrite(() => {
      throw new Error("Synchronous failure");
    }),
    /Synchronous failure/
  );

  assert.equal(nativeOrganisationPending(), 0);
});

test("Native write result is preserved", async () => {

  const result = {
    success: true,
    value: 42
  };

  assert.equal(
    await trackOrganisationWrite(() => result),
    result
  );

  assert.equal(nativeOrganisationPending(), 0);
});

test("Organisation errors are preserved and release the lock", async () => {

  const original = new Error("Original error");

  await assert.rejects(
    () => withOrganisationLock(async () => {
      throw original;
    }),
    error => error === original
  );

  assert.equal(transferBusy(), false);

  assert.equal(
    await withTransferLock(async () => "ready"),
    "ready"
  );
});

test("Invalid coordinator callbacks are rejected without acquiring locks", async () => {

  await assert.rejects(
    () => withOrganisationLock(null),
    TypeError
  );

  await assert.rejects(
    () => trackOrganisationWrite(null),
    TypeError
  );

  assert.equal(transferBusy(), false);
  assert.equal(nativeOrganisationPending(), 0);
  assert.equal(nativeTransfersPending(), 0);
});

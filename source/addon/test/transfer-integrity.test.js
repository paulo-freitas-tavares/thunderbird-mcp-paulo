/*
 * MCP for Thunderbird - Paulo Edition
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  INTEGRITY,
  canonicalMessage,
  sha256,
  fingerprintBytes,
  sameFingerprint
} from "../src/transfer-integrity.js";

const raw = Buffer.from(
  "From: sender@example.invalid\r\n" +
  "To: receiver@example.invalid\r\n" +
  "Subject: Historical correspondence\r\n" +
  "Message-ID: <test@example.invalid>\r\n" +
  "Date: Mon, 15 Jun 1987 10:30:00 +0000\r\n" +
  "MIME-Version: 1.0\r\n" +
  "Content-Type: application/octet-stream\r\n" +
  "Content-Transfer-Encoding: binary\r\n" +
  "\r\n",
  "ascii"
);

const body = Buffer.from([
  0, 1, 2, 13, 10, 128, 254, 255
]);

const message = Buffer.concat([raw, body]);

async function equivalent(a, b) {
  return sameFingerprint(
    await fingerprintBytes(a),
    await fingerprintBytes(b)
  );
}

test("SHA256 matches the standard abc test vector", async () => {
  assert.equal(
    await sha256(Buffer.from("abc")),
    "ba7816bf8f01cfea414140de5dae2223" +
    "b00361a396177a9cb410ff61f20015ad"
  );
});

test("Identical messages have identical fingerprints", async () => {
  assert.equal(
    await equivalent(message, Buffer.from(message)),
    true
  );
});

test("Mozilla storage headers are ignored", async () => {
  const extra = Buffer.from(
    "X-Mozilla-Status: 0001\r\n" +
    "X-Mozilla-Status2: 00000000\r\n" +
    "X-Mozilla-Keys: test\r\n"
  );

  assert.equal(
    await equivalent(
      message,
      Buffer.concat([extra, message])
    ),
    true
  );
});

test("Storage header names are case insensitive", async () => {
  assert.equal(
    await equivalent(
      message,
      Buffer.concat([
        Buffer.from("x-MOZILLA-status: 0001\r\n"),
        message
      ])
    ),
    true
  );
});

test("Folded storage headers are ignored completely", async () => {
  assert.equal(
    await equivalent(
      message,
      Buffer.concat([
        Buffer.from(
          "X-Mozilla-Keys: first\r\n" +
          " second\r\n"
        ),
        message
      ])
    ),
    true
  );
});

test("Unknown headers are preserved", async () => {
  assert.equal(
    await equivalent(
      message,
      Buffer.concat([
        Buffer.from("X-Unknown: value\r\n"),
        message
      ])
    ),
    false
  );
});

test("Similar but unknown Mozilla headers are preserved", async () => {
  assert.equal(
    await equivalent(
      message,
      Buffer.concat([
        Buffer.from("X-Mozilla-Custom: value\r\n"),
        message
      ])
    ),
    false
  );
});

test("Binary body is preserved byte for byte", () => {
  const canonical = canonicalMessage(message);

  assert.deepEqual(
    Buffer.from(canonical.slice(-body.length)),
    body
  );
});

test("Single byte corruption is detected", async () => {
  const changed = Buffer.from(message);

  changed[changed.length - 1] ^= 1;

  assert.equal(
    await equivalent(message, changed),
    false
  );
});

test("Truncated message is detected", async () => {
  assert.equal(
    await equivalent(
      message,
      message.subarray(0, message.length - 1)
    ),
    false
  );
});

test("Additional body bytes are detected", async () => {
  assert.equal(
    await equivalent(
      message,
      Buffer.concat([message, Buffer.from([0])])
    ),
    false
  );
});

test("Header line endings can be canonicalised", async () => {
  const lf = Buffer.from(
    raw.toString("latin1").replace(/\r\n/g, "\n"),
    "latin1"
  );

  assert.equal(
    await equivalent(
      message,
      Buffer.concat([lf, body])
    ),
    true
  );
});

test("Body line endings are not silently changed", async () => {
  const changedBody = Buffer.from([
    0, 1, 2, 10, 128, 254, 255
  ]);

  assert.equal(
    await equivalent(
      message,
      Buffer.concat([raw, changedBody])
    ),
    false
  );
});

test("Missing header boundary is refused", () => {
  assert.throws(() =>
    canonicalMessage(Buffer.from("Invalid message"))
  );
});

test("Empty message is refused", () => {
  assert.throws(() =>
    canonicalMessage(Buffer.alloc(0))
  );
});

test("Invalid header continuation is refused", () => {
  assert.throws(() =>
    canonicalMessage(
      Buffer.from(" orphan\r\n\r\nBody")
    )
  );
});

test("Invalid header syntax is refused", () => {
  assert.throws(() =>
    canonicalMessage(
      Buffer.from("Invalid header\r\n\r\nBody")
    )
  );
});

test("Message above size limit is refused", () => {
  assert.throws(() =>
    canonicalMessage(
      new Uint8Array(INTEGRITY.maxBytes + 1)
    )
  );
});

test("Fingerprint includes its algorithm and version", async () => {
  const f = await fingerprintBytes(message);

  assert.equal(f.version, INTEGRITY.version);
  assert.equal(f.algorithm, "SHA-256");
  assert.match(f.digest, /^[0-9a-f]{64}$/);
  assert.ok(f.bytes > 0);
});

test("Incompatible fingerprint versions are refused", async () => {
  const f = await fingerprintBytes(message);

  assert.equal(
    sameFingerprint(f, { ...f, version: 999 }),
    false
  );
});

test("Invalid fingerprints are refused", async () => {
  const f = await fingerprintBytes(message);

  assert.equal(sameFingerprint(f, null), false);

  assert.equal(
    sameFingerprint(f, { ...f, digest: "invalid" }),
    false
  );

  assert.equal(
    sameFingerprint(f, { ...f, bytes: 0 }),
    false
  );
});

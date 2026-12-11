/*
 * MCP for Thunderbird - Paulo Edition
 * Conservative transfer integrity verification.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const INTEGRITY = Object.freeze({
  maxBytes: 50 * 1024 * 1024,
  maxHeaderBytes: 1024 * 1024,
  version: 1
});

// Only local Thunderbird storage metadata.
// Never ignore arbitrary X-headers.

const STORAGE_HEADERS = new Set([
  "x-mozilla-status",
  "x-mozilla-status2",
  "x-mozilla-keys"
]);

function headerBoundary(bytes) {
  const max = Math.min(
    bytes.length,
    INTEGRITY.maxHeaderBytes
  );

  for (let i = 0; i < max; i++) {

    if (
      bytes[i] === 13 &&
      bytes[i + 1] === 10 &&
      bytes[i + 2] === 13 &&
      bytes[i + 3] === 10
    ) {
      return { headerEnd: i, bodyStart: i + 4 };
    }

    if (
      bytes[i] === 10 &&
      bytes[i + 1] === 10
    ) {
      return { headerEnd: i, bodyStart: i + 2 };
    }
  }

  throw new Error(
    "Cannot establish message header boundary."
  );
}

// Convert header bytes without Unicode decoding.
// This preserves all original octets.

function byteString(bytes) {
  const chunks = [];

  for (let i = 0; i < bytes.length; i += 16384) {
    chunks.push(String.fromCharCode(
      ...bytes.subarray(i, i + 16384)
    ));
  }

  return chunks.join("");
}

function stringBytes(value) {
  return Uint8Array.from(
    value,
    c => c.charCodeAt(0)
  );
}

export function canonicalMessage(bytes) {

  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("Expected message bytes.");
  }

  if (
    bytes.length === 0 ||
    bytes.length > INTEGRITY.maxBytes
  ) {
    throw new Error("Unsupported message size.");
  }

  const boundary = headerBoundary(bytes);

  const rawHeaders = byteString(
    bytes.subarray(0, boundary.headerEnd)
  );

  const lines = rawHeaders
    .replace(/\r\n/g, "\n")
    .split("\n");

  const kept = [];
  let skip = false;
  let previous = false;

  for (const line of lines) {

    if (/^[ \t]/.test(line)) {

      if (!previous) {
        throw new Error(
          "Invalid header continuation."
        );
      }

      if (!skip) kept.push(line);
      continue;
    }

    const match =
      /^([\x21-\x39\x3b-\x7e]+):/.exec(line);

    if (!match) {
      throw new Error("Invalid message header.");
    }

    previous = true;

    skip = STORAGE_HEADERS.has(
      match[1].toLowerCase()
    );

    if (!skip) kept.push(line);
  }

  if (kept.length === 0) {
    throw new Error("No message headers.");
  }

  const header = stringBytes(
    kept.join("\r\n") + "\r\n\r\n"
  );

  // The MIME body remains byte-for-byte unchanged.
  // Never normalise binary attachment contents.

  const body = bytes.subarray(boundary.bodyStart);

  const result = new Uint8Array(
    header.length + body.length
  );

  result.set(header, 0);
  result.set(body, header.length);

  return result;
}

export async function sha256(bytes) {

  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    bytes
  );

  return Array.from(
    new Uint8Array(digest),
    b => b.toString(16).padStart(2, "0")
  ).join("");
}

export async function fingerprintBytes(bytes) {

  const canonical = canonicalMessage(bytes);

  return {
    version: INTEGRITY.version,
    algorithm: "SHA-256",
    bytes: canonical.length,
    digest: await sha256(canonical)
  };
}

export function sameFingerprint(a, b) {

  return Boolean(
    a && b &&
    a.version === INTEGRITY.version &&
    b.version === INTEGRITY.version &&
    a.algorithm === "SHA-256" &&
    b.algorithm === "SHA-256" &&
    Number.isSafeInteger(a.bytes) &&
    a.bytes > 0 &&
    a.bytes === b.bytes &&
    /^[0-9a-f]{64}$/.test(a.digest) &&
    a.digest === b.digest
  );
}


// Obtain the original message directly from Thunderbird.
// No message contents are returned to the MCP client.

export async function fingerprintMessage(messageId) {

  if (
    !Number.isSafeInteger(messageId) ||
    messageId <= 0
  ) {
    throw new Error("Invalid numeric message ID.");
  }

  const api = globalThis.messenger?.messages;

  if (typeof api?.getRaw !== "function") {
    throw new Error("Raw message access unavailable.");
  }

  const raw = await api.getRaw(messageId, {
    data_format: "File",
    decrypt: false
  });

  // Require binary-safe access.
  // Never silently convert a legacy string response.

  if (
    !raw ||
    typeof raw.arrayBuffer !== "function" ||
    !Number.isSafeInteger(raw.size)
  ) {
    throw new Error("Binary raw message unavailable.");
  }

  if (
    raw.size <= 0 ||
    raw.size > INTEGRITY.maxBytes
  ) {
    throw new Error("Unsupported raw message size.");
  }

  const buffer = await raw.arrayBuffer();

  if (buffer.byteLength !== raw.size) {
    throw new Error("Incomplete raw message.");
  }

  return fingerprintBytes(
    new Uint8Array(buffer)
  );
}

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL("../api/pauloFilters/implementation.js", import.meta.url),
  "utf8"
);

test("native sender validation uses correct whitespace escape", () => {

  const start = source.indexOf("async addSender(");
  const end = source.indexOf("async enable(", start);

  assert.ok(start >= 0 && end > start);

  const method = source.slice(start, end);

  assert.ok(
    method.includes(
      String.raw`/^[^\s@,;<>]+@[^\s@,;<>]+$/`
    )
  );

  const pattern = /^[^\s@,;<>]+@[^\s@,;<>]+$/;

  assert.equal(pattern.test("revisor@example.invalid"), true);
  assert.equal(pattern.test("investigador@example.invalid"), true);
  assert.equal(pattern.test("invalid address@example.invalid"), false);
});

test("native execution uses the verified database method", () => {

  assert.ok(
    source.includes("db.getMsgHdrForKey(expected.key)")
  );

  assert.ok(
    !source.includes("db.GetMsgHdrForKey(expected.key)")
  );
});

test("native copy listener uses Thunderbird IDL method names", () => {

  for (const name of [
    "onStartCopy",
    "onProgress",
    "setMessageKey",
    "getMessageId",
    "onStopCopy"
  ]) {
    assert.ok(
      source.includes(name + "("),
      "Missing native listener method: " + name
    );

    const incorrect =
      name[0].toUpperCase() + name.slice(1);

    assert.ok(
      !source.includes(incorrect + "("),
      "Incorrect native listener method: " + incorrect
    );
  }
});

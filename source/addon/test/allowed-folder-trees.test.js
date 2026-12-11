import test from "node:test";
import assert from "node:assert/strict";

import {
  isOutsideAllowedTree,
  isExcluded,
  assertFolderAllowed,
  assertFutureFolderAllowed,
  assertAccountEnabled
} from "../src/policy.js";

import {
  normaliseAllowedFolderTrees
} from "../src/settings.js";

import {
  forgetAccount
} from "../src/exclusions.js";

const settings = {
  accounts: {
    account1: true,
    account2: true,
    account3: false
  },
  excludedFolders: [],
  knownFolders: {},
  allowedFolderTrees: {
    account2: ["/Paulo-MCP-Test"]
  }
};

test("unrestricted local account retains access", () => {
  assert.equal(
    isExcluded("account1", "/Arquivo Definitivo", settings),
    false
  );
});

test("explicitly authorised root is accessible", () => {
  assert.doesNotThrow(() =>
    assertFolderAllowed(
      "account2", "/Paulo-MCP-Test", settings
    )
  );
});

test("authorised descendants are accessible", () => {
  assert.doesNotThrow(() =>
    assertFolderAllowed(
      "account2", "/Paulo-MCP-Test/A/B", settings
    )
  );
});

test("future authorised descendants are accessible", () => {
  assert.doesNotThrow(() =>
    assertFutureFolderAllowed(
      "account2", "/Paulo-MCP-Test/Future", settings
    )
  );
});

test("SAPO inbox remains protected", () => {
  assert.equal(
    isExcluded("account2", "/INBOX", settings),
    true
  );

  assert.throws(() =>
    assertFolderAllowed("account2", "/INBOX", settings)
  );
});

test("similar folder name does not grant access", () => {
  assert.equal(
    isOutsideAllowedTree(
      "account2", "/Paulo-MCP-Test2", settings
    ),
    true
  );
});

test("account root remains protected", () => {
  assert.throws(() =>
    assertFolderAllowed("account2", "/", settings)
  );
});

test("creation outside authorised tree is refused", () => {
  assert.throws(() =>
    assertFutureFolderAllowed(
      "account2", "/AnotherFolder", settings
    )
  );
});

test("explicit exclusions override inclusion", () => {
  const s = {
    ...settings,
    excludedFolders: [{
      accountId: "account2",
      path: "/Paulo-MCP-Test/Private"
    }]
  };

  assert.equal(
    isExcluded(
      "account2", "/Paulo-MCP-Test/Private/A", s
    ),
    true
  );
});

test("empty authorised tree list denies access", () => {
  const s = {
    ...settings,
    allowedFolderTrees: { account2: [] }
  };

  assert.equal(
    isExcluded("account2", "/Paulo-MCP-Test", s),
    true
  );
});

test("disabled account remains disabled", () => {
  assert.throws(() =>
    assertAccountEnabled("account3", settings)
  );
});

test("malformed tree configuration fails closed", () => {
  const s = {
    ...settings,
    allowedFolderTrees: { account2: null }
  };

  assert.equal(
    isExcluded("account2", "/Paulo-MCP-Test", s),
    true
  );
});

test("normalisation removes trailing slash and duplicates", () => {
  const result = normaliseAllowedFolderTrees({
    account2: [
      "/Paulo-MCP-Test/",
      "/Paulo-MCP-Test"
    ]
  });

  assert.deepEqual(
    result.account2,
    ["/Paulo-MCP-Test"]
  );
});

test("invalid permission paths are refused", () => {
  for (const path of [
    "",
    "/",
    "relative",
    "/A/../B",
    "/A/./B",
    "/A//B"
  ]) {
    assert.throws(() =>
      normaliseAllowedFolderTrees({
        account2: [path]
      })
    );
  }
});

test("deleted account loses its tree permissions", () => {
  const patch = forgetAccount(settings, "account2");

  assert.equal(
    Object.hasOwn(patch.allowedFolderTrees, "account2"),
    false
  );

  assert.equal(
    Object.hasOwn(patch.accounts, "account2"),
    false
  );
});

test("other accounts retain their tree permissions", () => {
  const s = {
    ...settings,
    allowedFolderTrees: {
      account2: ["/Paulo-MCP-Test"],
      account3: ["/Other"]
    }
  };

  const patch = forgetAccount(s, "account2");

  assert.deepEqual(
    patch.allowedFolderTrees.account3,
    ["/Other"]
  );
});

test("implicit operations are blocked with restricted accounts", async () => {

  const { check } = await import("../src/policy.js");

  const s = {
    ...settings,
    groups: {
      read: true,
      organise: true,
      compose: true
    },
    send: {
      enabled: true,
      allow: ["test@example.invalid"]
    }
  };

  for (const tool of [
    "mail_archive",
    "mail_draft",
    "mail_compose",
    "mail_send"
  ]) {
    assert.throws(
      () => check(tool, { account: "account1" }, s),
      { code: "refused" }
    );
  }
});

test("disabled restricted account does not block implicit operations", async () => {

  const { check } = await import("../src/policy.js");

  const s = {
    ...settings,
    accounts: {
      account1: true,
      account2: false
    },
    groups: {
      read: true,
      organise: true,
      compose: true
    }
  };

  assert.doesNotThrow(
    () => check("mail_archive", {
      account: "account1"
    }, s)
  );
});

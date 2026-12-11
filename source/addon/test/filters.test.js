/*
 * MCP for Thunderbird - Paulo Edition
 * Filter inspection security tests.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { install, fetchFrom } from "./mocks/messenger.js";
import { save } from "../src/settings.js";
import { HANDLERS } from "../src/rpc.js";
import "../src/handlers/filters.js";

let calls;

beforeEach(async () => {
  install();
  globalThis.fetch = fetchFrom({});
  calls = [];

  globalThis.messenger.accounts.list = async () => [
    { id: "local", name: "Local Folders", type: "none" },
    { id: "gmail", name: "Gmail", type: "imap" }
  ];

  globalThis.messenger.pauloFilters = {

    async list(account) {
      calls.push(["list", account]);

      return {
        account,
        count: 1,
        filters: [
          { name: "Teste Paulo MCP", enabled: true }
        ]
      };
    },

    async read(account, name) {
      calls.push(["read", account, name]);

      return {
        account,
        name,
        conditions: [],
        actions: [
          {
            type: 1,
            targetFolderUri: "mailbox://local/Archive"
          },
          {
            type: 1,
            targetFolderUri: "imap://gmail/Private"
          },
          {
            type: 99,
            customId: "custom-test",
            value: "private-reference"
          }
        ]
      };
    }
  };

  await save({
    accounts: { local: true, gmail: false },
    groups: { read: true },
    excludedFolders: [],
    knownFolders: {},
    paused: false
  });
});

test("Local Folders can be inspected with Gmail disabled", async () => {
  const r = await HANDLERS.filter_list({ account: "local" });

  assert.equal(r.count, 1);
  assert.deepEqual(calls, [["list", "local"]]);
});

test("disabled Gmail account is refused", async () => {
  await assert.rejects(
    HANDLERS.filter_list({ account: "gmail" }),
    e => e.code === "not_enabled"
  );

  assert.equal(calls.length, 0);
});

test("missing account is refused", async () => {
  await assert.rejects(
    HANDLERS.filter_list({}),
    e => e.code === "invalid_argument"
  );

  assert.equal(calls.length, 0);
});

test("paused MCP refuses filter inspection", async () => {
  await save({ paused: true });

  await assert.rejects(
    HANDLERS.filter_list({ account: "local" }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("disabled read group refuses filter inspection", async () => {
  await save({ groups: { read: false } });

  await assert.rejects(
    HANDLERS.filter_list({ account: "local" }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("exclusions in Gmail do not block Local Folders", async () => {
  await save({
    excludedFolders: [
      { accountId: "gmail", path: "/Private" }
    ]
  });

  const r = await HANDLERS.filter_list({ account: "local" });

  assert.equal(r.count, 1);
});

test("exclusions in selected account block inspection", async () => {
  await save({
    excludedFolders: [
      { accountId: "local", path: "/Private" }
    ]
  });

  await assert.rejects(
    HANDLERS.filter_list({ account: "local" }),
    e => e.code === "excluded"
  );

  assert.equal(calls.length, 0);
});

test("folder review restrictions block selected account", async () => {
  await save({
    knownFolders: {
      local: { "/Archive": true }
    }
  });

  await assert.rejects(
    HANDLERS.filter_list({ account: "local" }),
    e => e.code === "excluded"
  );

  assert.equal(calls.length, 0);
});

test("unvalidated destinations and custom values are hidden", async () => {
  const r = await HANDLERS.filter_read({
    account: "local",
    name: "Teste Paulo MCP"
  });

  for (const action of r.actions.slice(0, 2)) {
    assert.equal("targetFolderUri" in action, false);
    assert.equal(action.destinationPendingValidation, true);
  }

  assert.equal("value" in r.actions[2], false);
  assert.equal(r.actions[2].valuePendingValidation, true);
});

test("filter read requires an exact nonempty name", async () => {
  await assert.rejects(
    HANDLERS.filter_read({ account: "local", name: "" }),
    e => e.code === "invalid_argument"
  );

  assert.equal(calls.length, 0);
});

function mockDestination(account, path, folders) {
  globalThis.messenger.pauloFilters.read = async () => ({
    account: "local",
    name: "Teste Paulo MCP",
    conditions: [],
    actions: [{
      type: 1,
      targetFolderUri: "native-test-uri",
      destination: {
        account,
        path,
        name: path.split("/").at(-1)
      }
    }]
  });

  globalThis.messenger.folders.query = async () => folders;
}

function testFolder(accountId, path) {
  return {
    accountId,
    path,
    name: path.split("/").at(-1)
  };
}

async function readAction() {
  const r = await HANDLERS.filter_read({
    account: "local",
    name: "Teste Paulo MCP"
  });

  assert.equal("targetFolderUri" in r.actions[0], false);

  return r.actions[0];
}

test("authorised Local Folders destination is visible", async () => {
  mockDestination("local", "/Archive", [
    testFolder("local", "/Archive")
  ]);

  const action = await readAction();

  assert.deepEqual(action.destination, {
    account: "local",
    path: "/Archive",
    name: "Archive"
  });
});

test("new Local Folders subfolder is authorised automatically", async () => {
  const path = "/Archive/Nova Pasta";

  mockDestination("local", path, [
    testFolder("local", path)
  ]);

  const action = await readAction();

  assert.equal(action.destination.path, path);
});

test("disabled Gmail destination remains hidden", async () => {
  mockDestination("gmail", "/Private", [
    testFolder("gmail", "/Private")
  ]);

  const action = await readAction();

  assert.equal("destination" in action, false);
  assert.equal(action.destinationPendingValidation, true);
});

test("enabled Gmail destination is visible", async () => {
  await save({ accounts: { local: true, gmail: true } });

  mockDestination("gmail", "/Archive", [
    testFolder("gmail", "/Archive")
  ]);

  const action = await readAction();

  assert.equal(action.destination.account, "gmail");
});

test("excluded destination remains hidden", async () => {
  await save({
    accounts: { local: true, gmail: true },
    excludedFolders: [
      { accountId: "gmail", path: "/Private" }
    ]
  });

  mockDestination("gmail", "/Private/Subfolder", [
    testFolder("gmail", "/Private/Subfolder")
  ]);

  const action = await readAction();

  assert.equal("destination" in action, false);
});

test("missing destination remains hidden", async () => {
  mockDestination("local", "/Missing", []);

  const action = await readAction();

  assert.equal("destination" in action, false);
});

test("ambiguous destination remains hidden", async () => {
  mockDestination("local", "/Archive", [
    testFolder("local", "/Archive"),
    testFolder("local", "/Archive")
  ]);

  const action = await readAction();

  assert.equal("destination" in action, false);
});

test("virtual destination remains hidden", async () => {
  mockDestination("local", "/Virtual", [
    {
      ...testFolder("local", "/Virtual"),
      isVirtual: true
    }
  ]);

  const action = await readAction();

  assert.equal("destination" in action, false);
});

test("destination permission revoked during lookup", async () => {
  await save({ accounts: { local: true, gmail: true } });

  mockDestination("gmail", "/Archive", []);

  globalThis.messenger.folders.query = async () => {
    await save({
      accounts: { local: true, gmail: false }
    });

    return [testFolder("gmail", "/Archive")];
  };

  const action = await readAction();

  assert.equal("destination" in action, false);
});

function creationArgs() {
  return {
    account: "local",
    name: "Novo filtro experimental",
    conditions: [
      {
        field: "from",
        op: "is",
        value: "investigador@example.invalid"
      }
    ],
    match: "all",
    actions: [
      { type: "move", folder: "/Archive" }
    ]
  };
}

function mockCreation() {

  globalThis.messenger.folders.query = async ({ accountId }) => [
    testFolder(accountId, "/Archive")
  ];

  globalThis.messenger.pauloFilters.resolveFolder =
    async (account, path) => ({
      account,
      path,
      uri: "native-test-uri"
    });

  globalThis.messenger.pauloFilters.create =
    async (account, spec) => {

      calls.push(["create", account, spec]);

      return {
        created: true,
        account,
        name: spec.name,
        enabled: false,
        type: 16
      };
    };
}

test("filter creation in authorised Local Folders succeeds", async () => {
  mockCreation();

  const r = await HANDLERS.filter_create(creationArgs());

  assert.equal(r.created, true);
  assert.equal(r.enabled, false);
  assert.equal(calls.length, 1);

  const spec = calls[0][2];

  assert.equal(spec.match, "all");
  assert.equal(spec.actions[0].destinationAccount, "local");
  assert.equal(spec.actions[0].destinationPath, "/Archive");
  assert.equal(spec.actions[0].targetFolderUri, "native-test-uri");
});

test("read-only permission refuses filter creation", async () => {
  mockCreation();
  await save({ groups: { organise: false } });

  await assert.rejects(
    HANDLERS.filter_create(creationArgs()),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("paused MCP refuses filter creation", async () => {
  mockCreation();
  await save({ paused: true });

  await assert.rejects(
    HANDLERS.filter_create(creationArgs()),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("disabled source account refuses filter creation", async () => {
  mockCreation();

  const args = creationArgs();
  args.account = "gmail";

  await assert.rejects(
    HANDLERS.filter_create(args),
    e => e.code === "not_enabled"
  );

  assert.equal(calls.length, 0);
});

test("disabled destination account refuses filter creation", async () => {
  mockCreation();

  const args = creationArgs();
  args.actions[0].destination_account = "gmail";

  await assert.rejects(
    HANDLERS.filter_create(args),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("authorised cross-account filter destination succeeds", async () => {
  mockCreation();
  await save({ accounts: { local: true, gmail: true } });

  const args = creationArgs();
  args.actions[0].destination_account = "gmail";

  const r = await HANDLERS.filter_create(args);

  assert.equal(r.created, true);
  assert.equal(calls[0][2].actions[0].destinationAccount, "gmail");
});

test("excluded destination refuses filter creation", async () => {
  mockCreation();

  await save({
    accounts: { local: true, gmail: true },
    excludedFolders: [
      { accountId: "gmail", path: "/Archive" }
    ]
  });

  const args = creationArgs();
  args.actions[0].destination_account = "gmail";

  await assert.rejects(
    HANDLERS.filter_create(args),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("empty conditions refuse filter creation", async () => {
  mockCreation();

  const args = creationArgs();
  args.conditions = [];

  await assert.rejects(
    HANDLERS.filter_create(args),
    e => e.code === "invalid_argument"
  );

  assert.equal(calls.length, 0);
});

test("invalid logical mode refuses filter creation", async () => {
  mockCreation();

  const args = creationArgs();
  args.match = "invalid";

  await assert.rejects(
    HANDLERS.filter_create(args),
    e => e.code === "invalid_argument"
  );

  assert.equal(calls.length, 0);
});

test("delete and forward actions are refused", async () => {
  mockCreation();

  for (const type of ["delete", "forward"]) {

    const args = creationArgs();
    args.actions = [{ type }];

    await assert.rejects(
      HANDLERS.filter_create(args),
      e => e.code === "invalid_argument"
    );
  }

  assert.equal(calls.length, 0);
});

test("changed native destination refuses filter creation", async () => {
  mockCreation();

  globalThis.messenger.pauloFilters.resolveFolder =
    async () => ({
      account: "gmail",
      path: "/Private",
      uri: "unexpected-uri"
    });

  await assert.rejects(
    HANDLERS.filter_create(creationArgs()),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("revoked write permission prevents native creation", async () => {
  mockCreation();

  globalThis.messenger.pauloFilters.resolveFolder =
    async (account, path) => {

      await save({ groups: { organise: false } });

      return {
        account,
        path,
        uri: "native-test-uri"
      };
    };

  await assert.rejects(
    HANDLERS.filter_create(creationArgs()),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("native failure releases the filter write lock", async () => {
  mockCreation();

  globalThis.messenger.pauloFilters.create =
    async () => {
      throw new Error("Simulated native failure");
    };

  await assert.rejects(
    HANDLERS.filter_create(creationArgs()),
    /Simulated native failure/
  );

  mockCreation();

  const r = await HANDLERS.filter_create(creationArgs());

  assert.equal(r.created, true);
});

test("concurrent filter creation is refused", async () => {
  mockCreation();

  let release;
  let entered;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  const started = new Promise(resolve => {
    entered = resolve;
  });

  globalThis.messenger.pauloFilters.create =
    async () => {
      entered();
      await gate;
      return { created: true };
    };

  const first = HANDLERS.filter_create(creationArgs());

  await started;

  try {
    await assert.rejects(
      HANDLERS.filter_create(creationArgs()),
      e => e.code === "refused"
    );
  } finally {
    release();
    await first;
  }
});

function advancedArgs() {
  return {
    account: "local",
    name: "Teste Paulo MCP",
    folder: "/Source"
  };
}

function mockAdvanced() {

  globalThis.messenger.folders.query = async ({ accountId }) => [
    testFolder(accountId, "/Source"),
    testFolder(accountId, "/Archive")
  ];

  const filter = {
    account: "local",
    name: "Teste Paulo MCP",
    enabled: false,
    temporary: false,
    unparseable: false,
    warnings: [],
    actions: [{
      type: 1,
      destination: {
        account: "local",
        path: "/Archive",
        name: "Archive"
      }
    }]
  };

  const preview = {
    account: "local",
    name: "Teste Paulo MCP",
    folder: "/Source",
    enabled: true,
    filterType: 16,
    conditions: [],
    actions: filter.actions,
    scanned: 1,
    matched: 1,
    messages: [{
      key: 1,
      messageId: "test@example.invalid",
      author: "Test",
      subject: "Test"
    }],
    warnings: [],
    executable: true
  };

  Object.assign(globalThis.messenger.pauloFilters, {

    async read() {
      return structuredClone(filter);
    },

    async update(account, name, spec) {
      calls.push(["update", account, name, spec]);
      return { updated: true };
    },

    async addSender(account, name, sender) {
      calls.push(["addSender", account, name, sender]);
      return { added: true };
    },

    async enable(account, name, enabled) {
      calls.push(["enable", account, name, enabled]);
      return { updated: true, enabled };
    },

    async preview() {
      return structuredClone(preview);
    },

    async run(account, name, folder, approved) {

      calls.push(["run", account, name, folder]);

      if (approved !== JSON.stringify(preview)) {
        throw new Error("Preview has changed.");
      }

      return { success: true, processed: 1 };
    }
  });

  return { filter, preview };
}

async function makePreview() {
  return await HANDLERS.filter_run_preview(advancedArgs());
}

function runArgs(preview, confirm = true) {
  return {
    account: "local",
    preview_id: preview.preview_id,
    confirm
  };
}

test("filter update passes only requested properties", async () => {
  mockAdvanced();

  const r = await HANDLERS.filter_update({
    ...advancedArgs(),
    new_name: "Novo nome"
  });

  assert.equal(r.updated, true);

  assert.deepEqual(calls[0], [
    "update", "local", "Teste Paulo MCP",
    { name: "Novo nome" }
  ]);
});

test("empty filter update is refused", async () => {
  mockAdvanced();

  await assert.rejects(
    HANDLERS.filter_update(advancedArgs()),
    e => e.code === "invalid_argument"
  );

  assert.equal(calls.length, 0);
});

test("read-only access refuses advanced filter tools", async () => {
  mockAdvanced();
  await save({ groups: { organise: false } });

  for (const [tool, extra] of [
    ["filter_update", { new_name: "New" }],
    ["filter_add_sender", { sender: "test@example.invalid" }],
    ["filter_enable", { enabled: true }],
    ["filter_run_preview", {}]
  ]) {

    await assert.rejects(
      HANDLERS[tool]({ ...advancedArgs(), ...extra }),
      e => e.code === "refused"
    );
  }

  assert.equal(calls.length, 0);
});

test("add sender to disabled authorised filter", async () => {
  mockAdvanced();

  const r = await HANDLERS.filter_add_sender({
    ...advancedArgs(),
    sender: "new@example.invalid"
  });

  assert.equal(r.added, true);
  assert.equal(calls[0][0], "addSender");
});

test("add sender refuses an enabled filter", async () => {
  const { filter } = mockAdvanced();
  filter.enabled = true;

  await assert.rejects(
    HANDLERS.filter_add_sender({
      ...advancedArgs(),
      sender: "new@example.invalid"
    }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("invalid sender address is refused", async () => {
  mockAdvanced();

  await assert.rejects(
    HANDLERS.filter_add_sender({
      ...advancedArgs(),
      sender: "not-an-address"
    }),
    e => e.code === "invalid_argument"
  );
});

test("activation of authorised filter succeeds", async () => {
  mockAdvanced();

  const r = await HANDLERS.filter_enable({
    ...advancedArgs(),
    enabled: true
  });

  assert.equal(r.enabled, true);
});

test("activation with unsupported action is refused", async () => {
  const { filter } = mockAdvanced();
  filter.actions = [{ type: 999 }];

  await assert.rejects(
    HANDLERS.filter_enable({
      ...advancedArgs(),
      enabled: true
    }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("deactivation remains available for unsupported actions", async () => {
  const { filter } = mockAdvanced();
  filter.actions = [{ type: 999 }];

  const r = await HANDLERS.filter_enable({
    ...advancedArgs(),
    enabled: false
  });

  assert.equal(r.enabled, false);
});

test("activation with unauthorised destination is refused", async () => {
  const { filter } = mockAdvanced();

  filter.actions[0].destination.account = "gmail";

  await assert.rejects(
    HANDLERS.filter_enable({
      ...advancedArgs(),
      enabled: true
    }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("preview returns a temporary execution identifier", async () => {
  mockAdvanced();

  const r = await makePreview();

  assert.equal(r.matched, 1);
  assert.equal(typeof r.preview_id, "string");
  assert.equal(r.expires_in_seconds, 600);
  assert.equal(r.confirmation_required, true);
  assert.equal(calls.length, 0);
});

test("nonexecutable preview cannot issue execution identifier", async () => {
  const { preview } = mockAdvanced();

  preview.executable = false;

  const r = await makePreview();

  assert.equal(r.preview_id, null);
  assert.equal(r.confirmation_required, false);
});

test("execution requires explicit confirmation", async () => {
  mockAdvanced();

  const p = await makePreview();

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p, false)),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("confirmed preview executes exactly once", async () => {
  mockAdvanced();

  const p = await makePreview();

  const r = await HANDLERS.filter_run(runArgs(p));

  assert.equal(r.success, true);
  assert.equal(r.processed, 1);

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 1);
});

test("unknown preview identifier is refused", async () => {
  mockAdvanced();

  await assert.rejects(
    HANDLERS.filter_run({
      account: "local",
      preview_id: "unknown",
      confirm: true
    }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("expired preview is refused", async () => {
  mockAdvanced();

  const p = await makePreview();

  const originalNow = Date.now;
  const future = originalNow() + 601000;

  try {

    Date.now = () => future;

    await assert.rejects(
      HANDLERS.filter_run(runArgs(p)),
      e => e.code === "refused"
    );

  } finally {

    Date.now = originalNow;
  }

  assert.equal(calls.length, 0);
});

test("preview cannot be executed under another account", async () => {
  mockAdvanced();

  const p = await makePreview();

  await assert.rejects(
    HANDLERS.filter_run({
      ...runArgs(p),
      account: "gmail"
    }),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("revoked permissions prevent preview execution", async () => {
  mockAdvanced();

  const p = await makePreview();

  await save({ groups: { organise: false } });

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    e => e.code === "refused"
  );

  assert.equal(calls.length, 0);
});

test("changed messages invalidate an approved snapshot", async () => {
  const { preview } = mockAdvanced();

  const p = await makePreview();

  preview.messages[0].subject = "Changed";

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    /Preview has changed/
  );

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    e => e.code === "refused"
  );
});

test("filter modification invalidates pending previews", async () => {
  mockAdvanced();

  const p = await makePreview();

  await HANDLERS.filter_update({
    ...advancedArgs(),
    description: "Changed"
  });

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    e => e.code === "refused"
  );
});

test("failed execution consumes its preview identifier", async () => {
  mockAdvanced();

  const p = await makePreview();

  globalThis.messenger.pauloFilters.run = async () => {
    throw new Error("Simulated execution failure");
  };

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    /Simulated execution failure/
  );

  await assert.rejects(
    HANDLERS.filter_run(runArgs(p)),
    e => e.code === "refused"
  );
});

test("filter creation accepts authorised Trash and Junk destinations but refuses Outbox descendants", async () => {
  mockCreation();
  messenger.folders.query = async ({ accountId }) => [
    { ...testFolder(accountId, "/Trash"), specialUse: ["trash"] },
    { ...testFolder(accountId, "/Spam"), specialUse: ["junk"] },
    { ...testFolder(accountId, "/Outbox"), specialUse: ["outbox"] },
    testFolder(accountId, "/Outbox/Child")
  ];
  for (const path of ["/Trash", "/Spam"]) {
    const args = creationArgs();
    args.actions = [{ type: "move", folder: path }];
    const result = await HANDLERS.filter_create(args);
    assert.equal(result.created, true);
    assert.equal(result.enabled, false);
  }
  for (const path of ["/Outbox", "/Outbox/Child"]) {
    const args = creationArgs();
    args.actions = [{ type: "move", folder: path }];
    await assert.rejects(HANDLERS.filter_create(args), { code: "refused" });
  }
  assert.equal(calls.length, 2);
});

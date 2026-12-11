import test from "node:test";
import assert from "node:assert/strict";

import { HANDLERS } from "../src/rpc.js";
import "../src/handlers/folders.js";

function fixture() {
  const root = {
    id: "root1",
    accountId: "account1",
    path: "/",
    name: "Local Folders"
  };

  const folders = [
    {
      id: "f1",
      accountId: "account1",
      path: "/Archive",
      name: "Archive"
    },
    {
      id: "f2",
      accountId: "account1",
      path: "/Trash",
      name: "Trash",
      specialUse: ["trash"]
    }
  ];

  const calls = [];

  globalThis.messenger = {
    accounts: {
      get: async () => ({ rootFolder: root })
    },
    folders: {
      query: async ({ accountId } = {}) =>
        folders.filter(f =>
          !accountId || f.accountId === accountId
        ),
      getFolderCapabilities: async () => ({
        canAddSubfolders: true
      }),
      create: async (parentId, name) => {
        calls.push({ parentId, name });

        const parent = [root, ...folders].find(
          f => f.id === parentId
        );

        const created = {
          id: "new" + calls.length,
          accountId: "account1",
          path: parent.path.replace(/\/+$/, "") + "/" + name,
          name
        };

        folders.push(created);
        return created;
      }
    }
  };

  const settings = {
    accounts: { account1: true },
    excludedFolders: [],
    knownFolders: {},
    allowedFolderTrees: {},
    groups: { read: true, organise: true },
    paused: false,
    instance: "0123456789abcdef0123456789abcdef"
  };

  globalThis.messenger.storage = {
    local: {
      get: async () => ({
        settings: structuredClone(settings)
      }),
      set: async value => {
        if (value.settings) {
          Object.assign(settings, value.settings);
        }
      }
    }
  };

  settings.groups = {
    read: true,
    organise: true
  };

  settings.instance =
    "0123456789abcdef0123456789abcdef";

  const stored = {};

  globalThis.messenger.storage = {
    local: {

      get: async key => {

        if (key === "settings") {
          return {
            settings: structuredClone(settings)
          };
        }

        return Object.hasOwn(stored, key)
          ? { [key]: structuredClone(stored[key]) }
          : {};
      },

      set: async values => {

        Object.assign(
          stored, structuredClone(values)
        );
      }
    }
  };

  return { settings, folders, calls };
}

function create(f, args) {
  return HANDLERS.folder_create(
    {
      account: "account1",
      folder: "/",
      name: "Test",
      ...args
    },
    { settings: f.settings }
  );
}

test("Create top-level folder", async () => {
  const f = fixture();
  const r = await create(f, { name: "Historico" });

  assert.equal(r.created, true);
  assert.equal(r.path, "/Historico");
  assert.equal(f.calls.length, 1);
});

test("Create nested folder", async () => {
  const f = fixture();

  const r = await create(f, {
    folder: "/Archive",
    name: "1998"
  });

  assert.equal(r.path, "/Archive/1998");
});

test("Accept Portuguese folder names", async () => {
  const f = fixture();

  const r = await create(f, {
    name: "Correspondência científica"
  });

  assert.equal(r.path, "/Correspondência científica");
});

test("Refuse duplicate folder", async () => {
  const f = fixture();

  await assert.rejects(
    create(f, { name: "Archive" })
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse disabled account", async () => {
  const f = fixture();
  f.settings.accounts.account1 = false;

  await assert.rejects(create(f, {}));
  assert.equal(f.calls.length, 0);
});

test("Refuse excluded parent", async () => {
  const f = fixture();

  f.settings.excludedFolders = [
    { accountId: "account1", path: "/Archive" }
  ];

  await assert.rejects(
    create(f, { folder: "/Archive" })
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse protected Trash folder", async () => {
  const f = fixture();

  await assert.rejects(
    create(f, { folder: "/Trash" })
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse invalid folder names", async () => {
  const f = fixture();

  for (const name of [
    "", " ", ".", "..", "A/B", "A\\B",
    " leading", "trailing ", "A\nB"
  ]) {
    await assert.rejects(create(f, { name }));
  }

  assert.equal(f.calls.length, 0);
});

test("Refuse nonexistent parent", async () => {
  const f = fixture();

  await assert.rejects(
    create(f, { folder: "/Nonexistent" })
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse parent without subfolder capability", async () => {
  const f = fixture();

  globalThis.messenger.folders.getFolderCapabilities =
    async () => ({ canAddSubfolders: false });

  await assert.rejects(create(f, {}));
  assert.equal(f.calls.length, 0);
});

// ---- Hierarchy operation tests ----

function hierarchyFixture() {
  const f = fixture();

  f.folders.push(
    {
      id: "f3",
      accountId: "account1",
      path: "/Archive/1998",
      name: "1998"
    },
    {
      id: "f4",
      accountId: "account1",
      path: "/Destination",
      name: "Destination"
    }
  );

  const api = globalThis.messenger.folders;

  api.getFolderCapabilities = async () => ({
    canAddSubfolders: true,
    canBeRenamed: true,
    canBeDeleted: true
  });

  api.rename = async (id, name) => {
    const source = f.folders.find(x => x.id === id);
    const old = source.path;
    const path =
      old.slice(0, old.lastIndexOf("/")) + "/" + name;

    f.calls.push({ operation: "rename", id, name });

    for (const item of f.folders) {
      if (item.path === old ||
          item.path.startsWith(old + "/")) {
        item.path = path + item.path.slice(old.length);
      }
    }

    source.name = name;
    return { ...source };
  };

  function transfer(id, targetId, copy) {
    const source = f.folders.find(x => x.id === id);
    const target = targetId === "root1"
      ? { path: "/", accountId: "account1" }
      : f.folders.find(x => x.id === targetId);

    const old = source.path;
    const path =
      target.path.replace(/\/+$/, "") + "/" + source.name;

    f.calls.push({
      operation: copy ? "copy" : "move",
      id,
      targetId
    });

    const tree = f.folders.filter(x =>
      x.accountId === source.accountId &&
      (x.path === old || x.path.startsWith(old + "/"))
    );

    if (copy) {
      const copied = tree.map(x => ({
        ...x,
        id: "copy-" + x.id,
        accountId: target.accountId,
        path: path + x.path.slice(old.length)
      }));

      f.folders.push(...copied);
      return copied[0];
    }

    for (const item of tree) {
      item.path = path + item.path.slice(old.length);
    }

    return { ...source };
  }

  api.move = async (id, targetId) =>
    transfer(id, targetId, false);

  api.copy = async (id, targetId) =>
    transfer(id, targetId, true);

  return f;
}

function operate(f, tool, args = {}) {
  return HANDLERS[tool](
    {
      account: "account1",
      folder: "/Archive",
      ...args
    },
    { settings: f.settings }
  );
}

test("Rename folder and preserve descendants", async () => {
  const f = hierarchyFixture();

  const r = await operate(f, "folder_rename", {
    name: "Historico"
  });

  assert.equal(r.success, true);
  assert.equal(r.old_path, "/Archive");
  assert.equal(r.new_path, "/Historico");

  assert.ok(f.folders.some(
    x => x.path === "/Historico/1998"
  ));
});

test("Rename refuses existing destination", async () => {
  const f = hierarchyFixture();

  await assert.rejects(operate(f, "folder_rename", {
    name: "Destination"
  }));

  assert.equal(f.calls.length, 0);
});

test("Rename refuses account root", async () => {
  const f = hierarchyFixture();

  await assert.rejects(operate(f, "folder_rename", {
    folder: "/",
    name: "Invalid"
  }));

  assert.equal(f.calls.length, 0);
});

test("Rename refuses special folder", async () => {
  const f = hierarchyFixture();

  await assert.rejects(operate(f, "folder_rename", {
    folder: "/Trash",
    name: "Invalid"
  }));

  assert.equal(f.calls.length, 0);
});

test("Move complete folder hierarchy", async () => {
  const f = hierarchyFixture();

  const r = await operate(f, "folder_move", {
    destination: "/Destination"
  });

  assert.equal(r.new_path, "/Destination/Archive");

  assert.ok(f.folders.some(
    x => x.path === "/Destination/Archive/1998"
  ));

  assert.ok(!f.folders.some(
    x => x.path === "/Archive/1998"
  ));
});

test("Copy preserves original hierarchy", async () => {
  const f = hierarchyFixture();

  const r = await operate(f, "folder_copy", {
    destination: "/Destination"
  });

  assert.equal(r.new_path, "/Destination/Archive");

  assert.ok(f.folders.some(
    x => x.path === "/Archive/1998"
  ));

  assert.ok(f.folders.some(
    x => x.path === "/Destination/Archive/1998"
  ));
});

test("Refuse moving hierarchy into itself", async () => {
  const f = hierarchyFixture();

  await assert.rejects(operate(f, "folder_move", {
    destination: "/Archive/1998"
  }));

  assert.equal(f.calls.length, 0);
});

test("Refuse copying hierarchy into itself", async () => {
  const f = hierarchyFixture();

  await assert.rejects(operate(f, "folder_copy", {
    destination: "/Archive"
  }));

  assert.equal(f.calls.length, 0);
});

test("Refuse destination inside Trash", async () => {
  const f = hierarchyFixture();

  await assert.rejects(operate(f, "folder_move", {
    destination: "/Trash"
  }));

  assert.equal(f.calls.length, 0);
});

test("Protect excluded descendants", async () => {
  const f = hierarchyFixture();

  f.settings.excludedFolders = [
    { accountId: "account1", path: "/Archive/1998" }
  ];

  for (const tool of [
    "folder_rename", "folder_move", "folder_copy"
  ]) {
    await assert.rejects(operate(f, tool, {
      name: "Historico",
      destination: "/Destination"
    }));
  }

  assert.equal(f.calls.length, 0);
});

test("Protect excluded destination", async () => {
  const f = hierarchyFixture();

  f.settings.excludedFolders = [
    { accountId: "account1", path: "/Destination" }
  ];

  await assert.rejects(operate(f, "folder_move", {
    destination: "/Destination"
  }));

  assert.equal(f.calls.length, 0);
});

test("Move nested folder to account root", async () => {
  const f = hierarchyFixture();

  const r = await operate(f, "folder_move", {
    folder: "/Archive/1998",
    destination: "/"
  });

  assert.equal(r.new_path, "/1998");
});

test("Refuse rename without native capability", async () => {
  const f = hierarchyFixture();

  globalThis.messenger.folders.getFolderCapabilities =
    async () => ({ canBeRenamed: false });

  await assert.rejects(operate(f, "folder_rename", {
    name: "Historico"
  }));

  assert.equal(f.calls.length, 0);
});

// ---- Additional safety tests ----

test("Allow creation of a previously unseen path", async () => {
  const f = fixture();

  f.settings.knownFolders = {
    account1: {
      "/Archive": true,
      "/Trash": true
    }
  };

  const r = await create(f, {
    name: "Nova pasta"
  });

  assert.equal(r.path, "/Nova pasta");
});

test("Refuse explicitly excluded future path", async () => {
  const f = fixture();

  f.settings.excludedFolders = [
    { accountId: "account1", path: "/Reserved" }
  ];

  await assert.rejects(
    create(f, { name: "Reserved" }),
    { code: "excluded" }
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse creation inside an unseen existing folder", async () => {
  const f = fixture();

  f.settings.knownFolders = {
    account1: { "/Trash": true }
  };

  await assert.rejects(
    create(f, { folder: "/Archive" }),
    { code: "excluded" }
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse concurrent folder operations", async () => {
  const f = fixture();

  let release;
  let entered;

  const started = new Promise(resolve => {
    entered = resolve;
  });

  const gate = new Promise(resolve => {
    release = resolve;
  });

  const original = globalThis.messenger.folders.create;

  globalThis.messenger.folders.create =
    async (...args) => {
      entered();
      await gate;
      return original(...args);
    };

  const first = create(f, { name: "First" });

  try {
    let timer;

    try {

      await Promise.race([
        started,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(
              new Error("Native create did not start")
            ),
            1000
          );
        })
      ]);

    } finally {

      clearTimeout(timer);
    }

    await assert.rejects(
      create(f, { name: "Second" }),
      { code: "refused" }
    );
  } finally {
    release();
    await first;
  }

  assert.equal(f.calls.length, 1);

  const third = await create(f, { name: "Third" });

  assert.equal(third.created, true);
  assert.equal(f.calls.length, 2);
});

test("Release operation lock after native API failure", async () => {
  const f = fixture();

  const original = globalThis.messenger.folders.create;

  globalThis.messenger.folders.create = async () => {
    throw new Error("Simulated native failure");
  };

  await assert.rejects(create(f, { name: "First" }));

  globalThis.messenger.folders.create = original;

  const r = await create(f, { name: "Second" });

  assert.equal(r.created, true);
});

// ---- Cross-account hierarchy tests ----

function crossAccountFixture() {

  const f = hierarchyFixture();

  f.settings.accounts.account2 = true;

  f.settings.allowedFolderTrees = {
    account2: ["/Paulo-MCP-Test"]
  };

  f.folders.push(
    {
      id: "sapo-test",
      accountId: "account2",
      path: "/Paulo-MCP-Test",
      name: "Paulo-MCP-Test"
    },
    {
      id: "sapo-inbox",
      accountId: "account2",
      path: "/INBOX",
      name: "INBOX",
      specialUse: ["inbox"]
    },
    {
      id: "sapo-child",
      accountId: "account2",
      path: "/Paulo-MCP-Test/Scientific",
      name: "Scientific"
    }
  );

  return f;
}

test("Copy hierarchy from local account to SAPO", async () => {

  const f = crossAccountFixture();

  const r = await operate(f, "folder_copy", {
    destination_account: "account2",
    destination: "/Paulo-MCP-Test"
  });

  assert.equal(r.success, true);
  assert.equal(r.source_account, "account1");
  assert.equal(r.destination_account, "account2");
  assert.equal(r.integrity_verified, false);

  assert.equal(
    r.new_path,
    "/Paulo-MCP-Test/Archive"
  );

  assert.ok(f.folders.some(x =>
    x.accountId === "account2" &&
    x.path === "/Paulo-MCP-Test/Archive/1998"
  ));

  assert.ok(f.folders.some(x =>
    x.accountId === "account1" &&
    x.path === "/Archive/1998"
  ));
});

test("Copy hierarchy from SAPO to local account", async () => {

  const f = crossAccountFixture();

  const r = await operate(f, "folder_copy", {
    account: "account2",
    folder: "/Paulo-MCP-Test/Scientific",
    destination_account: "account1",
    destination: "/Destination"
  });

  assert.equal(r.success, true);
  assert.equal(r.destination_account, "account1");

  assert.ok(f.folders.some(x =>
    x.accountId === "account1" &&
    x.path === "/Destination/Scientific"
  ));

  assert.ok(f.folders.some(x =>
    x.accountId === "account2" &&
    x.path === "/Paulo-MCP-Test/Scientific"
  ));
});

test("Refuse disabled destination account", async () => {

  const f = crossAccountFixture();

  f.settings.accounts.account2 = false;

  await assert.rejects(
    operate(f, "folder_copy", {
      destination_account: "account2",
      destination: "/Paulo-MCP-Test"
    }),
    { code: "not_enabled" }
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse SAPO destination outside authorised tree", async () => {

  const f = crossAccountFixture();

  await assert.rejects(
    operate(f, "folder_copy", {
      destination_account: "account2",
      destination: "/INBOX"
    }),
    { code: "excluded" }
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse SAPO source outside authorised tree", async () => {

  const f = crossAccountFixture();

  await assert.rejects(
    operate(f, "folder_copy", {
      account: "account2",
      folder: "/INBOX",
      destination_account: "account1",
      destination: "/Destination"
    }),
    { code: "excluded" }
  );

  assert.equal(f.calls.length, 0);
});

test("Cross-account folder movement remains disabled", async () => {

  const f = crossAccountFixture();

  await assert.rejects(
    operate(f, "folder_move", {
      destination_account: "account2",
      destination: "/Paulo-MCP-Test"
    }),
    { code: "refused" }
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse destination collision in another account", async () => {

  const f = crossAccountFixture();

  f.folders.push({
    id: "collision",
    accountId: "account2",
    path: "/Paulo-MCP-Test/Archive",
    name: "Archive"
  });

  await assert.rejects(
    operate(f, "folder_copy", {
      destination_account: "account2",
      destination: "/Paulo-MCP-Test"
    }),
    { code: "refused" }
  );

  assert.equal(f.calls.length, 0);
});

test("Refuse transfer when destination permission is revoked", async () => {

  const f = crossAccountFixture();

  globalThis.messenger.storage.local.get =
    async () => ({
      settings: {
        ...structuredClone(f.settings),
        accounts: {
          account1: true,
          account2: false
        }
      }
    });

  await assert.rejects(
    operate(f, "folder_copy", {
      destination_account: "account2",
      destination: "/Paulo-MCP-Test"
    }),
    { code: "not_enabled" }
  );

  assert.equal(f.calls.length, 0);
});

// ---- Persistent hierarchy reservation integration ----

async function reserveFolder(
  folder, account = "account1"
) {

  const { prepareTransfer } =
    await import("../src/transfer-journal.js");

  return prepareTransfer({
    operation: "copy",
    message_id: "folder-reservation@example.invalid",

    source: {
      account,
      folder
    },

    destination: {
      account: "hidden-account",
      folder: "/RemoteArchive"
    },

    fingerprint: {
      version: 1,
      algorithm: "SHA-256",
      bytes: 100,
      digest: "a".repeat(64)
    }
  });
}

for (const tool of [
  "folder_rename",
  "folder_move",
  "folder_copy"
]) {

  test(`${tool} refuses reserved descendant`, async () => {

    const f = hierarchyFixture();

    await reserveFolder("/Archive/1998");

    await assert.rejects(
      operate(f, tool, {
        name: "Historico",
        destination: "/Destination"
      }),
      { code: "refused" }
    );

    assert.equal(f.calls.length, 0);
  });
}

test("Folder creation refuses reserved future path", async () => {

  const f = hierarchyFixture();

  await reserveFolder("/Reserved/1998");

  await assert.rejects(
    create(f, { name: "Reserved" }),
    { code: "refused" }
  );

  assert.equal(f.calls.length, 0);
});

test("Folder creation permits unrelated sibling path", async () => {

  const f = hierarchyFixture();

  await reserveFolder("/Archive/1998");

  const r = await create(f, {
    name: "Unrelated"
  });

  assert.equal(r.created, true);
  assert.equal(f.calls.length, 1);
});

for (const tool of [
  "folder_move",
  "folder_copy"
]) {

  test(`${tool} refuses reserved prospective destination`, async () => {

    const f = hierarchyFixture();

    await reserveFolder(
      "/Destination/Archive/1998"
    );

    await assert.rejects(
      operate(f, tool, {
        destination: "/Destination"
      }),
      { code: "refused" }
    );

    assert.equal(f.calls.length, 0);
  });
}

test("Rename refuses a reserved prospective destination", async () => {

  const f = hierarchyFixture();

  await reserveFolder("/Historico/1998");

  await assert.rejects(
    operate(f, "folder_rename", {
      name: "Historico"
    }),
    { code: "refused" }
  );

  assert.equal(f.calls.length, 0);
});

test("All folder writes refuse active transfer", async () => {

  const { withTransferLock } =
    await import("../src/transfer-lock.js");

  const f = hierarchyFixture();

  await withTransferLock(async () => {

    await assert.rejects(
      create(f, { name: "New" }),
      { code: "refused" }
    );

    for (const tool of [
      "folder_rename",
      "folder_move",
      "folder_copy"
    ]) {

      await assert.rejects(
        operate(f, tool, {
          name: "Historico",
          destination: "/Destination"
        }),
        { code: "refused" }
      );
    }
  });

  assert.equal(f.calls.length, 0);
});

test("Active native folder write excludes transfer execution", async () => {

  const { withTransferLock } =
    await import("../src/transfer-lock.js");

  const { nativeOrganisationPending } =
    await import("../src/transfer-native.js");

  const f = hierarchyFixture();

  const original = messenger.folders.create;

  let release;
  let entered;

  const gate = new Promise(resolve => {
    release = resolve;
  });

  const started = new Promise(resolve => {
    entered = resolve;
  });

  messenger.folders.create = async (...args) => {

    entered();

    await gate;

    return original(...args);
  };

  const operation = create(f, {
    name: "ProtectedWrite"
  });

  let timer;

  try {

    await Promise.race([
      started,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(
            new Error("Native write did not start")
          ),
          1000
        );
      })
    ]);

    assert.equal(nativeOrganisationPending(), 1);

    await assert.rejects(
      () => withTransferLock(async () => {
        assert.fail("Transfer entered during folder write");
      })
    );

  } finally {

    clearTimeout(timer);
    release();
    await operation;
    messenger.folders.create = original;
  }

  assert.equal(nativeOrganisationPending(), 0);

  assert.equal(
    await withTransferLock(async () => "ready"),
    "ready"
  );
});

test("Folder creation refuses revoked permission before native invocation", async () => {

  const f = hierarchyFixture();

  const capabilities =
    messenger.folders.getFolderCapabilities;

  messenger.folders.getFolderCapabilities =
    async (...args) => {

      const result =
        await capabilities(...args);

      f.settings.accounts.account1 = false;

      return result;
    };

  await assert.rejects(
    create(f, { name: "Forbidden" })
  );

  assert.equal(f.calls.length, 0);
});

test("Folder creation refuses an unreadable reservation journal", async () => {

  const f = hierarchyFixture();

  const get = messenger.storage.local.get;

  messenger.storage.local.get = async key => {

    if (key !== "settings") {
      throw new Error("Journal unavailable");
    }

    return get(key);
  };

  await assert.rejects(
    create(f, { name: "Forbidden" }),
    { code: "refused" }
  );

  assert.equal(f.calls.length, 0);
});

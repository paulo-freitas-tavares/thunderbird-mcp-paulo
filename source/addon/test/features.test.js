/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

import { test } from "node:test";
import assert from "node:assert/strict";
import { install } from "./mocks/messenger.js";
import { supported, supportedTools, assertSupported } from "../src/features.js";
import { GROUPS } from "../src/settings.js";
import { ERROR_CODES } from "../src/errors.js";

const ALL = Object.values(GROUPS).flat();

test("Thunderbird 153 and later run every tool", () => {
  install({ release: 153 });
  globalThis.messenger.pauloFilters = {
    async list() {},
    async read() {},
    async create() {},
    async resolveFolder() {},
    async update() {},
    async delete() {},
    async noFolderReferences() {},
    async addSender() {},
    async enable() {},
    async preview() {},
    async run() {}
  };
  assert.deepEqual(supportedTools(ALL), ALL);
  for (const t of ALL) assert.doesNotThrow(() => assertSupported(t));
});

test("Thunderbird 140 ESR runs every tool but mail_draft and mail_send", () => {
  install({ release: 140 });
  globalThis.messenger.pauloFilters = {
    async list() {},
    async read() {},
    async create() {},
    async resolveFolder() {},
    async update() {},
    async delete() {},
    async noFolderReferences() {},
    async addSender() {},
    async enable() {},
    async preview() {},
    async run() {}
  };
  assert.deepEqual(
    supportedTools(ALL),
    ALL.filter((t) => t !== "mail_draft" && t !== "mail_send"),
  );
  assert.equal(supported("mail_compose"), true);
});

test("a tool this Thunderbird cannot run is refused with not_supported", () => {
  install({ release: 140 });
  assert.ok(ERROR_CODES.includes("not_supported"));
  for (const t of ["mail_draft", "mail_send"]) {
    assert.throws(
      () => assertSupported(t),
      (e) => e.code === "not_supported" && /Thunderbird 153 or later/.test(e.message) && /mail_compose/.test(e.message),
    );
  }
});

test("support is read from the API given, not from the version", () => {
  install({ release: 153 });
  const m = { messages: { getHeaders() {} } };
  assert.equal(supported("mail_draft", m), true);
  assert.equal(supported("mail_send", m), true);
  assert.equal(supported("mail_draft", {}), false);
  assert.equal(supported("mail_send", {}), false);
  assert.equal(supported("mail_search", {}), true);
});

test("on 153 mail_send is supported before messages.send is granted", () => {
  // sendMessage appears only with the optional permission; support is
  // read from messages.getHeaders, the sign of 153 or later.
  const mock = install({ release: 153 });
  assert.equal(typeof mock.messenger.messages.sendMessage, "undefined");
  assert.equal(supported("mail_send"), true);
  assert.doesNotThrow(() => assertSupported("mail_send"));
  assert.equal(supported("mail_send", { messages: { sendMessage() {} } }), false);
  mock.grant("messages.send");
  assert.equal(typeof mock.messenger.messages.sendMessage, "function");
  assert.equal(supported("mail_send"), true);
});


test("native filter tools are supported when both methods exist", () => {
  const m = {
    pauloFilters: {
      async list() {},
      async read() {}
    }
  };

  assert.equal(supported("filter_list", m), true);
  assert.equal(supported("filter_read", m), true);
});

test("native filter tools are refused when API is absent", () => {
  install({ release: 153 });
  delete globalThis.messenger.pauloFilters;

  for (const t of ["filter_list", "filter_read"]) {
    assert.equal(supported(t), false);
    assert.throws(
      () => assertSupported(t),
      e => e.code === "not_supported"
    );
  }

  assert.deepEqual(
    supportedTools(["filter_list", "filter_read"]),
    []
  );
});

test("native filter API with list only", () => {
  const m = {
    pauloFilters: { async list() {} }
  };

  assert.equal(supported("filter_list", m), true);
  assert.equal(supported("filter_read", m), false);

  assert.deepEqual(
    supportedTools(["filter_list", "filter_read"], m),
    ["filter_list"]
  );
});

test("native filter API with read only", () => {
  const m = {
    pauloFilters: { async read() {} }
  };

  assert.equal(supported("filter_list", m), false);
  assert.equal(supported("filter_read", m), true);

  assert.deepEqual(
    supportedTools(["filter_list", "filter_read"], m),
    ["filter_read"]
  );
});


test("filter creation requires both native methods", () => {
  for (const api of [
    {},
    { create() {} },
    { resolveFolder() {} }
  ]) {
    assert.equal(
      supported("filter_create", { pauloFilters: api }),
      false
    );
  }

  assert.equal(
    supported("filter_create", {
      pauloFilters: {
        create() {},
        resolveFolder() {}
      }
    }),
    true
  );
});


test("advanced filter tools require their native methods", () => {

  const requirements = {
    filter_update: ["update"],
    filter_delete: ["read", "delete"],
    filter_add_sender: ["read", "addSender"],
    filter_enable: ["read", "enable"],
    filter_run_preview: ["preview"],
    filter_run: ["preview", "run"]
  };

  for (const [tool, methods] of Object.entries(requirements)) {

    const api = Object.fromEntries(
      methods.map(method => [method, async () => {}])
    );

    assert.equal(
      supported(tool, { pauloFilters: api }),
      true
    );

    for (const method of methods) {

      const incomplete = { ...api };
      delete incomplete[method];

      assert.equal(
        supported(tool, { pauloFilters: incomplete }),
        false
      );
    }
  }
});

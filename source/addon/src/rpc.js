/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Tool call dispatch: policy check, handler, activity log, error mapping.

import { isToolError } from "./errors.js";
import { load, groupOf } from "./settings.js";
import { check } from "./policy.js";
import { append } from "./log.js";
import { decodeId } from "./ids.js";
import { PAUSED_MESSAGE } from "./policy.js";
import { assertSupported } from "./features.js";

// HANDLERS maps a tool name to async (args, ctx) => content. The handler
// modules fill it in.
export const HANDLERS = Object.create(null);

const SAVE = Symbol("save");

// withSave makes a handler result that also asks the host to write a file
// ({name, data} with data base64) into the attachment folder.
export function withSave(content, save) {
  return { [SAVE]: save, content };
}

const GENERIC = "Thunderbird could not complete the request.";
// GENERIC_OFFLINE names the likely cause when Thunderbird is in Work
// Offline mode, which the background page's navigator.onLine follows.
const GENERIC_OFFLINE = "Thunderbird could not complete the request. Thunderbird is offline; turn off Work Offline in Thunderbird and try again.";
const generic = () => (globalThis.navigator?.onLine === false ? GENERIC_OFFLINE : GENERIC);

const MAX_TARGETS = 20;
const MAX_TARGET_CHARS = 200;

function validId(id) {
  try {
    decodeId(id);
    return true;
  } catch {
    return false;
  }
}

// targets lists what the call names: opaque ids that decode (anything else
// is logged as "<invalid>") and the folder path; at most 20 entries of at
// most 200 characters each.
function targetsOf(args) {
  const t = [];
  if (!args || typeof args !== "object") return t;
  const ids = [];
  if ("id" in args) ids.push(args.id);
  if (Array.isArray(args.ids)) ids.push(...args.ids);
  for (const id of ids) t.push(validId(id) ? id : "<invalid>");
  if (typeof args.folder === "string") t.push(args.folder);

  if (typeof args.destination_account === "string")
    t.push("destination_account: " + args.destination_account);
  if (typeof args.retention_folder === "string")
    t.push("retention_folder: " + args.retention_folder);
  if (typeof args.destination === "string")
    t.push("destination: " + args.destination);
  if (typeof args.name === "string")
    t.push("name: " + args.name);
  return t.slice(0, MAX_TARGETS).map((x) => x.slice(0, MAX_TARGET_CHARS));
}

// resolveAccountName maps an account given by name to its id, so policy
// and handlers see ids only. Unknown names are left for policy to refuse.
async function resolveAccountName(args, s) {

  if (!args) return args;

  const result = { ...args };

  let accounts = null;

  for (const key of ["account", "destination_account"]) {

    const value = result[key];

    if (typeof value !== "string" ||
        Object.hasOwn(s.accounts || {}, value)) {
      continue;
    }

    accounts ??= await globalThis.messenger.accounts.list(false);

    const want = value.toLowerCase();

    const hits = accounts.filter(a =>
      typeof a.name === "string" &&
      a.name.toLowerCase() === want
    );

    if (hits.length === 1) {
      result[key] = hits[0].id;
    }
  }

  return result;
}

// withoutNulls drops top-level arguments sent as null: some MCP clients
// send null for every optional argument they leave out, and null means
// "not given" for every tool.
function withoutNulls(args) {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null));
}

export async function dispatch(call) {
  const client = typeof call.client === "string" && call.client ? call.client : "unknown";
  const argsOk = call.args == null || (typeof call.args === "object" && !Array.isArray(call.args));
  let args = argsOk && call.args ? withoutNulls(call.args) : {};
  const targets = targetsOf(args);
  let msg;
  try {
    const s = await load();
    if (s.paused) throw { code: "paused", message: PAUSED_MESSAGE };
    if (!groupOf(call.tool)) throw { code: "invalid_argument", message: "Unknown tool." };
    if (!argsOk) throw { code: "invalid_argument", message: "Arguments must be an object." };
    // A tool this Thunderbird cannot run (features.js) is refused before
    // any policy check, so the answer names the real reason.
    assertSupported(call.tool);
    args = await resolveAccountName(args, s);
    check(call.tool, args, s);
    const handler = HANDLERS[call.tool];
    if (!handler) throw { code: "invalid_argument", message: "This tool is not available in this version of MCP for Thunderbird." };
    const out = await handler(args, { client, settings: s, tool: call.tool });
    msg = { type: "result", id: call.id, ok: true };
    if (out && typeof out === "object" && SAVE in out) {
      msg.content = out.content;
      msg.save = out[SAVE];
    } else {
      msg.content = out === undefined ? null : out;
    }
  } catch (e) {
    const error = isToolError(e) ? { code: e.code, message: e.message } : { code: "thunderbird_error", message: generic() };
    msg = { type: "result", id: call.id, ok: false, error };
  }
  try {
    await append({ time: new Date().toISOString(), client, tool: String(call.tool), targets, outcome: msg.ok ? "ok" : msg.error.code });
  } catch {
    // the log must never fail a call
  }
  return msg;
}

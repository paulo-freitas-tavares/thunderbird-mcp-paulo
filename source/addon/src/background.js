/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Background: keeps the native port to the host open, says hello, answers
// tool calls, keeps the host's tool list current and shows the state in
// the toolbar button. It also keeps excluded folders on their folder when
// Thunderbird reports a rename, move or copy, keeps the list of folders
// seen in accounts with exclusions (exclusions.js), and removes a deleted
// account's settings.
//
// MV3 event page (ruling R6): an open native port keeps the page alive.
// Without one the page suspends after about 30 s and loses its timers, so
// the first reconnect is immediate (docs/SPIKES.md §1) and the backoff is
// capped at 25 s (ruling R17).

import { load, save, update, enabledTools, STORAGE_KEY } from "./settings.js";
import { followFolder, reconcile, forgetAccount } from "./exclusions.js";
import { list as logList, clear as logClear } from "./log.js";
import { dispatch } from "./rpc.js";
import { primeFromEvent } from "./ids.js";
import { supportedTools } from "./features.js";
// Handler modules register themselves in rpc.HANDLERS.
import "./handlers/read.js";
import "./handlers/contacts.js";
import "./handlers/organise.js";
import "./handlers/transfers.js";
import "./handlers/folders.js";
import "./handlers/filters.js";
import "./handlers/compose.js";

export const HOST_NAME = "mcp_for_thunderbird_paulo";
export const PROTOCOL = 1;
export const BACKOFF_SECONDS = Object.freeze([0, 1, 2, 4, 8, 16, 25]);
const REPLY_TIMEOUT_MS = 30_000;
// A call waits at most this long for folder bookkeeping already under way.
const FOLDER_WAIT_MS = 5_000;
const ROTATE_REFUSED = "The host program refused to rotate the access key and now refuses every request. Restart Thunderbird to give it a new key.";

const TOOLBAR = {
  connected: { title: "MCP for Thunderbird: connected", badge: "", color: "#2e7d32" },
  paused: { title: "MCP for Thunderbird: paused", badge: "II", color: "#8a6d00" },
  not_connected: { title: "MCP for Thunderbird: not connected", badge: "!", color: "#b00020" },
  mismatch: { title: "Update needed", badge: "!", color: "#b00020" },
  host_error: { title: "MCP for Thunderbird: host program problem", badge: "!", color: "#b00020" },
  not_installed: { title: "MCP for Thunderbird: host program not installed", badge: "!", color: "#b00020" },
  not_started: { title: "MCP for Thunderbird: host program could not be started", badge: "!", color: "#b00020" },
};

// The review looks replace the connected look while an excluded folder of
// an enabled account names no folder, or a new folder there waits to be
// seen in the options.
const REVIEW_MISSING = {
  title: "MCP for Thunderbird: connected. An excluded folder was not found; check the excluded folders in the options.",
  badge: "!",
  color: "#8a6d00",
};
const REVIEW_NEW = {
  title: "MCP for Thunderbird: connected. A new folder is hidden from AI apps until you check the excluded folders in the options.",
  badge: "!",
  color: "#8a6d00",
};

// Thunderbird's own words when no native messaging manifest names the
// host, and when the manifest's path names no program it can run
// (NativeMessaging.sys.mjs and Subprocess, Thunderbird 153). Other
// failures to start, such as through the Flatpak or Snap portal, give
// other words, so a port that closes twice running before the host said
// anything also counts as a host that could not be started
// (START_FAILURES).
const NO_HOST = /No such native application/;
const BROKEN_HOST = /does not exist, or is not executable/;
const START_FAILURES = 2;

// hostMessage keeps a host-supplied welcome error to one short printable
// line for the toolbar and the pages.
function hostMessage(v) {
  const text = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim() : "";
  return (text || "The host program could not start.").slice(0, 120);
}

const UPDATE_NEEDED = "MCP for Thunderbird and its host program need updating to matching versions.";
const NOT_CONNECTED = "MCP for Thunderbird is not connected to its host program.";
const NOT_INSTALLED = "The host program of MCP for Thunderbird is not installed. Install it, then restart Thunderbird.";
const NOT_STARTED = "The host program of MCP for Thunderbird could not be started. Install it again, then restart Thunderbird.";
const GENERIC = "Thunderbird could not complete the request.";

function b64ToBytes(s) {
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export function createBackground({ setTimeout: setT = globalThis.setTimeout, clearTimeout: clearT = globalThis.clearTimeout } = {}) {
  const m = () => globalThis.messenger;
  let port = null;
  let welcomed = false;
  let endpointPort = null; // the host's HTTP port from the last welcome
  // mismatch stays set until a welcome with our protocol arrives, also
  // across a disconnect: an update is needed either way.
  let mismatch = false;
  let hostError = null; // the last same-protocol welcome ok:false, until a good welcome
  let hostMissing = false; // the last disconnect said the host is not installed, until a welcome
  let startFailures = 0; // ports closed in a row before the host said anything
  let heardFrom = null; // the last port the host sent a message on
  let paused = false;
  let attempt = 0;
  let timer = null;
  let stopped = false;
  let helloSent = false;
  let lastTools = null;
  let toolsSeq = 0;
  let lastDir = null;
  let reqSeq = 0;
  const blobs = new Map(); // blob id -> {chunks: [], done}
  const tokenWaiters = [];
  const clientWaiters = new Map(); // req -> {resolve, reject}
  const listeners = [];
  // Folder bookkeeping (exclusions.js): one step at a time.
  let folderChain = Promise.resolve();
  const missing = new Map(); // enabled account id -> excluded paths not found
  const waiting = new Map(); // enabled account id -> new folders hidden until seen
  let lastWatched = null; // excluded folders, accounts and folders seen last checked
  let thunderbird; // Thunderbird's version, read once

  function on(ev, fn) {
    ev.addListener(fn);
    listeners.push([ev, fn]);
  }

  function state() {
    if (mismatch) return "mismatch";
    if (hostError && (!port || !welcomed)) return "host_error";
    if (hostMissing && !welcomed) return "not_installed";
    if (startFailures >= START_FAILURES && !welcomed) return "not_started";
    if (!port || !welcomed) return "not_connected";
    return paused ? "paused" : "connected";
  }

  async function showState() {
    const st = state();
    const t = st !== "connected" ? TOOLBAR[st] : missing.size > 0 ? REVIEW_MISSING : waiting.size > 0 ? REVIEW_NEW : TOOLBAR[st];
    const action = m().action;
    if (!action) return;
    try {
      await action.setTitle({ title: st === "host_error" ? `MCP for Thunderbird: ${hostError}` : t.title });
      await action.setBadgeText({ text: t.badge });
      if (t.badge) await action.setBadgeBackgroundColor({ color: t.color });
    } catch {
      // the toolbar button is cosmetic
    }
  }

  function send(msg) {
    if (!port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  async function currentTools(s) {
    // Tools this Thunderbird cannot run are never offered (features.js).
    let tools = supportedTools(enabledTools(s));
    if (tools.includes("mail_send")) {
      let granted = false;
      try {
        granted = await m().permissions.contains({ permissions: ["messages.send"] });
      } catch {
        granted = false;
      }
      if (!granted) tools = tools.filter((t) => t !== "mail_send");
    }
    return tools;
  }

  async function connect() {
    timer = null;
    if (stopped) return;
    welcomed = false;
    endpointPort = null;
    helloSent = false;
    let p;
    try {
      p = m().runtime.connectNative(HOST_NAME);
    } catch {
      scheduleReconnect();
      return;
    }
    port = p;
    p.onMessage.addListener((msg) => onMessage(p, msg));
    p.onDisconnect.addListener(() => onDisconnect(p));
    const s = await load();
    paused = s.paused;
    const tools = await currentTools(s);
    const tbVersion = await thunderbirdVersion();
    if (port !== p) return;
    lastTools = JSON.stringify(tools);
    lastDir = s.attachmentDir;
    send({
      type: "hello",
      protocol: PROTOCOL,
      version: m().runtime.getManifest().version,
      instance: s.instance,
      tools,
      attachmentDir: s.attachmentDir,
      thunderbird: tbVersion,
    });
    helloSent = true;
    await showState();
    // Settings may have changed while the hello was being built, before
    // onSettingsChanged could send them: catch up on tools and folder. The
    // folder is read again after the tool check, which waits on
    // Thunderbird: one saved meanwhile must not be overwritten by the one
    // read before.
    await refreshTools(await load());
    syncConfig(await load());
  }

  // thunderbirdVersion is Thunderbird's version for the host's log, or ""
  // when Thunderbird does not say.
  async function thunderbirdVersion() {
    if (thunderbird === undefined) {
      try {
        const info = await m().runtime.getBrowserInfo();
        thunderbird = info && typeof info.version === "string" ? info.version : "";
      } catch {
        thunderbird = "";
      }
    }
    return thunderbird;
  }

  function scheduleReconnect() {
    if (stopped || timer) return;
    const secs = BACKOFF_SECONDS[Math.min(attempt, BACKOFF_SECONDS.length - 1)];
    attempt++;
    timer = setT(connect, secs * 1000);
  }

  function failPending(message) {
    for (const w of tokenWaiters.splice(0)) w.reject(new Error(message));
    for (const [req, w] of clientWaiters) {
      clientWaiters.delete(req);
      w.reject(new Error(message));
    }
  }

  function onDisconnect(p) {
    if (port !== p) return;
    // Thunderbird says why the port closed only as text; a host that is
    // not installed is told apart from one that stopped, and one that
    // never says anything from one that ran.
    const why = p.error ? String(p.error.message) : "";
    hostMissing = NO_HOST.test(why);
    if (hostMissing || heardFrom === p) startFailures = 0;
    else startFailures = BROKEN_HOST.test(why) ? START_FAILURES : startFailures + 1;
    port = null;
    welcomed = false;
    endpointPort = null;
    blobs.clear();
    failPending(NOT_CONNECTED);
    showState();
    scheduleReconnect();
  }

  function onMessage(p, msg) {
    if (port !== p || !msg || typeof msg !== "object") return;
    heardFrom = p;
    switch (msg.type) {
      case "welcome":
        // Another protocol means an update is needed (the host stays up,
        // serving nothing). ok:false on our protocol is a host failure,
        // such as no free port: the host exits and is tried again.
        mismatch = msg.protocol !== PROTOCOL;
        if (!mismatch && msg.ok === false) {
          hostError = hostMessage(msg.error);
          welcomed = false;
          endpointPort = null;
        } else {
          hostError = null;
          hostMissing = false;
          startFailures = 0;
          welcomed = true;
          attempt = 0;
          endpointPort = !mismatch && Number.isInteger(msg.port) && msg.port > 0 && msg.port < 65536 ? msg.port : null;
        }
        showState();
        return;
      case "blob":
        return onBlob(msg);
      case "call":
        // Answer on the port the call came in on; a reply for a closed
        // port is dropped.
        onCall(msg).then((r) => {
          if (port === p) send(r);
        });
        return;
      case "token": {
        const w = tokenWaiters.splice(0);
        for (const x of w) x.resolve({ token: msg.token, url: msg.url });
        return;
      }
      case "clients_result": {
        const w = clientWaiters.get(msg.req);
        if (w) {
          clientWaiters.delete(msg.req);
          w.resolve(Array.isArray(msg.clients) ? msg.clients : []);
        }
        return;
      }
      default:
    }
  }

  function onBlob(msg) {
    if (typeof msg.blob !== "string" || typeof msg.data !== "string") return;
    let b = blobs.get(msg.blob);
    if (!b) {
      b = { chunks: [], done: false, bad: false };
      blobs.set(msg.blob, b);
    }
    try {
      if (msg.seq !== b.chunks.length) throw new Error("out of order");
      b.chunks.push(b64ToBytes(msg.data));
    } catch {
      b.bad = true;
    }
    if (msg.last) b.done = true;
  }

  // withAttachments resolves call.args.attachments[i].blob (an index into
  // call.blobs, ruling R15) to {name, data: Uint8Array}.
  function withAttachments(call) {
    const ids = Array.isArray(call.blobs) ? call.blobs : [];
    const args = call.args;
    if (!args || !Array.isArray(args.attachments)) {
      if (ids.length) throw { code: "invalid_argument", message: "Attachment data was sent without attachments." };
      return call;
    }
    const attachments = args.attachments.map((a) => {
      if (!a || typeof a !== "object" || !Number.isInteger(a.blob)) return a;
      const b = blobs.get(ids[a.blob]);
      if (a.blob < 0 || a.blob >= ids.length || !b || !b.done || b.bad) {
        throw { code: "invalid_argument", message: "Attachment data did not arrive complete." };
      }
      return { name: a.name, data: concat(b.chunks) };
    });
    return { ...call, args: { ...args, attachments } };
  }

  // onCall answers one call. The call's blobs are freed once its
  // attachments are built, whatever the outcome.
  async function onCall(call) {
    const refuse = (error) => ({ type: "result", id: call.id, ok: false, error });
    let ready;
    try {
      if (mismatch) return refuse({ code: "refused", message: UPDATE_NEEDED });
      if (!welcomed) return refuse({ code: "refused", message: "Not connected yet" });
      ready = withAttachments(call);
    } catch (e) {
      return refuse(e && e.code === "invalid_argument" ? { code: e.code, message: e.message } : { code: "thunderbird_error", message: GENERIC });
    } finally {
      for (const id of Array.isArray(call.blobs) ? call.blobs : []) blobs.delete(id);
    }
    try {
      await foldersSettled();
      return await dispatch(ready);
    } catch {
      return refuse({ code: "thunderbird_error", message: GENERIC });
    }
  }

  async function onSettingsChanged(changes, area) {
    if (area !== "local" || !changes[STORAGE_KEY]) return;
    const s = changes[STORAGE_KEY].newValue;
    if (!s) return;
    paused = Boolean(s.paused);
    showState();
    // The folder goes first, before the tool check waits on Thunderbird,
    // so a later change cannot be overtaken by this one.
    syncConfig(s);
    if (watchKey(s) !== lastWatched) folderWork(checkAll);
    await refreshTools(s);
  }

  // ---- excluded folders (exclusions.js) ----

  // folderWork runs one step of folder bookkeeping after the others, so a
  // rename and the check after it never interleave. A failed step is
  // dropped; the next event or check starts again from Thunderbird.
  function folderWork(fn) {
    const next = folderChain.then(fn, fn);
    folderChain = next.catch(() => {});
    return folderChain;
  }

  // foldersSettled lets a call wait for bookkeeping under way.
  async function foldersSettled() {
    let t;
    await Promise.race([folderChain, new Promise((r) => (t = setT(r, FOLDER_WAIT_MS)))]);
    clearT(t);
  }

  // A change to these checks every account again: the options record the
  // folders the user saw in knownFolders, which can clear the toolbar flag.
  const watchKey = (s) => JSON.stringify([s.excludedFolders || [], s.accounts || {}, s.knownFolders || {}]);

  async function foldersOf(accountId) {
    try {
      const list = await m().folders.query({ accountId });
      return Array.isArray(list) ? list : null;
    } catch {
      return null;
    }
  }

  // checkAccount compares one account's exclusions and folders seen with
  // its folders now.
  async function checkAccount(accountId) {
    if (typeof accountId !== "string") return;
    const folders = await foldersOf(accountId);
    if (!folders) return;
    let r = null;
    const s = await update((cur) => {
      r = reconcile(cur, accountId, folders);
      return r.patch;
    });
    const before = `${missing.size},${waiting.size}`;
    const enabled = Boolean(s.accounts && s.accounts[accountId] === true);
    if (enabled && r.missing.length > 0) missing.set(accountId, r.missing);
    else missing.delete(accountId);
    if (enabled && r.unseen.length > 0) waiting.set(accountId, r.unseen);
    else waiting.delete(accountId);
    if (`${missing.size},${waiting.size}` !== before) showState();
  }

  // checkAll checks every account with exclusions or a folders-seen list.
  async function checkAll() {
    const s = await load();
    lastWatched = watchKey(s);
    const ids = new Set(Object.keys(s.knownFolders || {}));
    for (const ex of s.excludedFolders || []) if (ex && typeof ex.accountId === "string") ids.add(ex.accountId);
    for (const id of [...missing.keys()]) if (!ids.has(id)) missing.delete(id);
    for (const id of [...waiting.keys()]) if (!ids.has(id)) waiting.delete(id);
    for (const id of ids) await checkAccount(id);
    showState();
  }

  // onFolderMoved follows a rename, a move or (keep) a copy.
  function onFolderMoved(from, to, keep) {
    if (!from || typeof from.accountId !== "string") return;
    folderWork(async () => {
      const cross = to && typeof to.accountId === "string" && to.accountId !== from.accountId;
      const targetFolders = cross ? await foldersOf(to.accountId) : null;
      if (to) await update((s) => followFolder(s, from, to, { keep, targetFolders }));
      await checkAccount(from.accountId);
      if (cross) await checkAccount(to.accountId);
    });
  }

  function onFolderChanged(f) {
    if (f && typeof f.accountId === "string") folderWork(() => checkAccount(f.accountId));
  }

  function onAccountDeleted(accountId) {
    if (typeof accountId !== "string") return;
    folderWork(async () => {
      await update((s) => forgetAccount(s, accountId));
      missing.delete(accountId);
      waiting.delete(accountId);
      showState();
    });
  }

  // syncConfig tells the host the attachment folder when it differs from
  // the one the host was last given.
  function syncConfig(s) {
    if (port && helloSent && s.attachmentDir !== lastDir) {
      lastDir = s.attachmentDir;
      send({ type: "config", attachmentDir: s.attachmentDir });
    }
  }

  async function refreshTools(s) {
    const seq = ++toolsSeq;
    s = s || (await load());
    const tools = await currentTools(s);
    // A later refresh started while this one waited: it sends the newer list.
    if (seq !== toolsSeq) return;
    const key = JSON.stringify(tools);
    if (port && helloSent && key !== lastTools) {
      lastTools = key;
      send({ type: "tools", tools });
    }
  }

  function waitReply(register, unregister) {
    return new Promise((resolve, reject) => {
      const t = setT(() => {
        unregister();
        reject(new Error("The host program did not answer."));
      }, REPLY_TIMEOUT_MS);
      register({
        resolve: (v) => {
          clearT(t);
          resolve(v);
        },
        reject: (e) => {
          clearT(t);
          reject(e);
        },
      });
    });
  }

  // unusable says why the host cannot serve a UI request now, or null.
  function unusable() {
    if (mismatch) return new Error(UPDATE_NEEDED);
    if (hostMissing && !welcomed) return new Error(NOT_INSTALLED);
    if (startFailures >= START_FAILURES && !welcomed) return new Error(NOT_STARTED);
    if (!port || !welcomed) return new Error(hostError ? `${NOT_CONNECTED} ${hostError}` : NOT_CONNECTED);
    return null;
  }

  function requestToken() {
    const bad = unusable();
    if (bad) return Promise.reject(bad);
    let w;
    const p = waitReply(
      (x) => {
        w = x;
        tokenWaiters.push(x);
      },
      () => {
        const i = tokenWaiters.indexOf(w);
        if (i >= 0) tokenWaiters.splice(i, 1);
      },
    );
    send({ type: "token_request" });
    return p;
  }

  function clientsRequest(type, extra) {
    const bad = unusable();
    if (bad) return Promise.reject(bad);
    const req = `r${++reqSeq}`;
    const p = waitReply(
      (x) => clientWaiters.set(req, x),
      () => clientWaiters.delete(req),
    );
    send({ type, req, ...extra });
    return p;
  }

  const detectClients = () => clientsRequest("clients_detect", {});
  const configureClients = (names) => clientsRequest("clients_configure", { clients: [...names] });

  // rotateToken asks the host for a new access key, then reads the key
  // back: the host handles the two requests in order, so an empty key means
  // it refused the rotation and now refuses every request.
  async function rotateToken() {
    const bad = unusable();
    if (bad) throw bad;
    send({ type: "rotate_token" });
    const { token } = await requestToken();
    if (!token) throw new Error(ROTATE_REFUSED);
    return true;
  }

  // UI pages (setup, options, popup) reach the background through
  // runtime messaging and never touch the native port. The reply is a
  // promise, or undefined for a message that is not ours.
  // getState also names what the user should look at: excluded folders
  // of enabled accounts that were not found, new folders there that stay
  // hidden until the user has seen them in the options, and accounts
  // added since the settings were last saved, which are not enabled.
  async function getState() {
    const st = state();
    const s = await load();
    const out = { state: st, paused: s.paused, missing: [], newFolders: [], newAccounts: [] };
    if (st === "host_error") out.error = hostError;
    let accounts = [];
    try {
      accounts = (await m().accounts.list(false)) || [];
    } catch {
      accounts = [];
    }
    const name = new Map(accounts.map((a) => [a.id, a.name]));
    for (const [id, paths] of missing) for (const path of paths) out.missing.push({ account: name.get(id) || id, path });
    for (const [id, paths] of waiting) for (const path of paths) out.newFolders.push({ account: name.get(id) || id, path });
    if (s.setupDone) out.newAccounts = accounts.filter((a) => !Object.hasOwn(s.accounts || {}, a.id)).map((a) => a.name);
    return out;
  }

  async function setPaused(value) {
    if (typeof value !== "boolean") throw new Error("Paused must be true or false.");
    await save({ paused: value });
    return { paused: value };
  }

  // getEndpoint derives the URL from the port in the host's welcome; it
  // never asks the host for the token.
  async function getEndpoint() {
    if (!port || !welcomed || mismatch || endpointPort === null) throw new Error(NOT_CONNECTED);
    return { url: `http://127.0.0.1:${endpointPort}/mcp` };
  }

  async function listLog(limit) {
    const all = await logList();
    const n = Number.isInteger(limit) && limit > 0 ? limit : all.length;
    return all.slice(-n).reverse();
  }

  const ROUTES = {
    getState: () => getState(),
    setPaused: (msg) => setPaused(msg.paused),
    requestToken: () => requestToken(),
    getEndpoint: () => getEndpoint(),
    detectClients: () => detectClients(),
    configureClients: (msg) => configureClients(Array.isArray(msg.clients) ? msg.clients : []),
    rotateToken: () => rotateToken(),
    listLog: (msg) => listLog(msg.limit),
    clearLog: async () => {
      await logClear();
      return true;
    },
  };

  // ourPage fails closed: only a sender that is this add-on and one of its
  // own pages (moz-extension://<our uuid>/...) is answered.
  function ourPage(sender) {
    const rt = m().runtime;
    if (!sender || typeof sender !== "object" || sender.id !== rt.id) return false;
    return typeof sender.url === "string" && sender.url.startsWith(rt.getURL(""));
  }

  function onRuntimeMessage(msg, sender) {
    if (!msg || typeof msg !== "object" || !ourPage(sender)) return undefined;
    const route = Object.hasOwn(ROUTES, msg.type) ? ROUTES[msg.type] : null;
    return route ? route(msg) : undefined;
  }

  async function onInstalled(details) {
    if (!details || details.reason !== "install") return;
    const s = await load();
    if (s.setupDone) return;
    await m().tabs.create({ url: m().runtime.getURL("ui/setup.html") });
  }

  async function start() {
    stopped = false;
    const rt = m().runtime;
    on(rt.onInstalled, onInstalled);
    on(rt.onStartup, () => {});
    on(rt.onMessage, onRuntimeMessage);
    on(m().storage.onChanged, onSettingsChanged);
    if (m().permissions) {
      on(m().permissions.onAdded, () => refreshTools().catch(() => {}));
      on(m().permissions.onRemoved, () => refreshTools().catch(() => {}));
    }
    // Folder and account events (Thunderbird 91 and 98, so on every
    // supported version), registered here at once so they wake the page.
    const f = m().folders;
    if (f && f.onRenamed) {
      on(f.onRenamed, (from, to) => onFolderMoved(from, to, false));
      on(f.onMoved, (from, to) => onFolderMoved(from, to, false));
      on(f.onCopied, (from, to) => onFolderMoved(from, to, true));
      on(f.onCreated, onFolderChanged);
      on(f.onDeleted, onFolderChanged);
    }
    if (m().accounts && m().accounts.onDeleted) on(m().accounts.onDeleted, onAccountDeleted);
    // Thunderbird's word on moved and copied messages keeps the id cache
    // abreast (ids.js), so a message just moved is found by its new id at
    // once, before a search of its new folder would find it.
    const msgs = m().messages;
    if (msgs && msgs.onMoved) on(msgs.onMoved, primeFromEvent);
    if (msgs && msgs.onCopied) on(msgs.onCopied, primeFromEvent);
    if (f) folderWork(checkAll);
    await connect();
  }

  function stop() {
    stopped = true;
    if (timer) clearT(timer);
    timer = null;
    for (const [ev, fn] of listeners.splice(0)) ev.removeListener(fn);
    if (port) {
      const p = port;
      port = null;
      try {
        p.disconnect();
      } catch {
        // already closed
      }
    }
    blobs.clear();
    failPending(NOT_CONNECTED);
  }

  return {
    start,
    stop,
    state,
    requestToken,
    detectClients,
    configureClients,
    rotateToken,
    blobCount: () => blobs.size,
    // foldersIdle resolves when folder bookkeeping has caught up (tests).
    foldersIdle: () => folderChain,
  };
}

if (!globalThis.MFT_NO_AUTOSTART && globalThis.messenger && globalThis.messenger.runtime) {
  createBackground().start();
}

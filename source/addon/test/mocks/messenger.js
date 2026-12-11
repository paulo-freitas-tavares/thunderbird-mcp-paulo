/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Mock `messenger` API for the add-on tests.
// Derived from the vitalio-sh "thunderbird-cli" extension test mocks
// (test/extension.test.mjs, seed commit 465613d), MIT licence, see NOTICE.
// Extended with native ports, storage.local and onChanged, accounts,
// folders, paged messages.query, action and permissions. Task 11 added
// identities, folder info, date windows and the other query filters,
// oldest-first ordering, never-settling queries, raw sources, attachments
// and address books. Task 12 added getFull (plain and HTML parts, extra
// headers), Task 13 getAttachmentFile and messages.tags.list, Task 16
// saveMessage, import, sendMessage, compose and messengerUtilities, and
// folders.onRenamed and onMoved to fire by hand;
// `release` below 153 takes away what Thunderbird 140 ESR lacks. Message
// lists, the address, junk, me and tag filters, getHeaders and priority
// follow Thunderbird 153.6 (ExtensionMessages.sys.mjs).
// The organise handlers' tests added messages.onMoved and onCopied,
// archive skipping and copying, and folders.getFolderCapabilities.
// Folder and account events, with helpers that rename, move, copy,
// create and delete folders and add and remove accounts, getBrowserInfo
// and permissions.remove came with the folder exclusions that follow
// renames.

export function event() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    fire: (...args) => listeners.map((fn) => fn(...args)),
  };
}

const date = (s) => new Date(s);

// header builds a MessageHeader like the vitalio-sh mock's, in a folder.
export function header(id, folder, extra = {}) {
  return {
    id,
    subject: `Message ${id}`,
    author: "a@example.org",
    date: date("2026-01-01T00:00:00Z"),
    read: false,
    flagged: false,
    junk: false,
    size: 10,
    tags: [],
    priority: "none",
    recipients: [],
    ccList: [],
    bccList: [],
    folder,
    headerMessageId: `m${id}@example.org`,
    ...extra,
  };
}

export class MockPort {
  constructor(name) {
    this.name = name;
    this.sent = [];
    this.error = null;
    this.disconnected = false;
    this.onMessage = event();
    this.onDisconnect = event();
  }
  postMessage(m) {
    if (this.disconnected) throw new Error("Attempt to postMessage on disconnected port");
    this.sent.push(JSON.parse(JSON.stringify(m)));
  }
  disconnect() {
    this.disconnected = true;
  }
  // test helpers
  receive(m) {
    return this.onMessage.fire(m, this);
  }
  drop(message = "host exited") {
    this.disconnected = true;
    this.error = { message };
    this.onDisconnect.fire(this);
  }
  sentOfType(type) {
    return this.sent.filter((m) => m.type === type);
  }
}

// SPECIAL_USES is Thunderbird's MailFolderSpecialUse enum (schemas/folders.json
// in omni.ja, the same in 140 ESR, 153 and 159). folders.query rejects any
// other value, as Thunderbird's schema validation does, and so does a
// fixture that gives a folder one.
export const SPECIAL_USES = Object.freeze(["inbox", "drafts", "sent", "trash", "templates", "archives", "junk", "outbox"]);

function checkSpecialUse(uses, where) {
  for (const [i, u] of (uses || []).entries()) {
    if (!SPECIAL_USES.includes(u)) {
      throw new Error(`Type error for parameter ${where} (Error processing specialUse.${i}: Invalid enumeration value ${JSON.stringify(u)})`);
    }
  }
}

// createMessenger returns a fresh mock. `accounts` is a list of
// {id, name, type, identities?, folders: [path, ...], specialUse?: {path: [use]},
// draftsIn?: account id whose Drafts folder saveMessage uses,
// favorites?: [path, ...], folderInfo?: {path: {newMessageCount, quota, lastUsed, ...}},
// noMessages?: [path, ...], noDelete?: [path, ...]}; a noMessages folder
// cannot hold messages (getFolderCapabilities says canAddMessages: false),
// and a noDelete folder cannot delete them (canDeleteMessages: false).
// accounts.getDefault gives the account `defaultAccount` names (an id), or
// none when it is not given. A folder may also be {path, isVirtual?,
// isTag?, isUnified?}.
// `books` is a list of {id, name, remote?, contacts: [vCard string, ...],
// lists?: [{name, nickName?, members: [vCard string, ...]}]}.
export function createMessenger({ accounts = [], manifest = { version: "0.0.0", manifest_version: 3 }, granted = [], books = [], release = 153, defaultAccount = null } = {}) {
  const local = new Map();
  const onChanged = event();
  const ports = [];
  const tabs = [];
  const actionState = { badgeText: "", title: "", badgeColor: null };
  const perms = new Set(granted);
  const requested = [];
  const removed = [];
  const denyRequests = { value: false };
  let optionsOpened = 0;

  const folderList = [];
  // folder id -> extra MailFolderInfo fields
  const folderInfo = new Map();
  const noMessages = new Set();
  const noDelete = new Set();
  const newFolder = (accountId, path, flags = {}, specialUse = []) => ({
    id: `${accountId}:/${path}`,
    accountId,
    path,
    name: path.split("/").pop(),
    isRoot: false,
    ...flags,
    specialUse,
  });
  for (const a of accounts) {
    for (const entry of a.folders || []) {
      const { path, ...flags } = typeof entry === "string" ? { path: entry } : entry;
      folderList.push(newFolder(a.id, path, { isFavorite: Boolean(a.favorites && a.favorites.includes(path)), ...flags }, (a.specialUse && a.specialUse[path]) || []));
      if (a.folderInfo && a.folderInfo[path]) folderInfo.set(folderList.at(-1).id, a.folderInfo[path]);
      if ((a.noMessages || []).includes(path)) noMessages.add(folderList.at(-1).id);
      if ((a.noDelete || []).includes(path)) noDelete.add(folderList.at(-1).id);
      checkSpecialUse(folderList.at(-1).specialUse, `fixture ${a.id}:${path}`);
    }
  }

  // messages: numeric id -> header
  const store = new Map();
  let nextId = 1;
  // side data a real MessageHeader does not carry
  const bodies = new Map();
  const attachments = new Map();
  const refs = new Map();
  const htmlBodies = new Map();
  const extraHeaders = new Map();
  const mimeTrees = new Map();

  // Optional complete RFC 5322 binary source.
  const rawSources = new Map();
  const calls = {
    query: [],
    abortList: [],
    continueList: [],
    get: [],
    getRaw: [],
    getHeaders: [],
    getFull: [],
    listAttachments: [],
    getAttachmentFile: [],
    getFolderInfo: [],
    contactsQuery: [],
    update: [],
    move: [],
    copy: [],
    archive: [],
    delete: [],
    saveMessage: [],
    import: [],
    sendMessage: [],
    compose: [],
    parseMailboxString: [],
  };
  // hang: queries matching this predicate never settle (as some
  // Thunderbird searches do, docs/SPIKES.md §3); with returnMessageListId
  // the id comes back but the list's pages never do. delay(q) gives a
  // query's answer time in ms.
  // fail(op, id) true makes that organise call reject; stall(op) true makes
  // it never settle.
  // archiveSkip(id) true: archive leaves that message where it is, as
  // Thunderbird does when its identity has archiving turned off.
  // archiveTo(header) gives the folder (accountId, path) archive files the
  // message into; by default the account's archive folder. As Thunderbird
  // does, archive leaves a message already in that folder where it is, and
  // copies one from a noDelete folder or a newsgroup (an nntp account).
  // queryBlind(header) true hides that message from messages.query, not
  // from messages.get, as an IMAP folder not yet synchronised does.
  // archiveHide(id) gives the ms for which archive, when it leaves that
  // message where it is, takes it out of sight and then puts it back under
  // a new number (as IMAP can renumber a message), or 0.
  // movedDelay is the time in ms before messages.onMoved or
  // messages.onCopied fires (null: neither fires).
  // saveReturns: saveMessage returns the saved header (Local Folders);
  // by default it returns none, as on IMAP (docs/SPIKES.md §2).
  // importReturns false: messages.import returns no header.
  const behaviour = {
    hang: null,
    delay: null,
    fail: null,
    stall: null,
    inFlight: 0,
    maxInFlight: 0,
    saveReturns: false,
    importReturns: true,
    archiveSkip: null,
    archiveTo: null,
    archiveHide: null,
    queryBlind: null,
    movedDelay: 0,
  };
  // pages read per query (index into calls.query), first page included
  const pagesByQuery = new Map();
  const lists = new Map();
  let nextList = 1;

  const clone = (v) => (v === undefined ? undefined : structuredClone(v));

  const messenger = {
    runtime: {
      id: "mcp-for-thunderbird-paulo@pftsite.com",
      getManifest: () => manifest,
      openOptionsPage: async () => {
        optionsOpened++;
      },
      getURL: (p) => `moz-extension://test-uuid/${p.replace(/^\//, "")}`,
      connectNative: (name) => {
        const p = new MockPort(name);
        ports.push(p);
        return p;
      },
      getBrowserInfo: async () => ({ name: "Thunderbird", vendor: "Mozilla", version: `${release}.6.0`, buildID: "20261026222624" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      onSuspend: event(),
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          const want = keys == null ? [...local.keys()] : typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
          for (const k of want) {
            if (local.has(k)) out[k] = clone(local.get(k));
            else if (keys && typeof keys === "object" && !Array.isArray(keys) && k in keys) out[k] = keys[k];
          }
          return out;
        },
        set: async (items) => {
          const changes = {};
          for (const [k, v] of Object.entries(items)) {
            changes[k] = { oldValue: clone(local.get(k)), newValue: clone(v) };
            local.set(k, clone(v));
          }
          onChanged.fire(changes, "local");
        },
        remove: async (keys) => {
          for (const k of [].concat(keys)) local.delete(k);
        },
        clear: async () => local.clear(),
      },
      onChanged,
    },
    accounts: {
      list: async () => accounts.map(({ id, name, type, identities = [] }) => ({ id, name, type, identities: clone(identities) })),
      get: async (id) => {
        const a = accounts.find((x) => x.id === id);
        return a ? { id: a.id, name: a.name, type: a.type, identities: clone(a.identities || []) } : null;
      },
      getDefault: async () => {
        const a = accounts.find((x) => x.id === defaultAccount);
        return a ? { id: a.id, name: a.name, type: a.type, identities: clone(a.identities || []) } : null;
      },
      onCreated: event(),
      onDeleted: event(),
    },
    folders: {
      query: async (q = {}) => {
        checkSpecialUse(q.specialUse, "queryInfo");
        return folderList.filter((f) => (q.accountId == null || f.accountId === q.accountId) && (q.path == null || f.path === q.path) && (q.specialUse == null || q.specialUse.some((u) => f.specialUse.includes(u)))).map(clone);
      },
      get: async (id) => {
        const f = folderList.find((x) => x.id === id);
        if (!f) throw new Error(`Folder not found: ${id}`);
        return clone(f);
      },
      getFolderCapabilities: async (id) => {
        const f = folderList.find((x) => x.id === id);
        if (!f) throw new Error(`Folder not found: ${id}`);
        return { canAddMessages: !noMessages.has(id), canAddSubfolders: true, canBeDeleted: true, canBeRenamed: true, canDeleteMessages: !noDelete.has(id) };
      },
      getFolderInfo: async (id) => {
        calls.getFolderInfo.push(id);
        const f = folderList.find((x) => x.id === id);
        if (!f) throw new Error(`Folder not found: ${id}`);
        const hs = [...store.values()].filter((h) => h.folder.id === id);
        return { totalMessageCount: hs.length, unreadMessageCount: hs.filter((h) => !h.read).length, newMessageCount: 0, ...clone(folderInfo.get(id) || {}) };
      },
      onCreated: event(),
      onDeleted: event(),
      onRenamed: event(),
      onMoved: event(),
      onCopied: event(),
    },
    messages: {
      get: async (id) => {
        calls.get.push(id);
        if (!store.has(id)) throw new Error(`Message not found: ${id}.`);
        return clone(store.get(id));
      },
      // query honours the filters MCP for Thunderbird uses, returns
      // results oldest first (folder storage order) and pages them through
      // continueList. A string fromDate/toDate never settles, as in
      // Thunderbird 153. Text matches are case-sensitive.
      query: async (q = {}) => {
        calls.query.push(q);
        const never = () => new Promise(() => {});
        if (typeof q.fromDate === "string" || typeof q.toDate === "string") return never();
        // Thunderbird 153.6 reads its identities only for a true toMe or
        // fromMe; a false one alone throws inside its search, whose list
        // never ends.
        const lonelyFalse = (q.toMe === false || q.fromMe === false) && !(q.toMe || q.fromMe);
        const hang = lonelyFalse || Boolean(behaviour.hang && behaviour.hang(q));
        if (hang && !q.returnMessageListId) return never();
        const root = calls.query.length - 1;
        const delay = behaviour.delay ? behaviour.delay(q) : 0;
        if (delay) await new Promise((r) => setTimeout(r, delay));
        behaviour.inFlight++;
        behaviour.maxInFlight = Math.max(behaviour.maxInFlight, behaviour.inFlight);
        await new Promise((r) => setImmediate(r));
        behaviour.inFlight--;
        const list = (v) => (v == null ? null : [].concat(v));
        const accs = list(q.accountId);
        const fids = list(q.folderId);
        const inFolder = (h) => {
          if (!fids) return true;
          return fids.some((fid) => {
            if (h.folder.id === fid) return true;
            const f = folderList.find((x) => x.id === fid);
            return Boolean(q.includeSubFolders && f && h.folder.accountId === f.accountId && h.folder.path.startsWith(f.path + "/"));
          });
        };
        const has = (s, sub) => String(s ?? "").includes(sub);
        const mine = accounts.flatMap((a) => (a.identities || []).map((i) => String(i.email).toLowerCase()));
        const isMine = (list) => list.some((x) => mine.includes(String(parseMailboxes(x)[0]?.email ?? "").toLowerCase()));
        const all = [...store.values()]
          .filter(
            (h) =>
              !(behaviour.queryBlind && behaviour.queryBlind(h)) &&
              (!accs || accs.includes(h.folder.accountId)) &&
              inFolder(h) &&
              (q.headerMessageId == null || h.headerMessageId === q.headerMessageId) &&
              (q.fromDate == null || h.date.getTime() >= q.fromDate.getTime()) &&
              (q.toDate == null || h.date.getTime() <= q.toDate.getTime()) &&
              (q.author == null || addressMatch(q.author, [h.author])) &&
              (q.recipients == null || addressMatch(q.recipients, [...h.recipients, ...h.ccList, ...h.bccList])) &&
              (q.subject == null || has(h.subject, q.subject)) &&
              (q.fullText == null || has(h.subject, q.fullText) || has(h.author, q.fullText) || has(bodies.get(h.id), q.fullText)) &&
              (q.read == null || h.read === q.read) &&
              (q.flagged == null || h.flagged === q.flagged) &&
              (q.junk == null || h.junk === q.junk) &&
              (q.toMe == null || isMine([...h.recipients, ...h.ccList, ...h.bccList]) === q.toMe) &&
              (q.fromMe == null || isMine([h.author]) === q.fromMe) &&
              (q.tags == null || tagsMatch(q.tags, h.tags)) &&
              (q.attachment == null || (attachments.get(h.id) || []).length > 0 === q.attachment),
          )
          .sort((a, b) => a.date - b.date);
        if (q.returnMessageListId) {
          const listId = `list-${nextList++}`;
          lists.set(listId, { items: all, per: q.messagesPerPage || 100, root, hang, done: false });
          return listId;
        }
        pagesByQuery.set(root, 1);
        return page(all, q.messagesPerPage || 100, q.emptyFirstPage, root);
      },
      continueList: async (listId) => {
        calls.continueList.push(listId);
        const rest = lists.get(listId);
        if (!rest) throw new Error(`No message list for id ${listId}. Have you reached the end of a list?`);
        pagesByQuery.set(rest.root, (pagesByQuery.get(rest.root) || 0) + 1);
        // An aborted list answers at once: abortList resolves its page.
        if (rest.hang && !rest.done) return new Promise(() => {});
        lists.delete(listId);
        return page(rest.done ? [] : rest.items, rest.per, false, rest.root);
      },
      // Organise calls (Task 15). Ids stay the same when a message moves.
      update: async (id, props) => {
        calls.update.push([id, clone(props)]);
        await organiseGate("update", id);
        const h = store.get(id);
        if (!h) throw new Error(`Message not found: ${id}.`);
        for (const k of ["read", "flagged", "tags"]) if (props[k] !== undefined) h[k] = clone(props[k]);
      },
      move: async (ids, dest) => {
        calls.move.push([[...ids], dest]);
        for (const id of ids) await organiseGate("move", id);
        const f = folderList.find((x) => x.id === (typeof dest === "string" ? dest : dest && dest.id));
        if (!f) throw new Error("Folder not found");
        for (const id of ids) {
          const h = store.get(id);
          if (!h) throw new Error(`Message not found: ${id}.`);
          moveTo(h, f);
        }
      },
      copy: async (ids, dest) => {
        calls.copy.push([[...ids], dest]);
        for (const id of ids) await organiseGate("copy", id);
        const f = folderList.find((x) => x.id === (typeof dest === "string" ? dest : dest && dest.id));
        if (!f) throw new Error("Folder not found");
        for (const id of ids) {
          const h = store.get(id);
          if (!h) throw new Error(`Message not found: ${id}.`);
          copyTo(h, f);
        }
      },
      archive: async (ids) => {
        calls.archive.push([...ids]);
        for (const id of ids) await organiseGate("archive", id);
        for (const id of ids) {
          const h = store.get(id);
          if (!h) throw new Error(`Message not found: ${id}.`);
          if (behaviour.archiveSkip && behaviour.archiveSkip(id)) continue;
          const want = behaviour.archiveTo ? behaviour.archiveTo(clone(h)) : null;
          const f = want
            ? folderList.find((x) => x.accountId === want.accountId && x.path === want.path)
            : folderList.find((x) => x.accountId === h.folder.accountId && x.specialUse.includes("archives"));
          if (!f || f.id === h.folder.id) {
            const ms = behaviour.archiveHide ? behaviour.archiveHide(id) : 0;
            if (ms > 0) {
              store.delete(id);
              setTimeout(() => {
                const nid = nextId++;
                store.set(nid, { ...h, id: nid });
              }, ms);
            }
            continue;
          }
          const news = accounts.some((a) => a.id === h.folder.accountId && a.type === "nntp");
          if (news || noDelete.has(h.folder.id)) copyTo(h, f);
          else moveTo(h, f);
        }
      },
      delete: async (ids) => {
        calls.delete.push([...ids]);
        for (const id of ids) store.delete(id);
      },
      // saveMessage stores the draft in the identity's account's Drafts
      // folder, or in the account a fixture's `draftsIn` names (an identity
      // set to keep its drafts elsewhere), with a Message-ID of its own; X-
      // custom headers are kept.
      saveMessage: async (details, options) => {
        calls.saveMessage.push([details, options]);
        const a = accounts.find((x) => (x.identities || []).some((i) => i.id === details.identityId));
        const target = a && (a.draftsIn || a.id);
        const f = a && folderList.find((x) => x.accountId === target && x.specialUse.includes("drafts"));
        if (!f) throw new Error("No drafts folder");
        const headers = {};
        for (const c of details.customHeaders || []) if (/^X-/i.test(c.name)) headers[c.name.toLowerCase()] = [c.value];
        const h = addMessageTo(target, f.path, { headerMessageId: `saved-${nextId}@example.org`, subject: details.subject, date: new Date(), headers });
        return { mode: "draft", messages: behaviour.saveReturns ? [h] : [] };
      },
      // import adds the RFC 5322 file to the folder under its Message-ID.
      import: async (file, folderId, props) => {
        const raw = await file.text();
        calls.import.push({ raw, folderId, props, name: file.name, type: file.type });
        const f = folderList.find((x) => x.id === folderId);
        if (!f) throw new Error("Folder not found");
        const head = raw.slice(0, raw.indexOf("\r\n\r\n")).replace(/\r\n[ \t]/g, " ");
        const get = (n) => (new RegExp(`^${n}: (.*)$`, "mi").exec(head) || [])[1];
        const mid = (get("Message-ID") || "").replace(/^<|>$/g, "");
        const h = addMessageTo(f.accountId, f.path, { headerMessageId: mid, subject: get("Subject") || "", date: new Date() });
        return behaviour.importReturns ? h : null;
      },
      sendMessage: async (details, options) => {
        calls.sendMessage.push([details, options]);
        return { mode: "sendNow", headerMessageId: "sent-1@example.org", messages: [] };
      },
      onMoved: event(),
      onCopied: event(),
      tags: {
        list: async () => [
          { key: "$label1", tag: "Important", color: "#FF0000", ordinal: "" },
          { key: "$label4", tag: "To Do", color: "#3333FF", ordinal: "" },
        ],
      },
      // abortList ends the search but, as in Thunderbird, keeps the list
      // until its last page (id null) is read with continueList.
      abortList: async (listId) => {
        calls.abortList.push(listId);
        const l = lists.get(listId);
        if (!l) throw new Error(`No message list for id ${listId}. Have you reached the end of a list?`);
        l.done = true;
      },
      listAttachments: async (id) => {
        calls.listAttachments.push(id);
        if (!store.has(id)) throw new Error(`Message not found: ${id}.`);
        return (attachments.get(id) || []).map(({ content, ...a }) => clone(a));
      },
      // getAttachmentFile returns a File of the attachment's `content`
      // (string or Uint8Array; empty when not given).
      getAttachmentFile: async (id, partName) => {
        calls.getAttachmentFile.push([id, partName]);
        if (!store.has(id)) throw new Error(`Message not found: ${id}.`);
        const a = (attachments.get(id) || []).find((x) => x.partName === partName);
        if (!a) throw new Error(`Part not found: ${partName}`);
        return new File([a.content ?? ""], a.name, { type: a.contentType });
      },
      // getFull builds a MessagePart tree: text/plain from `body`,
      // text/html from `html` (multipart/alternative when both), then the
      // attachments; or, when the message was added with `mime`, that part
      // tree under the message. Headers are lower-case names with lists of
      // values.
      getFull: async (id) => {
        calls.getFull.push(id);
        const h = store.get(id);
        if (!h) throw new Error(`Message not found: ${id}.`);
        const text = bodies.has(id) ? { contentType: "text/plain", partName: "1.1", body: bodies.get(id), size: bodies.get(id).length } : null;
        const html = htmlBodies.has(id) ? { contentType: "text/html", partName: "1.2", body: htmlBodies.get(id), size: htmlBodies.get(id).length } : null;
        const bodyPart = text && html ? { contentType: "multipart/alternative", partName: "1", parts: [text, html] } : text || html;
        const atts = (attachments.get(id) || []).map(({ content, ...a }) => ({ ...clone(a), headers: {} }));
        const headers = {
          "message-id": [`<${h.headerMessageId}>`],
          from: [h.author],
          subject: [h.subject],
          ...clone(extraHeaders.get(id) || {}),
        };
        if (mimeTrees.has(id)) return { contentType: "message/rfc822", partName: "", headers, size: h.size, parts: [clone(mimeTrees.get(id))] };
        const parts = [bodyPart, ...atts].filter(Boolean);
        return { contentType: "message/rfc822", partName: "", headers, size: h.size, parts: [{ contentType: "multipart/mixed", partName: "1", parts }] };
      },
      // getHeaders (Thunderbird 147 and later) returns the header block
      // getRaw builds, as lower-case names with lists of values, without
      // reading a body.
      getHeaders: async (id) => {
        calls.getHeaders.push(id);
        const h = store.get(id);
        if (!h) throw new Error(`Message not found: ${id}.`);
        const r = refs.get(id) || {};
        const out = { "message-id": [`<${h.headerMessageId}>`], from: [h.author], subject: [h.subject] };
        if (r.inReplyTo) out["in-reply-to"] = [`<${r.inReplyTo}>`];
        if (r.references && r.references.length) out.references = [r.references.map((x) => `<${x}>`).join(" ")];
        return { ...out, ...clone(extraHeaders.get(id) || {}) };
      },
      // getRaw builds a small RFC 5322 source from the header and side data;
      // a File (Blob) unless data_format is "BinaryString".
      getRaw: async (id, opts = {}) => {
        calls.getRaw.push(id);
        const h = store.get(id);
        if (!h) throw new Error(`Message not found: ${id}.`);

        if (rawSources.has(id)) {
          const bytes = rawSources.get(id);

          if (opts.data_format === "BinaryString") {
            return Buffer.from(bytes).toString("latin1");
          }

          return new Blob([bytes]);
        }
        const r = refs.get(id) || {};
        const lines = [`Message-ID: <${h.headerMessageId}>`, `From: ${h.author}`, `Subject: ${h.subject}`];
        if (r.inReplyTo) lines.push(`In-Reply-To: <${r.inReplyTo}>`);
        if (r.references && r.references.length) lines.push(`References: ${r.references.map((x) => `<${x}>`).join("\r\n ")}`);
        const raw = lines.join("\r\n") + "\r\n\r\n" + (bodies.get(id) || "");
        return opts.data_format === "BinaryString" ? raw : new Blob([raw]);
      },
    },
    addressBooks: {
      list: async () => books.map(({ id, name, remote = false }) => ({ id, name, type: "addressBook", remote })),
      contacts: {
        list: async (parentId) => {
          const b = books.find((x) => x.id === parentId);
          if (!b) throw new Error(`Address book not found: ${parentId}`);
          return b.contacts.map((vCard, i) => ({ id: `${b.id}-${i}`, parentId: b.id, type: "contact", vCard }));
        },
        // query matches every space-separated term, case-insensitively,
        // against the whole vCard (Thunderbird matches name and email fields).
        query: async (q = {}) => {
          calls.contactsQuery.push(q);
          const terms = String(q.searchString || "").toLowerCase().split(/\s+/).filter(Boolean);
          const out = [];
          for (const b of books) {
            if (q.parentId && b.id !== q.parentId) continue;
            if (q.includeRemote === false && b.remote) continue;
            b.contacts.forEach((vCard, i) => {
              if (terms.every((t) => vCard.toLowerCase().includes(t))) out.push({ id: `${b.id}-${i}`, parentId: b.id, type: "contact", vCard });
            });
          }
          return out;
        },
      },
      mailingLists: {
        list: async (parentId) => {
          const b = books.find((x) => x.id === parentId);
          if (!b) throw new Error(`addressBook with id=${parentId} could not be found.`);
          return (b.lists || []).map((l, i) => ({ id: `${b.id}-list${i}`, parentId: b.id, type: "mailingList", name: l.name, nickName: l.nickName ?? "", description: "" }));
        },
        listMembers: async (id) => {
          for (const b of books) {
            const i = (b.lists || []).findIndex((_, j) => `${b.id}-list${j}` === id);
            if (i >= 0) return b.lists[i].members.map((vCard, j) => ({ id: `${id}-m${j}`, parentId: id, type: "contact", vCard }));
          }
          throw new Error(`mailingList with id=${id} could not be found.`);
        },
      },
    },
    action: {
      setBadgeText: async ({ text }) => {
        actionState.badgeText = text;
      },
      setTitle: async ({ title }) => {
        actionState.title = title;
      },
      setBadgeBackgroundColor: async ({ color }) => {
        actionState.badgeColor = color;
      },
      onClicked: event(),
    },
    tabs: {
      create: async (props) => {
        tabs.push(props);
        return { id: tabs.length, ...props };
      },
    },
    compose: {
      beginNew: async (...args) => composeCall("beginNew", args),
      beginReply: async (...args) => composeCall("beginReply", args),
      beginForward: async (...args) => composeCall("beginForward", args),
      // getComposeDetails returns what Thunderbird lays out for an HTML
      // identity with a signature: a new message holds only the signature,
      // a reply the quote, a forward the forwarded message.
      getComposeDetails: async (tabId) => {
        calls.compose.push(["getComposeDetails", [tabId]]);
        const opened = tabs[tabId - 101];
        const inner = opened && opened.fn === "beginNew" ? COMPOSE_NEW_BODY : opened && opened.fn === "beginForward" ? COMPOSE_FORWARD_BODY : COMPOSE_REPLY_BODY;
        return { isPlainText: false, body: `<html><head></head><body>${inner}</body></html>` };
      },
      setComposeDetails: async (...args) => {
        calls.compose.push(["setComposeDetails", args]);
      },
    },
    // executeScript records the call and answers as Thunderbird does for a
    // script that ran and returned true (insertAtTop's result); compose
    // tests read the body it would leave from the window's details and the
    // function's argument.
    scripting: {
      executeScript: async (...args) => {
        calls.compose.push(["executeScript", args]);
        return [{ frameId: 0, result: true }];
      },
    },
    messengerUtilities: {
      parseMailboxString: async (text) => {
        calls.parseMailboxString.push(text);
        return parseMailboxes(text);
      },
      encodeMimeHeader: async (name, value) => [].concat(value).map((v) => encodeHeader(name, v)),
      // decodeMimeHeader decodes UTF-8 RFC 2047 encoded words, as
      // Thunderbird's MessageSend does for envelope recipients.
      decodeMimeHeader: async (name, value) => [].concat(value).map(decodeWords),
    },
    permissions: {
      contains: async ({ permissions = [] }) => permissions.every((p) => perms.has(p)),
      // request grants what is asked unless denyRequests is set; every
      // request is recorded.
      request: async ({ permissions = [] }) => {
        requested.push([...permissions]);
        if (denyRequests.value) return false;
        for (const p of permissions) perms.add(p);
        syncSend();
        messenger.permissions.onAdded.fire({ permissions, origins: [] });
        return true;
      },
      // remove gives up a granted permission, as Thunderbird does without
      // asking; every removal is recorded.
      remove: async ({ permissions = [] }) => {
        removed.push([...permissions]);
        const had = permissions.filter((p) => perms.has(p));
        for (const p of had) perms.delete(p);
        syncSend();
        if (had.length) messenger.permissions.onRemoved.fire({ permissions: had, origins: [] });
        return had.length > 0;
      },
      onAdded: event(),
      onRemoved: event(),
    },
  };

  function composeCall(fn, args) {
    calls.compose.push([fn, args]);
    tabs.push({ fn });
    return { id: 100 + tabs.length, windowId: 200 + tabs.length };
  }

  function addMessageTo(accountId, path, extra = {}) {
    const f = folderList.find((x) => x.accountId === accountId && x.path === path);
    if (!f) throw new Error(`no folder ${accountId} ${path}`);
    const id = nextId++;
    const { body, html, mime, headers, attachments: atts, references, inReplyTo, rawSource, ...rest } = extra;
    const h = header(id, { ...f }, rest);
    if (release < 153) delete h.priority;
    store.set(id, h);
    if (body !== undefined) bodies.set(id, body);
    if (html !== undefined) htmlBodies.set(id, html);
    if (headers !== undefined) extraHeaders.set(id, headers);
    if (mime !== undefined) mimeTrees.set(id, mime);
    if (rawSource !== undefined) {
      if (!(rawSource instanceof Uint8Array)) {
        throw new TypeError("rawSource must contain message bytes");
      }
      rawSources.set(id, new Uint8Array(rawSource));
    }
    if (atts !== undefined) attachments.set(id, atts);
    if (references !== undefined || inReplyTo !== undefined) refs.set(id, { references, inReplyTo });
    return clone(h);
  }

  // moveTo puts the message in folder f and fires messages.onMoved with its
  // header before and after, as Thunderbird does (after movedDelay ms; on
  // IMAP once the message is seen in the new folder).
  function moveTo(h, f) {
    const before = clone(h);
    h.folder = { ...f };
    tell(messenger.messages.onMoved, before, clone(h));
  }

  // copyTo puts a copy of the message in folder f, with an id of its own,
  // and fires messages.onCopied with the original and the copy.
  function copyTo(h, f) {
    const nid = nextId++;
    const copy = { ...clone(h), id: nid, folder: { ...f } };
    store.set(nid, copy);

    // Copy message contents as well as the header.
    for (const data of [
      bodies,
      attachments,
      refs,
      htmlBodies,
      extraHeaders,
      mimeTrees,
      rawSources
    ]) {
      if (data.has(h.id)) {
        data.set(nid, clone(data.get(h.id)));
      }
    }

    tell(messenger.messages.onCopied, clone(h), clone(copy));
  }

  function tell(ev, before, after) {
    if (behaviour.movedDelay == null) return;
    const fire = () => ev.fire({ id: null, messages: [before] }, { id: null, messages: [after] });
    if (behaviour.movedDelay > 0) setTimeout(fire, behaviour.movedDelay);
    else fire();
  }

  async function organiseGate(op, id) {
    if (behaviour.stall && behaviour.stall(op, id)) await new Promise(() => {});
    if (behaviour.fail && behaviour.fail(op, id)) throw new Error(`${op} failed`);
  }

  function page(items, per, emptyFirst = false, root = -1) {
    const take = emptyFirst ? [] : items.slice(0, per);
    const rest = emptyFirst ? items : items.slice(per);
    const out = { id: null, messages: take.map(clone) };
    if (rest.length > 0 || emptyFirst) {
      const listId = `list-${nextList++}`;
      lists.set(listId, { items: rest, per, root });
      out.id = listId;
    }
    return out;
  }

  // On 153 and later messages.sendMessage exists only while the optional
  // messages.send permission is granted (docs/SPIKES.md section 4): it
  // appears when the permission is added and is gone once it is removed.
  const sendMessage = messenger.messages.sendMessage;
  function syncSend() {
    if (release >= 153 && perms.has("messages.send")) messenger.messages.sendMessage = sendMessage;
    else delete messenger.messages.sendMessage;
  }
  syncSend();

  // release below 153 stands for Thunderbird 140 ESR: it has no
  // messages.getHeaders (147), saveMessage or sendMessage, and rejects the messages.save and
  // messages.send permissions it does not know.
  if (release < 153) {
    delete messenger.messages.getHeaders;
    delete messenger.messages.saveMessage;
    delete messenger.messages.sendMessage;
    const unknown = (permissions) => {
      const bad = permissions.find((p) => p === "messages.save" || p === "messages.send");
      if (bad) throw new Error(`Type error for parameter permissions (Error processing permissions.0: Value "${bad}" must either be one of the known permissions)`);
    };
    const { contains, request, remove } = messenger.permissions;
    messenger.permissions.contains = async (arg = {}) => (unknown(arg.permissions || []), contains(arg));
    messenger.permissions.request = async (arg = {}) => (unknown(arg.permissions || []), request(arg));
    messenger.permissions.remove = async (arg = {}) => (unknown(arg.permissions || []), remove(arg));
  }

  // relocate moves (or copies) a folder and its subfolders from one
  // account and path to another, with their messages, and returns the
  // folder before and after, as Thunderbird's folder events give them.
  function relocate(accountId, path, toAccountId, toPath, copy) {
    const under = (f) => f.accountId === accountId && (f.path === path || f.path.startsWith(path + "/"));
    const top = folderList.find((f) => f.accountId === accountId && f.path === path);
    if (!top) throw new Error(`no folder ${accountId} ${path}`);
    const before = clone(top);
    for (const f of folderList.filter(under)) {
      const next = newFolder(toAccountId, toPath + f.path.slice(path.length), { isVirtual: f.isVirtual, isTag: f.isTag, isUnified: f.isUnified }, f.specialUse);
      if (copy) folderList.push(next);
      else {
        const was = f.id;
        Object.assign(f, next);
        for (const h of store.values()) if (h.folder.id === was) h.folder = { ...f };
      }
    }
    return [before, clone(folderList.find((f) => f.accountId === toAccountId && f.path === toPath))];
  }

  const mock = {
    messenger,
    ports,
    tabs,
    actionState,
    calls,
    behaviour,
    store,
    local,
    lastPort: () => ports.at(-1),
    folder: (accountId, path) => clone(folderList.find((f) => f.accountId === accountId && f.path === path)),
    addMessage: addMessageTo,
    removeMessage(id) {
      store.delete(id);
    },
    // restart simulates a Thunderbird restart: numeric ids are reassigned,
    // so an old numeric id points at a different message or none.
    restart() {
      const ids = [...store.keys()];
      const hs = [...store.values()];

      if (ids.length === 0) return;

      // Preserve all associated message data while
      // deliberately changing numeric identities.

      const sideData = [
        bodies,
        attachments,
        refs,
        htmlBodies,
        extraHeaders,
        mimeTrees,
        rawSources
      ];

      const snapshots = sideData.map(
        data => new Map(data)
      );

      store.clear();

      for (const data of sideData) {
        data.clear();
      }

      hs.forEach((h, i) => {
        const oldId = ids[i];

        const id = ids.length === 1
          ? nextId++
          : ids[(i + 1) % ids.length];

        store.set(id, { ...h, id });

        sideData.forEach((data, j) => {
          if (snapshots[j].has(oldId)) {
            data.set(
              id,
              clone(snapshots[j].get(oldId))
            );
          }
        });
      });
    },
    permissionRequests: requested,
    permissionRemovals: removed,
    // Folder changes fire Thunderbird's folder events unless quiet is set,
    // which stands for an event not yet delivered.
    createFolder(accountId, path, { quiet = false, ...flags } = {}) {
      folderList.push(newFolder(accountId, path, flags));
      if (!quiet) messenger.folders.onCreated.fire(clone(folderList.at(-1)));
    },
    deleteFolder(accountId, path, { quiet = false } = {}) {
      const gone = folderList.filter((f) => f.accountId === accountId && (f.path === path || f.path.startsWith(path + "/")));
      for (const f of gone) folderList.splice(folderList.indexOf(f), 1);
      if (!quiet && gone.length) messenger.folders.onDeleted.fire(clone(gone[0]));
    },
    renameFolder(accountId, path, toPath, { quiet = false } = {}) {
      const [a, b] = relocate(accountId, path, accountId, toPath, false);
      if (!quiet) messenger.folders.onRenamed.fire(a, b);
    },
    moveFolder(accountId, path, toAccountId, toPath, { quiet = false } = {}) {
      const [a, b] = relocate(accountId, path, toAccountId, toPath, false);
      if (!quiet) messenger.folders.onMoved.fire(a, b);
    },
    copyFolder(accountId, path, toAccountId, toPath, { quiet = false } = {}) {
      const [a, b] = relocate(accountId, path, toAccountId, toPath, true);
      if (!quiet) messenger.folders.onCopied.fire(a, b);
    },
    addAccount(a) {
      accounts.push({ identities: [], folders: [], ...a });
      for (const path of a.folders || []) folderList.push(newFolder(a.id, path));
      messenger.accounts.onCreated.fire(a.id, { id: a.id, name: a.name, type: a.type, identities: [] });
    },
    removeAccount(id) {
      const i = accounts.findIndex((x) => x.id === id);
      if (i >= 0) accounts.splice(i, 1);
      for (const f of folderList.filter((x) => x.accountId === id)) folderList.splice(folderList.indexOf(f), 1);
      messenger.accounts.onDeleted.fire(id);
    },
    denyRequests: (v = true) => {
      denyRequests.value = v;
    },
    optionsOpened: () => optionsOpened,
    grant(p) {
      perms.add(p);
      syncSend();
      messenger.permissions.onAdded.fire({ permissions: [p], origins: [] });
    },
    revoke(p) {
      perms.delete(p);
      syncSend();
      messenger.permissions.onRemoved.fire({ permissions: [p], origins: [] });
    },
    openLists: () => [...lists.keys()],
    pagesPerQuery: () => [...pagesByQuery.values()],
  };
  return mock;
}

// addressMatch is Thunderbird's isAddressMatch for author and recipients:
// every mailbox of the search must match one of the addresses, its address
// part in full and its name part as a fragment, in any case. Text without
// "@" is a name.
export function addressMatch(search, list) {
  const prep = (m) => {
    let email = m.email ? m.email.toLowerCase() : undefined;
    let name = m.name ? m.name.toLowerCase() : undefined;
    if (email && !name && !email.includes("@")) [name, email] = [email, undefined];
    return { name, email };
  };
  const wanted = parseMailboxes(String(search).replaceAll(";", ",")).map(prep);
  const have = list.flatMap((x) => parseMailboxes(x)).map(prep);
  if (wanted.length === 0 || have.length === 0) return false;
  return wanted.every((w) =>
    have.some((a) => {
      const nameOk = Boolean(w.name && a.name && a.name.includes(w.name));
      if ((nameOk || !w.name) && w.email && a.email === w.email) return true;
      return !w.email && nameOk;
    }),
  );
}

// tagsMatch is Thunderbird 153.6's TagsDetail check: tags set to true are
// required (all or any of them), tags set to false forbidden (a message
// with all of them, or with any, is left out). Mode "none" is not handled
// by 153.6 and so filters nothing.
function tagsMatch(detail, tags) {
  const entries = Object.entries(detail.tags || {});
  const required = entries.filter(([, v]) => v).map(([k]) => k);
  const forbidden = entries.filter(([, v]) => !v).map(([k]) => k);
  const mode = detail.mode;
  if (required.length > 0) {
    if (mode === "all" && !required.every((t) => tags.includes(t))) return false;
    if (mode === "any" && !required.some((t) => tags.includes(t))) return false;
  }
  if (forbidden.length > 0) {
    if (mode === "all" && forbidden.every((t) => tags.includes(t))) return false;
    if (mode === "any" && forbidden.some((t) => tags.includes(t))) return false;
  }
  return true;
}

// The bodies of an open compose window (getComposeDetails), by how the
// window was opened.
export const COMPOSE_SIGNATURE = '<div class="moz-signature">-- <br>Me Myself<br>Example Ltd</div>';
export const COMPOSE_NEW_BODY = `<p><br></p>${COMPOSE_SIGNATURE}`;
export const COMPOSE_REPLY_BODY = '<div class="moz-cite-prefix">On a day, A wrote:<br></div><blockquote type="cite">old</blockquote>';
export const COMPOSE_FORWARD_BODY = '<div class="moz-forward-container"><br><br>-------- Forwarded Message --------</div>';

// parseMailboxes splits a mailbox list as Thunderbird's header parser does
// for these tests: commas outside quotes and angle brackets separate
// mailboxes, and only the part in angle brackets is the address.
export function parseMailboxes(text) {
  const parts = [];
  let cur = "";
  let quoted = false;
  let angle = false;
  for (const ch of String(text)) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "<") angle = true;
    else if (!quoted && ch === ">") angle = false;
    if (ch === "," && !quoted && !angle) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  return parts
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const m = /^([^]*?)<([^<>]*)>\s*$/.exec(p);
      if (!m) return { name: undefined, group: undefined, email: requote(p) };
      const name = m[1].trim().replace(/^"([^]*)"$/, "$1");
      return { name: name || undefined, group: undefined, email: requote(m[2].trim()) || undefined };
    });
}

// requote treats a quoted local part as jsmime does: quotes are dropped
// when the local part is a plain dot-atom and kept otherwise, so
// "a@evil.com,b"@allowed.com stays one address with its quotes.
function requote(addr) {
  const m = /^"([^"]*)"@([^@]*)$/.exec(addr);
  if (!m) return addr;
  return /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/.test(m[1]) ? `${m[1]}@${m[2]}` : addr;
}

function decodeWords(v) {
  return String(v).replace(/=\?utf-8\?([qb])\?([^?]*)\?=/gi, (m, enc, text) =>
    enc.toLowerCase() === "b"
      ? Buffer.from(text, "base64").toString("utf8")
      : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (x, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8"),
  );
}

const MAILBOX_HEADERS = ["from", "to", "cc", "bcc", "reply-to", "sender"];
const word = (s) => `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`;

// encodeHeader is a small stand-in for messengerUtilities.encodeMimeHeader:
// non-ASCII text becomes RFC 2047 encoded words; in address headers only
// the display names are encoded.
function encodeHeader(name, value) {
  const ascii = (s) => /^[\x00-\x7f]*$/.test(s);
  if (ascii(value)) return value;
  if (!MAILBOX_HEADERS.includes(name.toLowerCase())) return word(value);
  return parseMailboxes(value)
    .map(({ name: n, email }) => (n ? `${ascii(n) ? `"${n}"` : word(n)} <${email}>` : email))
    .join(", ");
}

// install sets the global `messenger` (and `browser`) to a fresh mock.
// webLocks is a stand-in for navigator.locks (the Web Locks API): one
// request at a time per lock name, in the order they were made.
export function webLocks() {
  const held = new Map();
  return {
    request(name, cb) {
      const prev = held.get(name) || Promise.resolve();
      const run = prev.then(() => cb({ name, mode: "exclusive" }));
      held.set(name, run.catch(() => {}));
      return run;
    },
  };
}

export function install(opts) {
  const mock = createMessenger(opts);
  globalThis.messenger = mock.messenger;
  globalThis.browser = mock.messenger;
  return mock;
}

// fetchFrom returns a fetch stub serving the given package files, and
// rejecting (as Thunderbird does) for files not in the package.
export function fetchFrom(files = {}) {
  return async (url) => {
    const name = String(url).replace(/^moz-extension:\/\/[^/]+\//, "");
    if (!(name in files)) throw new TypeError("NetworkError when attempting to fetch resource.");
    return { ok: true, status: 200, json: async () => structuredClone(files[name]) };
  };
}

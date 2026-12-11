/*
 * MCP for Thunderbird - Paulo Edition
 * Independent native filter inspection API.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

var { ExtensionCommon } = ChromeUtils.importESModule(
  "resource://gre/modules/ExtensionCommon.sys.mjs"
);

var { MailServices } = ChromeUtils.importESModule(
  "resource:///modules/MailServices.sys.mjs"
);


var { MailUtils } = ChromeUtils.importESModule(
  "resource:///modules/MailUtils.sys.mjs"
);

// A destination may be Trash or Junk, but never the send queue or a
// virtual folder, including descendants. The physical account root is
// not itself a message destination.
function assertNativeMessageDestination(folder) {
  const flags = Components.interfaces.nsMsgFolderFlags;
  if (!folder || folder.isServer || !folder.canFileMessages) {
    throw new Error("Unsupported destination folder.");
  }
  const seen = new Set();
  for (let current = folder; current && !current.isServer; current = current.parent) {
    if (seen.has(current) || current.flags & (flags.Queue | flags.Virtual)) {
      throw new Error("Unsupported destination folder.");
    }
    seen.add(current);
    if (!current.parent) throw new Error("Destination ancestry unavailable.");
  }
}

function resolveNativeDestination(uri) {

  try {
    const folder = MailUtils.getExistingFolder(uri);

    if (!folder || folder.isServer ||
        !folder.canFileMessages) {
      return null;
    }

    const owners = Array.from(
      MailServices.accounts.accounts
    ).filter(account =>
      account.incomingServer?.key === folder.server?.key
    );

    if (owners.length !== 1) {
      return null;
    }

    const parts = [];
    let current = folder;

    while (current && !current.isServer) {
      parts.unshift(current.name);
      current = current.parent;
    }

    if (!current || parts.length === 0) {
      return null;
    }

    return {
      account: owners[0].key,
      path: "/" + parts.join("/"),
      name: folder.name
    };

  } catch {
    return null;
  }
}


// Build validated native search terms without changing
// the account's existing filter list.

function appendNativeConditions(filter, conditions, match) {

  const Ci = Components.interfaces;

  const attributes = new Map([
    ["from", Ci.nsMsgSearchAttrib.Sender],
    ["to", Ci.nsMsgSearchAttrib.To],
    ["subject", Ci.nsMsgSearchAttrib.Subject]
  ]);

  const operators = new Map([
    ["contains", Ci.nsMsgSearchOp.Contains],
    ["is", Ci.nsMsgSearchOp.Is],
    ["begins", Ci.nsMsgSearchOp.BeginsWith],
    ["ends", Ci.nsMsgSearchOp.EndsWith]
  ]);

  if (match !== "all" && match !== "any") {
    throw new Error("Invalid filter match mode.");
  }

  if (!Array.isArray(conditions) ||
      conditions.length < 1 ||
      conditions.length > 100) {
    throw new Error("Expected 1 to 100 conditions.");
  }

  for (const condition of conditions) {

    if (!condition ||
        !attributes.has(condition.field) ||
        !operators.has(condition.op)) {
      throw new Error("Unsupported filter condition.");
    }

    if (typeof condition.value !== "string" ||
        !condition.value.trim() ||
        condition.value.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(condition.value)) {
      throw new Error("Invalid filter condition value.");
    }

    const term = filter.createTerm();

    term.attrib = attributes.get(condition.field);
    term.op = operators.get(condition.op);
    term.booleanAnd = match === "all";
    term.matchAll = false;

    const value = term.value;

    value.attrib = term.attrib;
    value.str = condition.value;

    term.value = value;

    filter.appendTerm(term);
  }
}


// Build native actions before inserting the filter.
// Folder destinations must already have been authorised.

function appendNativeActions(filter, actions) {

  const FA = Components.interfaces.nsMsgFilterAction;

  const types = new Map([
    ["move", FA.MoveToFolder],
    ["copy", FA.CopyToFolder],
    ["mark_read", FA.MarkRead],
    ["flag", FA.MarkFlagged],
    ["tag", FA.AddTag]
  ]);

  if (!Array.isArray(actions) ||
      actions.length < 1 ||
      actions.length > 20) {
    throw new Error("Expected 1 to 20 actions.");
  }

  let moveCount = 0;

  for (const spec of actions) {

    if (!spec || !types.has(spec.type)) {
      throw new Error("Unsupported filter action.");
    }

    const action = filter.createAction();

    action.type = types.get(spec.type);

    switch (spec.type) {

      case "move":
      case "copy": {

        if (spec.type === "move" && ++moveCount > 1) {
          throw new Error("Multiple move actions are not allowed.");
        }

        if (typeof spec.targetFolderUri !== "string" ||
            !spec.targetFolderUri) {
          throw new Error("Missing destination URI.");
        }

        const destination =
          resolveNativeDestination(spec.targetFolderUri);

        if (!destination ||
            destination.account !== spec.destinationAccount ||
            destination.path !== spec.destinationPath) {
          throw new Error("Invalid or changed destination.");
        }

        const folder =
          MailUtils.getExistingFolder(spec.targetFolderUri);

        assertNativeMessageDestination(folder);

        action.targetFolderUri = folder.URI;

        break;
      }

      case "tag": {

        if (typeof spec.value !== "string" ||
            !spec.value.trim()) {
          throw new Error("Missing tag key.");
        }

        const tags = Array.from(
          MailServices.tags.getAllTags()
        );

        if (!tags.some(tag => tag.key === spec.value)) {
          throw new Error("Unknown tag key.");
        }

        action.strValue = spec.value;

        break;
      }

      case "mark_read":
      case "flag":
        break;
    }

    filter.appendAction(action);
  }
}


// Shared native filter management infrastructure.

function getNativeFilterList(accountId) {

  const account =
    MailServices.accounts.getAccount(accountId);

  const server = account?.incomingServer;

  if (!server?.canHaveFilters) {
    throw new Error("Account does not support filters.");
  }

  return server.getFilterList(null);
}

// Internal safety check only: never return names or contents of other accounts' filters.
function noFolderReferences(accountId, path) {
  const FA = Components.interfaces.nsMsgFilterAction;
  // Resolve the source with the same exact native name traversal used by
  // the existing filter API. Refuse ambiguous WebExtension/native paths.
  const owner = MailServices.accounts.getAccount(accountId);
  let source = owner?.incomingServer?.rootFolder;
  if (!source || typeof path !== "string" || !path.startsWith("/") || path === "/")
    throw new Error("Folder identity unavailable.");
  for (const part of path.slice(1).split("/")) {
    const matches = Array.from(source.subFolders).filter(f => f.name === part);
    if (matches.length !== 1) throw new Error("Folder identity ambiguous.");
    source = matches[0];
  }
  if (!source.URI || !source.server?.key) throw new Error("Folder identity unavailable.");
  for (const account of Array.from(MailServices.accounts.accounts)) {
    const server = account.incomingServer;
    if (!server) throw new Error("Account filter availability unknown.");
    if (!server.canHaveFilters) continue;
    const list = server.getFilterList(null);
    if (!Number.isSafeInteger(list.filterCount) || list.filterCount < 0 || list.filterCount > 10000)
      throw new Error("Filter inventory unavailable.");
    for (let i=0; i<list.filterCount; i++) {
      const filter = list.getFilterAt(i);
      if (!filter || filter.unparseable || !Number.isSafeInteger(filter.actionCount) || filter.actionCount < 0 || filter.actionCount > 1000)
        throw new Error("Cannot establish filter dependencies.");
      for (let j=0; j<filter.actionCount; j++) {
        const action = filter.getActionAt(j);
        if (!action || !Number.isSafeInteger(action.type) || action.type === FA.Custom) throw new Error("Opaque filter action.");
        if (action.type === FA.MoveToFolder || action.type === FA.CopyToFolder) {
          const destination = MailUtils.getExistingFolder(action.targetFolderUri);
          if (!destination?.server?.key || !destination.URI || destination.isServer) throw new Error("Unresolved filter destination.");
          // Compare native identity through ancestry, not reconstructed paths.
          const seen = new Set();
          let current = destination;
          while (current && !current.isServer) {
            if (!current.URI || !current.server?.key || seen.has(current.URI)) throw new Error("Unresolved filter destination ancestry.");
            if (current.server.key === source.server.key && current.URI === source.URI) return false;
            seen.add(current.URI);
            current = current.parent;
          }
          if (!current) throw new Error("Unresolved filter destination ancestry.");
        }
      }
    }
  }
  return true;
}

function findNativeFilter(list, name) {

  if (typeof name !== "string" || !name.trim()) {
    throw new Error("Invalid filter name.");
  }

  const matches = [];

  for (let i = 0; i < list.filterCount; i++) {

    const filter = list.getFilterAt(i);

    if (filter.filterName === name) {
      matches.push({ filter, position: i });
    }
  }

  if (matches.length !== 1) {
    throw new Error("Filter not found or ambiguous name.");
  }

  return matches[0];
}

function assertEditableFilter(filter) {

  if (filter.temporary || filter.unparseable) {
    throw new Error(
      "Temporary or unparseable filters cannot be modified."
    );
  }
}

function backupNativeFilters(list) {

  const source = list.defaultFile;

  if (!source || !source.exists() || !source.isFile()) {
    throw new Error("Native filter file unavailable for backup.");
  }

  const directory = source.parent.clone();

  directory.append("paulo-filter-backups");

  if (!directory.exists()) {
    directory.create(
      Components.interfaces.nsIFile.DIRECTORY_TYPE,
      0o700
    );
  }

  if (!directory.isDirectory() ||
      directory.isSymlink()) {
    throw new Error("Invalid filter backup directory.");
  }

  const timestamp =
    new Date().toISOString().replace(/[:.]/g, "-");

  let number = 0;
  let backup;

  do {

    backup = directory.clone();

    backup.append(
      "msgFilterRules-" + timestamp +
      "-" + number++ + ".dat"
    );

  } while (backup.exists());

  source.copyTo(directory, backup.leafName);

  backup.permissions = 0o600;

  if (!backup.exists() ||
      backup.fileSize !== source.fileSize) {
    throw new Error("Filter backup verification failed.");
  }

  return {
    name: backup.leafName,
    bytes: backup.fileSize
  };
}

function persistNativeModification(list, mutate, rollback) {

  const backup = backupNativeFilters(list);

  try {

    mutate();

    list.saveToDefaultFile();

  } catch {

    try {

      rollback();

      list.saveToDefaultFile();

    } catch {

      throw new Error(
        "Filter modification and rollback failed. " +
        "A backup was created. Inspect before retrying."
      );
    }

    throw new Error(
      "Filter modification failed. Rollback attempted. " +
      "A backup was created. Inspect before retrying."
    );
  }

  return backup;
}


// Native filter preview. No message modifications.

function buildNativePreview(accountId, filterName, path) {

  const Ci = Components.interfaces;
  const Cc = Components.classes;
  const FA = Ci.nsMsgFilterAction;

  const account =
    MailServices.accounts.getAccount(accountId);

  const server = account?.incomingServer;

  if (!server || server.type !== "none") {
    throw new Error(
      "Initial filter execution supports Local Folders only."
    );
  }

  const list = getNativeFilterList(accountId);

  const { filter, position } =
    findNativeFilter(list, filterName);

  assertEditableFilter(filter);

  if (filter.filterType !== Ci.nsMsgFilterType.Manual) {
    throw new Error("Only manual filters are supported.");
  }

  if (typeof path !== "string" ||
      !path.startsWith("/") || path === "/") {
    throw new Error("Invalid source folder.");
  }

  const parts = path.slice(1).split("/");

  if (parts.some(p => !p || p === "." || p === "..")) {
    throw new Error("Invalid source folder path.");
  }

  let folder = server.rootFolder;

  for (const part of parts) {

    const matches = Array.from(folder.subFolders)
      .filter(f => f.name === part);

    if (matches.length !== 1) {
      throw new Error("Source folder missing or ambiguous.");
    }

    folder = matches[0];
  }

  const flags = Ci.nsMsgFolderFlags;

  if (folder.isServer ||
      folder.flags & (
        flags.Virtual |
        flags.Trash |
        flags.Junk |
        flags.Queue
      )) {
    throw new Error("Unsupported source folder.");
  }

  const allowedAttributes = new Set([
    Ci.nsMsgSearchAttrib.Sender,
    Ci.nsMsgSearchAttrib.To,
    Ci.nsMsgSearchAttrib.Subject
  ]);

  const allowedOperators = new Set([
    Ci.nsMsgSearchOp.Contains,
    Ci.nsMsgSearchOp.Is,
    Ci.nsMsgSearchOp.BeginsWith,
    Ci.nsMsgSearchOp.EndsWith
  ]);

  const terms = Array.from(filter.searchTerms);

  if (!terms.length || terms.length > 100) {
    throw new Error("Unsupported number of conditions.");
  }

  const conditions = [];

  for (const term of terms) {

    if (!allowedAttributes.has(term.attrib) ||
        !allowedOperators.has(term.op) ||
        term.matchAll ||
        term.beginsGrouping ||
        term.endsGrouping ||
        !term.value.str.trim()) {
      throw new Error(
        "Complex or unsupported filter condition."
      );
    }

    conditions.push({
      attribute: term.attrib,
      operator: term.op,
      value: term.value.str,
      booleanAnd: Boolean(term.booleanAnd)
    });
  }

  const actions = [];
  let moveCount = 0;

  if (!filter.actionCount || filter.actionCount > 20) {
    throw new Error("Unsupported number of actions.");
  }

  for (let i = 0; i < filter.actionCount; i++) {

    const action = filter.getActionAt(i);
    const item = { type: action.type };

    switch (action.type) {

      case FA.MoveToFolder:
      case FA.CopyToFolder: {

        if (action.type === FA.MoveToFolder &&
            ++moveCount > 1) {
          throw new Error("Multiple move actions.");
        }

        const destination =
          resolveNativeDestination(action.targetFolderUri);

        const target =
          MailUtils.getExistingFolder(action.targetFolderUri);

        if (!destination || !target || target.server.type !== "none") {
          throw new Error("Unsupported destination.");
        }
        assertNativeMessageDestination(target);

        item.destination = destination;

        item.sameFolder =
          target.URI === folder.URI;

        break;
      }

      case FA.MarkRead:
      case FA.MarkFlagged:
        break;

      case FA.AddTag:

        if (!Array.from(MailServices.tags.getAllTags())
            .some(t => t.key === action.strValue)) {
          throw new Error("Unknown tag key.");
        }

        item.value = action.strValue;
        break;

      default:
        throw new Error(
          "Filter contains unsupported actions."
        );
    }

    actions.push(item);
  }

  const session = Cc[
    "@mozilla.org/messenger/searchSession;1"
  ].createInstance(Ci.nsIMsgSearchSession);

  session.addScopeTerm(
    Ci.nsMsgSearchScope.offlineMail,
    folder
  );

  for (const term of terms) {
    session.appendTerm(term);
  }

  const db = folder.msgDatabase;
  const messages = [];

  let scanned = 0;

  for (const hdr of folder.messages) {

    if (++scanned > 10000) {
      throw new Error(
        "Preview scan limit exceeded. Select a smaller folder."
      );
    }

    if (!session.MatchHdr(hdr, db)) {
      continue;
    }

    if (messages.length >= 200) {
      throw new Error(
        "Preview match limit exceeded. No messages modified."
      );
    }

    messages.push({
      key: hdr.messageKey,
      messageId: hdr.messageId,
      author: hdr.author,
      subject: hdr.mime2DecodedSubject,
      date: hdr.date,
      size: hdr.messageSize,
      flags: hdr.flags
    });
  }

  messages.sort((a, b) => a.key - b.key);

  const warnings = [];

  if (actions.length !== 1) {
    warnings.push(
      "Initial execution supports one action only."
    );
  }

  if (actions.some(a => a.sameFolder)) {
    warnings.push(
      "An action targets the source folder."
    );
  }

  return {
    account: accountId,
    name: filterName,
    position,
    folder: path,
    enabled: filter.enabled,
    filterType: filter.filterType,
    conditions,
    actions,
    scanned,
    matched: messages.length,
    messages,
    warnings,
    executable:
      filter.enabled &&
      messages.length > 0 &&
      warnings.length === 0
  };
}


// Execute only explicitly previewed messages.

let nativeRunBusy = false;

async function executeNativePreview(
  accountId, filterName, path, approved
) {

  if (nativeRunBusy) {
    throw new Error("Another filter execution is in progress.");
  }

  nativeRunBusy = true;

  try {

    const current =
      buildNativePreview(accountId, filterName, path);

    if (JSON.stringify(current) !== approved) {
      throw new Error(
        "Preview has changed. Request a new preview."
      );
    }

    if (!current.executable) {
      throw new Error("Filter is not executable.");
    }

    if (current.actions.length !== 1) {
      throw new Error(
        "Initial execution supports one action only."
      );
    }

    const server = MailServices.accounts
      .getAccount(accountId).incomingServer;

    let folder = server.rootFolder;

    for (const part of path.slice(1).split("/")) {

      const matches = Array.from(folder.subFolders)
        .filter(f => f.name === part);

      if (matches.length !== 1) {
        throw new Error("Source folder changed.");
      }

      folder = matches[0];
    }

    const db = folder.msgDatabase;
    const headers = [];

    for (const expected of current.messages) {

      const hdr = db.getMsgHdrForKey(expected.key);

      if (!hdr ||
          hdr.messageId !== expected.messageId ||
          hdr.date !== expected.date ||
          hdr.messageSize !== expected.size ||
          hdr.flags !== expected.flags) {
        throw new Error(
          "Message identity or state changed."
        );
      }

      headers.push(hdr);
    }

    const FA = Components.interfaces.nsMsgFilterAction;

    const action = current.actions[0];

    switch (action.type) {

      case FA.MoveToFolder:
      case FA.CopyToFolder: {

        const list = getNativeFilterList(accountId);

        const { filter } =
          findNativeFilter(list, filterName);

        const nativeAction = filter.getActionAt(0);

        const target = MailUtils.getExistingFolder(
          nativeAction.targetFolderUri
        );

        if (!target ||
            target.URI === folder.URI ||
            !target.canFileMessages) {
          throw new Error("Invalid destination.");
        }

        const moving =
          action.type === FA.MoveToFolder;

        if (moving && !folder.canDeleteMessages) {
          throw new Error(
            "Source folder does not permit moving messages."
          );
        }

        await new Promise((resolve, reject) => {

          const listener = {

            QueryInterface: ChromeUtils.generateQI([
              "nsIMsgCopyServiceListener"
            ]),

            onStartCopy() {},

            onProgress() {},

            setMessageKey() {},

            getMessageId() { return ""; },

            onStopCopy(status) {

              if (Components.isSuccessCode(status)) {
                resolve();
              } else {
                reject(new Error(
                  "Native operation failed. " +
                  "Some messages may have been processed. " +
                  "Inspect source and destination before retrying."
                ));
              }
            }
          };

          MailServices.copy.copyMessages(
            folder,
            headers,
            target,
            moving,
            listener,
            null,
            false
          );
        });

        break;
      }

      case FA.MarkRead:
        folder.markMessagesRead(headers, true);
        break;

      case FA.MarkFlagged:
        folder.markMessagesFlagged(headers, true);
        break;

      case FA.AddTag:
        folder.addKeywordsToMessages(
          headers,
          action.value
        );
        break;

      default:
        throw new Error("Unsupported execution action.");
    }

    return {
      success: true,
      account: accountId,
      name: filterName,
      folder: path,
      processed: headers.length,
      action,
      messageIds: current.messages.map(m => m.messageId),
      refresh_required: true
    };

  } finally {

    nativeRunBusy = false;
  }
}

// Shared snapshot for inspection and guarded deletion. Never expose raw
// destination URIs or opaque custom values directly to the MCP client.
function describeNativeFilter(accountId, filter, position) {
  const result = {
    account: accountId,
    position,
    name: filter.filterName,
    description: filter.filterDesc || "",
    enabled: Boolean(filter.enabled),
    type: filter.filterType,
    temporary: Boolean(filter.temporary),
    unparseable: Boolean(filter.unparseable),
    conditions: [],
    actions: [],
    warnings: []
  };

  if (result.unparseable) {
    result.warnings.push("Unparseable native filter.");
    return result;
  }

  const FA = Components.interfaces.nsMsgFilterAction;

  for (const term of filter.searchTerms || []) {
    try {
      result.conditions.push({
        attribute: term.attrib,
        operator: term.op,
        text: term.matchAll ? "ALL" : term.termAsString,
        booleanAnd: Boolean(term.booleanAnd),
        matchAll: Boolean(term.matchAll),
        beginsGrouping: Number(term.beginsGrouping || 0),
        endsGrouping: Number(term.endsGrouping || 0)
      });
    } catch {
      result.warnings.push("Condition could not be read.");
    }
  }

  for (let i = 0; i < filter.actionCount; i++) {
    try {
      const action = filter.getActionAt(i);
      const item = {
        position: i,
        type: action.type
      };

      switch (action.type) {
        case FA.MoveToFolder:
        case FA.CopyToFolder:
          item.targetFolderUri = action.targetFolderUri;
          item.destination = resolveNativeDestination(
            action.targetFolderUri
          );
          break;

        case FA.Custom:
          item.customId = action.customId;
          item.value = action.strValue;
          break;

        case FA.AddTag:
        case FA.Forward:
        case FA.Reply:
          item.value = action.strValue;
          break;

        case FA.ChangePriority:
          item.priority = action.priority;
          break;

        case FA.JunkScore:
          item.junkScore = action.junkScore;
          break;
      }

      result.actions.push(item);

    } catch {
      result.warnings.push(
        "Action " + i + " could not be read."
      );
    }
  }

  return result;
}

// Removal of a disabled filter only. The existing backup and rollback
// mechanism is shared with the other native filter mutations.
function deleteNativeFilter(accountId, filterName, approved) {
  const list = getNativeFilterList(accountId);
  const { filter, position } = findNativeFilter(list, filterName);
  assertEditableFilter(filter);
  if (filter.enabled) {
    throw new Error("Disable the filter before deleting it.");
  }
  const current = describeNativeFilter(accountId, filter, position);
  if (current.warnings.length || typeof approved !== "string" ||
      approved !== JSON.stringify(current)) {
    throw new Error("Filter changed or could not be fully inspected.");
  }

  // Keep the original order and refuse ambiguous rollback. No native
  // write follows a failed backup. Native removal is never retried.
  const names = () => Array.from({length: list.filterCount},
    (_, i) => list.getFilterAt(i).filterName);
  const before = names();
  const after = before.filter((_, i) => i !== position);
  const matches = expected => JSON.stringify(names()) === JSON.stringify(expected);
  const backup = persistNativeModification(list, () => {
    list.removeFilterAt(position);
    if (!matches(after)) {
      throw new Error("Unexpected native filter list after removal.");
    }
  }, () => {
    if (matches(before)) return;
    if (!matches(after)) {
      throw new Error("Filter list changed; manual recovery required.");
    }
    list.insertFilterAt(position, filter);
    if (!matches(before)) {
      throw new Error("Cannot verify restored filter order.");
    }
  });

  // The saved list should still have exactly the expected entries.
  // If verification fails after save, do not attempt a second removal.
  if (!matches(after)) {
    throw new Error("Filter removal outcome uncertain; inspect before retrying.");
  }
  return { deleted: true, account: accountId, name: filterName, position, backup };
}

// Initialise only the existing summary database of an exact physical local
// folder. No updateFolder(), UI selection, filter execution or message move.
// A pending return is not proof of readiness; the caller must inspect again.
function initialiseLocalFolderIndex(accountId, path) {
  if (typeof accountId !== "string" || !accountId || typeof path !== "string" ||
      !path.startsWith("/") || path.slice(1).split("/").some(p =>
        !p || p === "." || p === ".." || /[\\\x00-\x1f\x7f]/.test(p))) {
    throw new Error("Exact non-root folder path required.");
  }
  const account = MailServices.accounts.getAccount(accountId);
  const server = account?.incomingServer;
  if (!server || account.key !== accountId) throw new Error("Unknown account.");
  // IMAP must not use local-store reparse or updateFolder as a fallback.
  if (server.type !== "none") return "unsupported";
  const owners = Array.from(MailServices.accounts.accounts).filter(a =>
    a.incomingServer?.key === server.key);
  if (owners.length !== 1 || owners[0].key !== accountId) {
    throw new Error("Ambiguous local account.");
  }
  const Ci = Components.interfaces;
  let folder = server.rootFolder;
  if (!folder?.isServer || folder.server?.key !== server.key) {
    throw new Error("Local account root unavailable.");
  }
  for (const name of path.slice(1).split("/")) {
    const matches = Array.from(folder.subFolders).filter(f =>
      f.name.toLowerCase() === name.toLowerCase());
    if (matches.length !== 1 || matches[0].name !== name) {
      throw new Error("Folder missing or ambiguous.");
    }
    folder = matches[0];
    if (folder.isServer || folder.server?.key !== server.key ||
        folder.flags & (Ci.nsMsgFolderFlags.Virtual | Ci.nsMsgFolderFlags.Queue)) {
      throw new Error("Unsupported local folder.");
    }
  }
  if (!folder.canFileMessages) throw new Error("Non-fileable local folder.");
  try {
    const db = folder.QueryInterface(Ci.nsIMsgLocalMailFolder)
      .getDatabaseWithReparse(null, null);
    return db ? "ready" : "pending";
  } catch (e) {
    if (typeof e?.result === "number" &&
        typeof Components.results.NS_ERROR_NOT_INITIALIZED === "number" &&
        (e.result >>> 0) === (Components.results.NS_ERROR_NOT_INITIALIZED >>> 0)) {
      return "pending";
    }
    throw e;
  }
}

var pauloFilters = class extends ExtensionCommon.ExtensionAPI {

  getAPI(context) {

    return {
      pauloFilters: {




        async update(accountId, filterName, spec) {

          const list = getNativeFilterList(accountId);

          const { filter, position } =
            findNativeFilter(list, filterName);

          assertEditableFilter(filter);

          if (!spec || typeof spec !== "object") {
            throw new Error("Invalid modification.");
          }

          const allowed = ["name", "description"];

          if (Object.keys(spec).some(k =>
              !allowed.includes(k))) {
            throw new Error("Unsupported modification.");
          }

          if (!Object.keys(spec).length) {
            throw new Error("No modification requested.");
          }

          const oldName = filter.filterName;
          const oldDescription = filter.filterDesc;

          const name = spec.name ?? oldName;
          const description =
            spec.description ?? oldDescription;

          const invalid = /[\x00-\x1f\x7f]/;

          if (typeof name !== "string" ||
              !name.trim() ||
              name.length > 255 ||
              invalid.test(name)) {
            throw new Error("Invalid filter name.");
          }

          if (typeof description !== "string" ||
              description.length > 4096 ||
              invalid.test(description)) {
            throw new Error("Invalid description.");
          }

          for (let i = 0; i < list.filterCount; i++) {

            if (i !== position &&
                list.getFilterAt(i).filterName
                  .trim().toLowerCase() ===
                name.trim().toLowerCase()) {
              throw new Error("Duplicate filter name.");
            }
          }

          if (name.trim() === oldName &&
              description === oldDescription) {
            return { updated: false, unchanged: true };
          }

          const backup = persistNativeModification(
            list,
            () => {
              filter.filterName = name.trim();
              filter.filterDesc = description;
            },
            () => {
              filter.filterName = oldName;
              filter.filterDesc = oldDescription;
            }
          );

          return {
            updated: true,
            account: accountId,
            previousName: oldName,
            name: filter.filterName,
            position,
            backup
          };
        },

        async addSender(accountId, filterName, sender) {

          const list = getNativeFilterList(accountId);

          const { filter, position } =
            findNativeFilter(list, filterName);

          assertEditableFilter(filter);

          if (filter.enabled) {
            throw new Error(
              "Disable the filter before adding senders."
            );
          }

          if (typeof sender !== "string" ||
              sender.length > 254 ||
              !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(sender)) {
            throw new Error("Invalid sender address.");
          }

          sender = sender.trim().toLowerCase();

          const Ci = Components.interfaces;
          const terms = Array.from(filter.searchTerms);

          if (!terms.length || terms.length >= 100) {
            throw new Error("Unsupported number of conditions.");
          }

          // Only extend unambiguous sender-only OR filters.
          // Mixed conditions must never be flattened.

          for (const term of terms) {

            if (term.attrib !== Ci.nsMsgSearchAttrib.Sender ||
                term.op !== Ci.nsMsgSearchOp.Is ||
                term.matchAll ||
                term.beginsGrouping ||
                term.endsGrouping ||
                (terms.length > 1 && term.booleanAnd)) {
              throw new Error(
                "Complex filter logic requires explicit review."
              );
            }
          }

          if (terms.some(term =>
              term.value.str.trim().toLowerCase() === sender)) {
            return {
              added: false,
              duplicate: true,
              name: filterName,
              sender
            };
          }

          const term = filter.createTerm();

          term.attrib = Ci.nsMsgSearchAttrib.Sender;
          term.op = Ci.nsMsgSearchOp.Is;
          term.booleanAnd = false;
          term.matchAll = false;

          const value = term.value;
          value.attrib = term.attrib;
          value.str = sender;
          term.value = value;

          const originalBoolean = terms[0].booleanAnd;

          const backup = persistNativeModification(
            list,
            () => {
              terms[0].booleanAnd = false;
              filter.appendTerm(term);
            },
            () => {
              terms[0].booleanAnd = originalBoolean;
              filter.searchTerms = terms;
            }
          );

          return {
            added: true,
            account: accountId,
            name: filterName,
            sender,
            position,
            conditions: filter.searchTerms.length,
            backup
          };
        },

        async enable(accountId, filterName, enabled) {

          const list = getNativeFilterList(accountId);

          const { filter, position } =
            findNativeFilter(list, filterName);

          assertEditableFilter(filter);

          if (typeof enabled !== "boolean") {
            throw new Error("Expected boolean enabled state.");
          }

          if (filter.enabled === enabled) {
            return {
              updated: false,
              unchanged: true,
              enabled
            };
          }

          if (enabled) {

            const Ci = Components.interfaces;
            const FA = Ci.nsMsgFilterAction;

            if (filter.filterType !== Ci.nsMsgFilterType.Manual) {
              throw new Error(
                "Only manual filters may be activated."
              );
            }

            const allowed = new Set([
              FA.MoveToFolder,
              FA.CopyToFolder,
              FA.MarkRead,
              FA.MarkFlagged,
              FA.AddTag
            ]);

            if (!filter.actionCount) {
              throw new Error("Filter has no actions.");
            }

            for (let i = 0; i < filter.actionCount; i++) {

              const action = filter.getActionAt(i);

              if (!allowed.has(action.type)) {
                throw new Error(
                  "Filter contains unsupported actions."
                );
              }
              if (action.type === FA.MoveToFolder || action.type === FA.CopyToFolder) {
                if (!resolveNativeDestination(action.targetFolderUri)) {
                  throw new Error("Invalid filter destination.");
                }
                assertNativeMessageDestination(MailUtils.getExistingFolder(action.targetFolderUri));
              }
            }
          }

          const previous = filter.enabled;

          const backup = persistNativeModification(
            list,
            () => { filter.enabled = enabled; },
            () => { filter.enabled = previous; }
          );

          return {
            updated: true,
            account: accountId,
            name: filterName,
            position,
            enabled,
            backup
          };
        },



        async run(accountId, filterName, folder, approved) {

          if (typeof approved !== "string" ||
              !approved) {
            throw new Error("Approved preview required.");
          }

          return await executeNativePreview(
            accountId,
            filterName,
            folder,
            approved
          );
        },

        async preview(accountId, filterName, folder) {

          return buildNativePreview(
            accountId,
            filterName,
            folder
          );
        },

        async resolveFolder(accountId, path) {

          if (typeof path !== "string" ||
              !path.startsWith("/") ||
              path === "/") {
            throw new Error("Invalid destination path.");
          }

          const account =
            MailServices.accounts.getAccount(accountId);

          const root =
            account?.incomingServer?.rootFolder;

          if (!root) {
            throw new Error("Account root not found.");
          }

          const parts = path.slice(1).split("/");

          if (parts.some(part =>
              !part || part === "." || part === "..")) {
            throw new Error("Invalid destination path.");
          }

          let folder = root;

          for (const part of parts) {

            const matches = Array.from(
              folder.subFolders
            ).filter(child => child.name === part);

            if (matches.length !== 1) {
              throw new Error(
                "Destination folder missing or ambiguous."
              );
            }

            folder = matches[0];
          }

          const resolved =
            resolveNativeDestination(folder.URI);

          if (!resolved ||
              resolved.account !== accountId ||
              resolved.path !== path) {
            throw new Error(
              "Destination identity could not be verified."
            );
          }

          assertNativeMessageDestination(folder);

          return {
            account: accountId,
            path,
            name: folder.name,
            uri: folder.URI
          };
        },

        async create(accountId, spec) {

          const account =
            MailServices.accounts.getAccount(accountId);

          const server = account?.incomingServer;

          if (!server?.canHaveFilters) {
            throw new Error(
              "Account does not support filters."
            );
          }

          if (!spec ||
              typeof spec.name !== "string" ||
              !spec.name.trim() ||
              spec.name.length > 255 ||
              /[\x00-\x1f\x7f]/.test(spec.name)) {
            throw new Error("Invalid filter name.");
          }

          const name = spec.name.trim();
          const list = server.getFilterList(null);

          for (let i = 0; i < list.filterCount; i++) {

            const existing = list.getFilterAt(i);

            if (existing.filterName.trim().toLowerCase() ===
                name.toLowerCase()) {
              throw new Error(
                "A filter with this name already exists."
              );
            }
          }

          const filter = list.createFilter(name);

          filter.enabled = false;
          filter.temporary = false;
          filter.filterType =
            Components.interfaces.nsMsgFilterType.Manual;

          appendNativeConditions(
            filter,
            spec.conditions,
            spec.match ?? "all"
          );

          appendNativeActions(
            filter,
            spec.actions
          );

          const position = list.filterCount;

          list.insertFilterAt(position, filter);

          try {

            list.saveToDefaultFile();

          } catch {

            try {
              list.removeFilterAt(position);
              list.saveToDefaultFile();
            } catch {
              throw new Error(
                "Filter save and rollback failed. " +
                "Inspect the native filter list before retrying."
              );
            }

            throw new Error(
              "Filter save failed. Rollback attempted. " +
              "Inspect the native filter list before retrying."
            );
          }

          return {
            created: true,
            account: accountId,
            name,
            position,
            enabled: false,
            type: filter.filterType,
            conditions: spec.conditions.length,
            actions: spec.actions.length
          };
        },

        async read(accountId, filterName) {
          const list = getNativeFilterList(accountId);
          const { filter, position } = findNativeFilter(list, filterName);
          return describeNativeFilter(accountId, filter, position);
        },

        async delete(accountId, filterName, approved) {
          return deleteNativeFilter(accountId, filterName, approved);
        },

        async initialiseLocalFolderIndex(accountId, path) {
          return initialiseLocalFolderIndex(accountId, path);
        },

        async noFolderReferences(accountId, path) {
          return noFolderReferences(accountId, path);
        },

        async list(accountId) {

          const account =
            MailServices.accounts.getAccount(accountId);

          const server = account?.incomingServer;

          if (!server?.canHaveFilters) {
            throw new Error(
              "Account does not support filters."
            );
          }

          const list =
            server.getFilterList(null);

          const filters = [];

          for (let i = 0; i < list.filterCount; i++) {

            const filter = list.getFilterAt(i);

            filters.push({
              position: i,
              name: filter.filterName,
              enabled: Boolean(filter.enabled),
              type: filter.filterType,
              unparseable: Boolean(filter.unparseable),
              temporary: Boolean(filter.temporary)
            });
          }

          return {
            account: accountId,
            count: filters.length,
            filters
          };
        }
      }
    };
  }
};

/*
 * MCP for Thunderbird - Paulo Edition
 * Extension of the original work by Wade J. Beckett.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { HANDLERS } from "../rpc.js";
import {
  assertAccountEnabled,
  assertFolderAllowed,
  assertFutureFolderAllowed
} from "../policy.js";

import { fail } from "../errors.js";
import { load } from "../settings.js";

import {
  withOrganisationLock,
  trackOrganisationWrite
} from "../organisation-lock.js";

import {
  assertHierarchyUnreserved
} from "../transfer-reservations.js";

import { previewFolderDeletion, executeFolderDeletion, reconcileFolderDeletion } from "../folder-deletion.js";

import { verifiedTreeTransfer } from "../transfer-tree.js";

const tb = () => globalThis.messenger;

function validName(name) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name !== name.trim() ||
    name.length > 200 ||
    /[/\\\x00-\x1f\x7f]/.test(name) ||
    name === "." ||
    name === ".."
  ) {
    fail("invalid_argument", "Invalid folder name.");
  }

  return name;
}

async function resolveFolder(account, path, settings) {
  assertAccountEnabled(account, settings);
  assertFolderAllowed(account, path, settings);

  if (path === "/") {
    const a = await tb().accounts.get(account, false);

    if (!a?.rootFolder?.id) {
      fail("not_found", "Account root not found.");
    }

    return a.rootFolder;
  }

  const folders = await tb().folders.query({
    accountId: account
  });

  const matching = folders.filter(f =>
    f.accountId === account && f.path === path
  );

  const folder = matching.length === 1
    ? matching[0] : null;

  if (!folder || folder.isVirtual ||
      folder.isUnified || folder.isTag) {
    fail("not_found", "Physical folder not found.");
  }

  return folder;
}

async function currentFolderSettings() {

  const settings = await load();

  if (settings.paused || !settings.groups?.organise) {
    fail("refused", "Folder organisation is disabled.");
  }

  return settings;
}

// Do not relocate roots of explicit access grants.
// Their identity is currently bound to the path.

function protectAuthorisedRoots(account, path, settings) {

  const roots = settings.allowedFolderTrees?.[account];

  if (Array.isArray(roots) &&
      roots.some(root => within(root, path))) {

    fail("refused", "Cannot relocate an authorised hierarchy root.");
  }
}

async function folderCreate(args, ctx, beforeWrite = () => {}) {
  const { account, folder, name } = args;
  const settings = ctx.settings;

  const childName = validName(name);

  const parent = await resolveFolder(
    account, folder, settings
  );

  const path =
    parent.path.replace(/\/+$/, "") + "/" + childName;

  assertFutureFolderAllowed(account, path, settings);

  const all = await tb().folders.query({
    accountId: account
  });

  const forbidden = ["trash", "junk", "outbox"];

  if (all.some(f =>
    f.specialUse?.some(u => forbidden.includes(u)) &&
    (parent.path === f.path ||
     parent.path.startsWith(f.path + "/"))
  )) {
    fail("refused", "Protected folder.");
  }

  if (all.some(f => f.path === path)) {
    fail("refused", "Folder already exists.");
  }

  const caps =
    await tb().folders.getFolderCapabilities(parent.id);

  if (caps?.canAddSubfolders === false) {
    fail("refused", "Cannot create subfolders here.");
  }

  await assertHierarchyUnreserved([
    { account, folder: path }
  ]);

  const current = await currentFolderSettings();

  const actual = await resolveFolder(
    account, folder, current
  );

  if (actual.id !== parent.id) {
    fail("refused", "Parent folder identity changed.");
  }

  assertFutureFolderAllowed(account, path, current);

  const latestFolders = await listFolders(account);

  checkProtected(actual, latestFolders);

  if (latestFolders.some(f =>
    f.path.toLowerCase() === path.toLowerCase()
  )) {
    fail("refused", "Destination already exists.");
  }

  const latest = await currentFolderSettings();

  assertAccountEnabled(account, latest);
  assertFolderAllowed(account, actual.path, latest);
  assertFutureFolderAllowed(account, path, latest);

  beforeWrite();

  const created = await trackOrganisationWrite(
    () => tb().folders.create(actual.id, childName)
  );

  return {
    created: true,
    account: created.accountId,
    name: created.name,
    path: created.path
  };
}

// Folder handlers are registered below.

// ---- Folder hierarchy management ----

function within(path, root) {
  return path === root ||
    path.startsWith(root.replace(/\/+$/, "") + "/");
}

async function listFolders(account) {
  const folders = await tb().folders.query({
    accountId: account
  });

  if (!Array.isArray(folders)) {
    fail("thunderbird_error", "Cannot enumerate folders.");
  }

  return folders;
}

function checkProtected(folder, all, source = false) {
  const forbidden = [
    "trash", "junk", "outbox"
  ];

  for (const f of all) {
    const uses = f.specialUse || [];

    if (
      uses.some(u => forbidden.includes(u)) &&
      within(folder.path, f.path)
    ) {
      fail("refused", "Protected folder.");
    }

    if (
      source &&
      uses.length > 0 &&
      within(f.path, folder.path)
    ) {
      fail("refused", "Hierarchy contains a special folder.");
    }
  }
}

function checkTree(account, folder, all, settings) {
  for (const f of all) {
    if (within(f.path, folder.path)) {
      assertFolderAllowed(account, f.path, settings);
    }
  }

  for (const ex of settings.excludedFolders || []) {
    if (
      ex.accountId === account &&
      within(ex.path, folder.path)
    ) {
      fail("excluded", "Hierarchy contains excluded folders.");
    }
  }
}

function checkDestination(
  account, path, source, all, settings,
  destinationFolders = all
) {
  const tree = all.filter(
    f => within(f.path, source.path)
  );

  for (const f of tree) {
    const future =
      path + f.path.slice(source.path.length);

    assertFutureFolderAllowed(account, future, settings);
  }

  assertFutureFolderAllowed(account, path, settings);

  if (destinationFolders.some(f =>
    f.path.toLowerCase() === path.toLowerCase() ||
    f.path.toLowerCase().startsWith(
      path.toLowerCase() + "/"
    )
  )) {
    fail("refused", "Destination already exists.");
  }
}

function folderResult(operation, oldPath, folder) {
  return {
    success: true,
    operation,
    account: folder.accountId,
    old_path: oldPath,
    new_path: folder.path,
    name: folder.name,
    refresh_required: true
  };
}

// Serialize changes made through the new tools.

async function serialFolder(fn) {

  return withOrganisationLock(fn);
}

// ---- folder_rename ----

async function folderRename(args, ctx) {
  const { account, folder, name } = args;
  const settings = ctx.settings;
  const newName = validName(name);

  if (folder === "/") {
    fail("refused", "Cannot rename account root.");
  }

  const source = await resolveFolder(
    account, folder, settings
  );

  const all = await listFolders(account);

  checkProtected(source, all, true);
  checkTree(account, source, all, settings);

  const parentPath = source.path.slice(
    0, source.path.lastIndexOf("/")
  );

  const newPath = parentPath + "/" + newName;

  checkDestination(
    account, newPath, source, all, settings
  );

  const caps =
    await tb().folders.getFolderCapabilities(source.id);

  if (caps?.canBeRenamed !== true) {
    fail("refused", "Folder cannot be renamed.");
  }

  await assertHierarchyUnreserved([
    { account, folder: source.path },
    { account, folder: newPath }
  ]);

  const current = await currentFolderSettings();

  const actual = await resolveFolder(
    account, folder, current
  );

  if (actual.id !== source.id ||
      actual.path !== source.path) {
    fail("refused", "Source folder identity changed.");
  }

  const latestFolders = await listFolders(account);

  checkProtected(actual, latestFolders, true);
  checkTree(account, actual, latestFolders, current);
  protectAuthorisedRoots(account, actual.path, current);

  checkDestination(
    account, newPath, actual,
    latestFolders, current
  );

  const latest = await currentFolderSettings();

  assertAccountEnabled(account, latest);
  assertFolderAllowed(account, actual.path, latest);
  checkTree(account, actual, latestFolders, latest);
  protectAuthorisedRoots(account, actual.path, latest);

  checkDestination(
    account, newPath, actual,
    latestFolders, latest
  );

  const oldPath = actual.path;

  const renamed = await trackOrganisationWrite(
    () => tb().folders.rename(actual.id, newName)
  );

  return folderResult(
    "rename", oldPath, renamed
  );
}

// ---- folder_move and folder_copy ----

async function folderTransfer(args, ctx, copy) {
  if (args.verified !== undefined && typeof args.verified !== "boolean") {
    fail("invalid_argument", "verified must be a boolean.");
  }
  if (args.verified === true) {
    return verifiedTreeTransfer(args, copy, {
      resolveFolder, listFolders, checkProtected, checkTree, validName,
      create: folderCreate
    });
  }
  if (["resume", "batch_limit", "retention_folder", "abandon_plan"].some(k => Object.hasOwn(args, k))) {
    fail("invalid_argument", "Batch and retention options require verified=true.");
  }

  const { account, folder, destination } = args;
  const settings = ctx.settings;

  const destinationAccount =
    args.destination_account ?? account;

  if (typeof destinationAccount !== "string" ||
      !destinationAccount.trim()) {
    fail("invalid_argument", "Invalid destination account.");
  }

  const crossAccount = account !== destinationAccount;

  assertAccountEnabled(account, settings);
  assertAccountEnabled(destinationAccount, settings);

  if (folder === "/") {
    fail("refused", "Cannot transfer account root.");
  }

  const source = await resolveFolder(
    account, folder, settings
  );

  const target = await resolveFolder(
    destinationAccount, destination, settings
  );

  if (source.accountId !== account ||
      target.accountId !== destinationAccount) {
    fail("refused", "Folder account mismatch.");
  }

  if (!crossAccount &&
      within(target.path, source.path)) {
    fail("refused", "Cannot transfer into own hierarchy.");
  }

  // Cross-account moves remain disabled until
  // cross-account copies have passed integrity tests.
  if (crossAccount && !copy) {
    fail("refused",
      "Cross-account folder movement requires prior integrity validation.");
  }

  const all = await listFolders(account);

  const destinationFolders = crossAccount
    ? await listFolders(destinationAccount)
    : all;

  checkProtected(source, all, true);
  checkProtected(target, destinationFolders);

  checkTree(account, source, all, settings);

  const newPath =
    target.path.replace(/\/+$/, "") +
    "/" + source.name;

  checkDestination(
    destinationAccount,
    newPath,
    source,
    all,
    settings,
    destinationFolders
  );

  const caps =
    await tb().folders.getFolderCapabilities(target.id);

  if (caps?.canAddSubfolders !== true) {
    fail("refused", "Destination cannot hold subfolders.");
  }

  if (!copy) {

    const sourceCaps =
      await tb().folders.getFolderCapabilities(source.id);

    if (sourceCaps?.canBeDeleted !== true) {
      fail("refused", "Source cannot be moved safely.");
    }
  }

  // Recheck authorisation just before the operation.

  const current = await load();

  if (current.paused || !current.groups?.organise) {
    fail("refused", "Folder organisation is disabled.");
  }

  assertAccountEnabled(account, current);
  assertAccountEnabled(destinationAccount, current);

  assertFolderAllowed(account, source.path, current);

  assertFolderAllowed(
    destinationAccount, target.path, current
  );

  checkTree(account, source, all, current);

  checkDestination(
    destinationAccount,
    newPath,
    source,
    all,
    current,
    destinationFolders
  );

  await assertHierarchyUnreserved([
    { account, folder: source.path },
    {
      account: destinationAccount,
      folder: newPath
    }
  ]);

  const refreshed = await currentFolderSettings();

  const actualSource = await resolveFolder(
    account, folder, refreshed
  );

  const actualTarget = await resolveFolder(
    destinationAccount, destination, refreshed
  );

  if (
    actualSource.id !== source.id ||
    actualSource.path !== source.path ||
    actualTarget.id !== target.id ||
    actualTarget.path !== target.path ||
    actualSource.name !== source.name
  ) {
    fail("refused", "Folder identity changed.");
  }

  const latestFolders = await listFolders(account);

  const latestDestinations = crossAccount
    ? await listFolders(destinationAccount)
    : latestFolders;

  checkProtected(actualSource, latestFolders, true);
  checkProtected(actualTarget, latestDestinations);

  const latest = await currentFolderSettings();

  assertAccountEnabled(account, latest);

  assertAccountEnabled(
    destinationAccount, latest
  );

  assertFolderAllowed(
    account, actualSource.path, latest
  );

  assertFolderAllowed(
    destinationAccount, actualTarget.path, latest
  );

  checkTree(
    account, actualSource,
    latestFolders, latest
  );

  if (!copy) {
    protectAuthorisedRoots(
      account, actualSource.path, latest
    );
  }

  checkDestination(
    destinationAccount,
    newPath,
    actualSource,
    latestFolders,
    latest,
    latestDestinations
  );

  const oldPath = actualSource.path;

  const result = await trackOrganisationWrite(
    () => copy
      ? tb().folders.copy(
          actualSource.id, actualTarget.id
        )
      : tb().folders.move(
          actualSource.id, actualTarget.id
        )
  );

  const out = folderResult(
    copy ? "copy" : "move",
    oldPath,
    result
  );

  if (crossAccount) {

    out.source_account = account;
    out.destination_account = destinationAccount;
    out.integrity_verified = false;

    if (result.accountId !== destinationAccount ||
        result.path !== newPath) {

      out.success = false;
      out.warning =
        "Unexpected destination. Inspect both accounts before retrying.";
    }
  }

  return out;
}

HANDLERS.folder_create = (args, ctx) =>
  serialFolder(() => folderCreate(args, ctx));

HANDLERS.folder_rename = (args, ctx) =>
  serialFolder(() => folderRename(args, ctx));

HANDLERS.folder_move = (args, ctx) =>
  serialFolder(() => folderTransfer(args, ctx, false));

HANDLERS.folder_copy = (args, ctx) =>
  serialFolder(() => folderTransfer(args, ctx, true));

// Separate guarded operation, never a generic exception to protected folders.
HANDLERS.folder_delete_preview = (args, ctx) => serialFolder(() => previewFolderDeletion(args));
HANDLERS.folder_delete = (args, ctx) => serialFolder(() => executeFolderDeletion(args));

HANDLERS.folder_delete_reconcile = (args, ctx) => serialFolder(() => reconcileFolderDeletion(args));

import {
  withOrganisationLock,
  trackOrganisationWrite
} from "../organisation-lock.js";

import {
  assertHierarchyUnreserved
} from "../transfer-reservations.js";

/*
 * MCP for Thunderbird - Paulo Edition
 * Native filter inspection.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { HANDLERS } from "../rpc.js";
import { load } from "../settings.js";
import {
  assertAccountEnabled,
  assertFolderAllowed
} from "../policy.js";
import { fail } from "../errors.js";

const tb = () => globalThis.messenger;

async function authorisedAccount(account, write = false) {

  if (typeof account !== "string" || !account.trim()) {
    fail("invalid_argument", "An account is required.");
  }

  const settings = await load();

  if (settings.paused || !settings.groups?.read) {
    fail("refused", "Filter inspection is disabled.");
  }

  if (write && !settings.groups?.organise) {
    fail("refused", "Filter modification is disabled.");
  }

  assertAccountEnabled(account, settings);

  if (Object.hasOwn(settings.allowedFolderTrees || {}, account)) {
    fail("excluded",
      "Account-wide filter operations require unrestricted folder access.");
  }



  const accounts = await tb().accounts.list(false);
  const selected = accounts.find(a => a.id === account);

  if (!selected) {
    fail("not_found", "Account not found.");
  }

  // Account-wide inspection requires unrestricted
  // access to the selected account.

  if ((settings.excludedFolders || []).some(
      e => e.accountId === account)) {
    fail("excluded",
      "Selected account contains excluded folders.");
  }

  if (Object.hasOwn(settings.knownFolders || {}, account)) {
    fail("excluded",
      "Selected account has folder review restrictions.");
  }

  return { account, settings, accounts };
}


async function validateDestination(destination, settings) {

  if (!destination ||
      typeof destination.account !== "string" ||
      typeof destination.path !== "string" ||
      !destination.path.startsWith("/") ||
      destination.path === "/") {
    return null;
  }

  try {
    assertAccountEnabled(destination.account, settings);

    assertFolderAllowed(
      destination.account,
      destination.path,
      settings
    );

    const folders = await tb().folders.query({
      accountId: destination.account
    });

    const matches = folders.filter(f =>
      f.accountId === destination.account &&
      f.path === destination.path &&
      !f.isVirtual &&
      !f.isUnified &&
      !f.isTag
    );

    if (matches.length !== 1) {
      return null;
    }

    const folder = matches[0];

    // Outbox is never a filter destination, even below the queue root.
    if (folders.some(f => f.accountId === destination.account &&
      f.specialUse?.includes("outbox") &&
      (folder.path === f.path || folder.path.startsWith(f.path + "/")))) {
      return null;
    }

    // Recheck current permissions after native lookup.
    const current = await load();

    if (current.paused || !current.groups?.read) {
      return null;
    }

    assertAccountEnabled(folder.accountId, current);
    assertFolderAllowed(folder.accountId, folder.path, current);

    return {
      account: folder.accountId,
      path: folder.path,
      name: folder.name
    };

  } catch {
    return null;
  }
}

async function filterList(args) {

  const { account } =
    await authorisedAccount(args.account);

  const result = await tb().pauloFilters.list(account);

  await authorisedAccount(account);

  return result;
}

async function filterRead(args) {

  if (typeof args.name !== "string" ||
      !args.name.trim()) {
    fail("invalid_argument", "A filter name is required.");
  }

  const { account } =
    await authorisedAccount(args.account);

  const result = await tb().pauloFilters.read(
    account,
    args.name
  );

  // Recheck authorisation before returning data.

  const { settings } = await authorisedAccount(account);

  for (const action of result.actions || []) {

    const hasDestination =
      Object.hasOwn(action, "targetFolderUri") ||
      Object.hasOwn(action, "destination");

    if (hasDestination) {
      const candidate = action.destination;

      delete action.targetFolderUri;
      delete action.destination;

      const destination =
        await validateDestination(candidate, settings);

      if (destination) {
        action.destination = destination;
      } else {
        action.destinationPendingValidation = true;
      }
    }

    // Custom actions may contain opaque references.
    if (Object.hasOwn(action, "customId")) {
      delete action.value;
      action.valuePendingValidation = true;
    }
  }

  const final = await authorisedAccount(account);

  for (const action of result.actions || []) {
    if (!action.destination) continue;

    try {
      assertAccountEnabled(
        action.destination.account, final.settings
      );

      assertFolderAllowed(
        action.destination.account,
        action.destination.path,
        final.settings
      );
    } catch {
      delete action.destination;
      action.destinationPendingValidation = true;
    }
  }

  return result;
}


let filterWriteBusy = false;

async function filterCreate(args) {

  if (filterWriteBusy) {
    fail("refused", "Another filter modification is in progress.");
  }

  filterWriteBusy = true;

  try {

    const { account, settings } =
      await authorisedAccount(args.account, true);

    if (typeof args.name !== "string" ||
        !args.name.trim() ||
        args.name.length > 255) {
      fail("invalid_argument", "Invalid filter name.");
    }

    if (!Array.isArray(args.conditions) ||
        args.conditions.length < 1 ||
        args.conditions.length > 100) {
      fail("invalid_argument", "Expected 1 to 100 conditions.");
    }

    const fields = ["from", "to", "subject"];
    const operators = ["contains", "is", "begins", "ends"];

    const conditions = args.conditions.map(c => {

      if (!c ||
          !fields.includes(c.field) ||
          !operators.includes(c.op) ||
          typeof c.value !== "string" ||
          !c.value.trim() ||
          c.value.length > 4096) {
        fail("invalid_argument", "Invalid filter condition.");
      }

      return {
        field: c.field,
        op: c.op,
        value: c.value
      };
    });

    const match = args.match ?? "all";

    if (!["all", "any"].includes(match)) {
      fail("invalid_argument", "Invalid match mode.");
    }

    if (!Array.isArray(args.actions) ||
        args.actions.length < 1 ||
        args.actions.length > 20) {
      fail("invalid_argument", "Expected 1 to 20 actions.");
    }

    const actions = [];

    for (const spec of args.actions) {

      if (!spec ||
          !["move", "copy", "tag", "mark_read", "flag"]
            .includes(spec.type)) {
        fail("invalid_argument", "Unsupported filter action.");
      }

      if (spec.type === "move" || spec.type === "copy") {

        const destinationAccount =
          spec.destination_account ?? account;

        const destination = await validateDestination({
          account: destinationAccount,
          path: spec.folder
        }, settings);

        if (!destination) {
          fail("refused", "Destination is not authorised or available.");
        }

        const resolved =
          await tb().pauloFilters.resolveFolder(
            destination.account,
            destination.path
          );

        if (!resolved ||
            resolved.account !== destination.account ||
            resolved.path !== destination.path ||
            typeof resolved.uri !== "string" ||
            !resolved.uri) {
          fail("refused", "Destination identity could not be verified.");
        }

        actions.push({
          type: spec.type,
          destinationAccount: destination.account,
          destinationPath: destination.path,
          targetFolderUri: resolved.uri
        });

      } else if (spec.type === "tag") {

        if (typeof spec.value !== "string" ||
            !spec.value.trim()) {
          fail("invalid_argument", "A tag key is required.");
        }

        actions.push({
          type: "tag",
          value: spec.value
        });

      } else {

        actions.push({ type: spec.type });
      }
    }

    // Recheck authorisation immediately before writing.

    const final = await authorisedAccount(account, true);
    const current = await load();

    if (current.paused ||
        !current.groups?.read ||
        !current.groups?.organise) {
      fail("refused", "Filter modification is disabled.");
    }

    assertAccountEnabled(account, current);

    if ((current.excludedFolders || []).some(
        e => e.accountId === account) ||
        Object.hasOwn(current.knownFolders || {}, account) ||
        Object.hasOwn(current.allowedFolderTrees || {}, account)) {
      fail("excluded", "Account has folder restrictions.");
    }

    for (const action of actions) {

      if (action.destinationAccount) {

        assertAccountEnabled(
          action.destinationAccount,
          current
        );

        assertFolderAllowed(
          action.destinationAccount,
          action.destinationPath,
          current
        );
      }
    }

    return await trackOrganisationWrite(() => tb().pauloFilters.create(account, {
      name: args.name.trim(),
      conditions,
      match,
      actions
    }));

  } finally {

    filterWriteBusy = false;
  }
}

HANDLERS.filter_list = filterList;
HANDLERS.filter_read = filterRead;

HANDLERS.filter_create = args =>
  withOrganisationLock(() => filterCreate(args));


// Shared filter modification and execution infrastructure.

const pendingPreviews = new Map();

const PREVIEW_TTL = 10 * 60 * 1000;

async function withFilterWriteLock(operation) {

  if (filterWriteBusy) {
    fail("refused", "Another filter modification is in progress.");
  }

  filterWriteBusy = true;

  try {
    return await operation();
  } finally {
    filterWriteBusy = false;
  }
}

function requireFilterName(args) {

  if (typeof args.name !== "string" ||
      !args.name.trim()) {
    fail("invalid_argument", "A filter name is required.");
  }
}

function invalidatePreviews() {
  pendingPreviews.clear();
}

function cleanExpiredPreviews() {

  const now = Date.now();

  for (const [id, preview] of pendingPreviews) {

    if (preview.expires <= now) {
      pendingPreviews.delete(id);
    }
  }
}

async function validateFilterActions(actions, settings) {

  if (!Array.isArray(actions) || !actions.length) {
    fail("refused", "Filter actions unavailable.");
  }

  // Native Thunderbird action identifiers.
  const allowed = new Set([1, 16, 4, 7, 17]);

  for (const action of actions) {

    if (!allowed.has(action.type)) {
      fail("refused", "Unsupported filter action.");
    }

    if (action.type === 1 || action.type === 16) {

      const destination = await validateDestination(
        action.destination,
        settings
      );

      if (!destination) {
        fail("refused", "Unauthorised filter destination.");
      }
    }
  }
}

async function finalFilterAuthorisation(
  account, actions = [], source = null
) {

  await authorisedAccount(account, true);

  const settings = await load();

  if (settings.paused ||
      !settings.groups?.read ||
      !settings.groups?.organise) {
    fail("refused", "Filter modification is disabled.");
  }

  assertAccountEnabled(account, settings);

  if ((settings.excludedFolders || []).some(
      e => e.accountId === account) ||
      Object.hasOwn(settings.knownFolders || {}, account) ||
      Object.hasOwn(settings.allowedFolderTrees || {}, account)) {
    fail("excluded", "Account has folder restrictions.");
  }

  if (source) {
    assertFolderAllowed(account, source, settings);
  }

  for (const action of actions) {

    if (action.destination) {

      assertAccountEnabled(
        action.destination.account,
        settings
      );

      assertFolderAllowed(
        action.destination.account,
        action.destination.path,
        settings
      );
    }
  }
}

async function filterUpdate(args) {

  return await withFilterWriteLock(async () => {

    requireFilterName(args);

    await authorisedAccount(args.account, true);

    const spec = {};

    if (Object.hasOwn(args, "new_name")) {

      if (typeof args.new_name !== "string" ||
          !args.new_name.trim() ||
          args.new_name.length > 255) {
        fail("invalid_argument", "Invalid new filter name.");
      }

      spec.name = args.new_name;
    }

    if (Object.hasOwn(args, "description")) {

      if (typeof args.description !== "string" ||
          args.description.length > 4096) {
        fail("invalid_argument", "Invalid filter description.");
      }

      spec.description = args.description;
    }

    if (!Object.keys(spec).length) {
      fail("invalid_argument", "No modification requested.");
    }

    await finalFilterAuthorisation(args.account);

    invalidatePreviews();

    return await trackOrganisationWrite(() => tb().pauloFilters.update(
      args.account,
      args.name,
      spec
    ));
  });
}

// Exact-name deletion is only offered for disabled, inspectable filters.
// The unredacted native snapshot stays internal, never in the response.
async function filterDelete(args) {
  return withFilterWriteLock(async () => {
    requireFilterName(args);
    if (args.confirm !== true) {
      fail("refused", "Explicit confirmation of filter deletion is required.");
    }
    await authorisedAccount(args.account, true);
    const filter = await tb().pauloFilters.read(args.account, args.name);
    if (!filter || filter.account !== args.account || filter.name !== args.name ||
        filter.enabled !== false || filter.temporary !== false ||
        filter.unparseable !== false || !Array.isArray(filter.warnings) ||
        filter.warnings.length) {
      fail("refused", "Only a disabled, inspectable, non-temporary filter may be deleted.");
    }
    const approved = JSON.stringify(filter);
    await finalFilterAuthorisation(args.account);
    invalidatePreviews();
    try {
      return await trackOrganisationWrite(() =>
        tb().pauloFilters.delete(args.account, args.name, approved));
    } catch {
      // Never retry native removal after an ambiguous error. The native API
      // attempts rollback and retains a backup when mutation has begun.
      fail("thunderbird_error", "Filter deletion was refused or failed. Inspect the filter list and any native backup before retrying.");
    }
  });
}

async function filterAddSender(args) {

  return await withFilterWriteLock(async () => {

    requireFilterName(args);

    const { settings } =
      await authorisedAccount(args.account, true);

    if (typeof args.sender !== "string" ||
        args.sender.length > 254 ||
        !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(args.sender) ||
        /[\x00-\x1f\x7f]/.test(args.sender)) {
      fail("invalid_argument", "Invalid sender address.");
    }

    const filter = await tb().pauloFilters.read(
      args.account,
      args.name
    );

    if (filter.enabled || filter.unparseable ||
        filter.temporary || filter.warnings?.length) {
      fail("refused", "Filter cannot safely be extended.");
    }

    await validateFilterActions(
      filter.actions,
      settings
    );

    await finalFilterAuthorisation(
      args.account,
      filter.actions
    );

    invalidatePreviews();

    return await trackOrganisationWrite(() => tb().pauloFilters.addSender(
      args.account,
      args.name,
      args.sender
    ));
  });
}

async function filterEnable(args) {

  return await withFilterWriteLock(async () => {

    requireFilterName(args);

    const { settings } =
      await authorisedAccount(args.account, true);

    if (typeof args.enabled !== "boolean") {
      fail("invalid_argument", "Expected boolean enabled state.");
    }

    let actions = [];

    if (args.enabled) {

      const filter = await tb().pauloFilters.read(
        args.account,
        args.name
      );

      if (filter.unparseable ||
          filter.temporary ||
          filter.warnings?.length) {
        fail("refused", "Filter cannot safely be activated.");
      }

      actions = filter.actions;

      await validateFilterActions(actions, settings);
    }

    await finalFilterAuthorisation(
      args.account,
      actions
    );

    invalidatePreviews();

    return await trackOrganisationWrite(() => tb().pauloFilters.enable(
      args.account,
      args.name,
      args.enabled
    ));
  });
}

async function filterRunPreview(args) {

  requireFilterName(args);

  const { settings } =
    await authorisedAccount(args.account, true);

  if (typeof args.folder !== "string" ||
      !args.folder.startsWith("/") ||
      args.folder === "/") {
    fail("invalid_argument", "Invalid source folder.");
  }

  assertFolderAllowed(
    args.account,
    args.folder,
    settings
  );

  const source = await validateDestination({
    account: args.account,
    path: args.folder
  }, settings);

  if (!source) {
    fail("refused", "Source folder unavailable.");
  }

  const preview = await tb().pauloFilters.preview(
    args.account,
    args.name,
    args.folder
  );

  await validateFilterActions(
    preview.actions,
    settings
  );

  await finalFilterAuthorisation(
    args.account,
    preview.actions,
    args.folder
  );

  cleanExpiredPreviews();

  let previewId = null;

  if (preview.executable) {

    while (pendingPreviews.size >= 10) {
      pendingPreviews.delete(
        pendingPreviews.keys().next().value
      );
    }

    previewId = crypto.randomUUID();

    pendingPreviews.set(previewId, {
      account: args.account,
      name: args.name,
      folder: args.folder,
      snapshot: JSON.stringify(preview),
      expires: Date.now() + PREVIEW_TTL
    });
  }

  return {
    ...preview,
    preview_id: previewId,
    expires_in_seconds: previewId ? 600 : null,
    confirmation_required: Boolean(previewId)
  };
}

async function filterRun(args) {

  return await withFilterWriteLock(async () => {

    if (args.confirm !== true ||
        typeof args.preview_id !== "string") {
      fail("refused", "Explicit preview confirmation required.");
    }

    cleanExpiredPreviews();

    const approval =
      pendingPreviews.get(args.preview_id);

    if (!approval) {
      fail("refused", "Preview is missing or expired.");
    }

    if (args.account !== approval.account) {
      fail("refused", "Preview account mismatch.");
    }

    // Consume the token before attempting execution.
    // Failed or uncertain runs must never be retried
    // using the same preview.

    pendingPreviews.delete(args.preview_id);

    const { settings } =
      await authorisedAccount(approval.account, true);

    const preview = JSON.parse(approval.snapshot);

    assertFolderAllowed(
      approval.account,
      approval.folder,
      settings
    );

    await validateFilterActions(
      preview.actions,
      settings
    );

    await finalFilterAuthorisation(
      approval.account,
      preview.actions,
      approval.folder
    );

    const locations = [{
      account: approval.account,
      folder: approval.folder
    }];

    for (const action of preview.actions) {

      if (action.type === 1 ||
          action.type === 16) {

        locations.push({
          account: action.destination.account,
          folder: action.destination.path
        });
      }
    }

    await assertHierarchyUnreserved(locations);

    await finalFilterAuthorisation(
      approval.account,
      preview.actions,
      approval.folder
    );

    invalidatePreviews();

    return await trackOrganisationWrite(
      () => tb().pauloFilters.run(
        approval.account,
        approval.name,
        approval.folder,
        approval.snapshot
      )
    );
  });
}

HANDLERS.filter_update = args =>
  withOrganisationLock(() => filterUpdate(args));
HANDLERS.filter_delete = args =>
  withOrganisationLock(() => filterDelete(args));
HANDLERS.filter_add_sender = args =>
  withOrganisationLock(() => filterAddSender(args));
HANDLERS.filter_enable = args =>
  withOrganisationLock(() => filterEnable(args));
HANDLERS.filter_run_preview = filterRunPreview;
HANDLERS.filter_run = args =>
  withOrganisationLock(() => filterRun(args));

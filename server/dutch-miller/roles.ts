import { db, ensureSchema } from "../db.js";
import { DM_PAGES, DM_PAGE_KEYS, isDmPage, type DmPageKey } from "./pages.js";

/**
 * Named roles, each carrying a set of Dutch Miller pages.
 *
 * Access used to be a per-person list of tick-boxes. That works for three
 * people and stops working at thirty: nobody can answer "what can a
 * service writer see?" without opening thirty rows, and granting a new
 * page to a job means finding everybody who holds it. A role is that
 * answer written down once.
 *
 * Two roles are BUILT IN and cannot be deleted or renamed:
 *
 *   administrator — every page, plus Users and Settings
 *   general user  — no pages at all until somebody grants them
 *
 * The second one exists so that assigning a role is never a way to
 * accidentally grant everything: the default a new person lands on gives
 * nothing away.
 *
 * Account admin is NOT a role. It stays pinned in configuration (see
 * `users.ts`), because a role that could be edited is a role that could
 * be edited to lock the owner out.
 */

export type DmRoleDef = {
  key: string;
  name: string;
  /** Empty for a shared template role; an account id for an account's own. */
  accountId: string;
  pages: DmPageKey[];
  /** May delete a member record, with a note. Off unless granted. */
  deletesSignups: boolean;
  /** May remove RFID numbers from the pool, with a note. Off unless granted. */
  deletesRfid: boolean;
  /** Can open RFID Inventory, but changes nothing on it. */
  rfidReadOnly: boolean;
  /** May approve a vendor, or send one back. Off unless granted. */
  approvesVendors: boolean;
  /** May open Users, Settings and the audit trail. */
  administers: boolean;
  /** May mark a member signup approved. Only the built-in CSC role. */
  approves: boolean;
  /** Built in: editable pages for the admin role, but never renamed or removed. */
  builtin: boolean;
  /** How many people hold it. Filled in by `listRoles`. */
  holders?: number;
  createdAt: string | null;
  createdBy: string | null;
};

export const ADMIN_ROLE = "administrator";
export const DEFAULT_ROLE = "general-user";
/**
 * The one role that can approve a membership.
 *
 * Approving is not an administrative act — it is somebody at the
 * customer service centre checking a signup and putting their name on
 * it. Separating it from `administers` is the whole point: an
 * administrator manages who can use the app, which is a different job
 * from deciding that a member may wash.
 */
export const CSC_ROLE = "csc";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dm_roles (
  key         text        PRIMARY KEY,
  name        text        NOT NULL,
  pages       jsonb       NOT NULL DEFAULT '[]'::jsonb,
  administers boolean     NOT NULL DEFAULT false,
  builtin     boolean     NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text        NOT NULL DEFAULT ''
);
/* Approving is its own permission, not a consequence of administering. */
ALTER TABLE dm_roles ADD COLUMN IF NOT EXISTS approves boolean NOT NULL DEFAULT false;
/*
 * Deleting, per role.
 *
 * Deleting was the account administrator's alone, which is right while
 * there is one person doing it and wrong the moment somebody else has
 * to. These two make it grantable without making it ordinary: off for
 * every role until an account administrator ticks them, separate from
 * each other because removing a tag from the pool and striking a
 * membership are different jobs, and never implied by administering.
 *
 * Neither deletes anything outright: both are soft deletes, the row
 * stays with the note, and that is what makes this safe to grant at
 * all.
 */
ALTER TABLE dm_roles ADD COLUMN IF NOT EXISTS deletes_signups boolean NOT NULL DEFAULT false;
ALTER TABLE dm_roles ADD COLUMN IF NOT EXISTS deletes_rfid boolean NOT NULL DEFAULT false;
/*
 * RFID Inventory, to look at and not to touch.
 *
 * Most people who need the page need it to answer a question --
 * which tag went on that car, how many are left -- and not to change
 * anything. Opening it was all-or-nothing, so answering the question
 * meant also being able to hold tags back and spend them.
 *
 * A modifier on the page rather than a second page, because it is
 * the same page: the rows, the counts and the search are identical,
 * and only the buttons differ. Off by default, so no existing role
 * loses anything.
 */
ALTER TABLE dm_roles ADD COLUMN IF NOT EXISTS rfid_read_only boolean NOT NULL DEFAULT false;
/*
 * Signing a vendor off.
 *
 * Its own grant rather than borrowing the CSC one: approving a
 * membership says a car may be washed, and approving a vendor says
 * a company may be paid. Different question, different person,
 * often a different department. Off until granted.
 */
ALTER TABLE dm_roles ADD COLUMN IF NOT EXISTS approves_vendors boolean NOT NULL DEFAULT false;
/*
 * Whose role this is.
 *
 * EMPTY means the shared template's: it exists in every partner
 * account, a change to it changes them all, and only a platform
 * account administrator writes one. Every role that existed before
 * this column is one of those, which is what the default says.
 *
 * An account id means the role belongs to that partner alone. A
 * dealership knows what its own jobs are called and should not have
 * to ask MOJO to add "Service Writer" — but the role it adds is
 * ITS role, invisible and inapplicable everywhere else.
 *
 * Enforced in dmAccessFor as well as here: a role carried into
 * another account grants nothing there, so an account-local role
 * cannot become a way into a partner somebody was never given.
 */
ALTER TABLE dm_roles ADD COLUMN IF NOT EXISTS account_id text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS dm_roles_account ON dm_roles (account_id);
`;

/*
 * Member Signups became two grants: reviewing and adding.
 *
 * Every role that could open it could do both, so each keeps both —
 * a split must not quietly take Add New away from a dealership the
 * morning it ships. Run ONCE, behind a marker row, or an
 * administrator who deliberately removes Add New would find it back
 * on the next restart.
 */
const SPLIT_MARK = "pages_split_member_signups";
const BACKFILL_ADD = `
UPDATE dm_roles
   SET pages = pages || '["member-signups-add"]'::jsonb
 WHERE pages ? 'member-signups' AND NOT (pages ? 'member-signups-add');
`;

/*
 * Documents is a new grant, and the owner's rule for it is that the
 * partners' people and MOJO's own can upload to their site. Every role
 * that already opens at least one page therefore gets it, once. A role
 * with NO pages stays empty: that is somebody's deliberate "no access"
 * and a new page must not widen it. Behind a marker row for the same
 * reason as the split above: an administrator who later removes
 * Documents from a role must not find it back after a restart.
 */
const DOCUMENTS_MARK = "roles_grant_documents";
const BACKFILL_DOCUMENTS = `
UPDATE dm_roles
   SET pages = pages || '["documents"]'::jsonb
 WHERE jsonb_array_length(pages) > 0 AND NOT (pages ? 'documents');
`;

/**
 * The two that must always exist.
 *
 * Inserted with ON CONFLICT DO NOTHING, so an administrator who narrows
 * the admin role's pages keeps that change across restarts — only the
 * row's existence is guaranteed here, not its contents.
 */
const SEED = `
INSERT INTO dm_roles (key, name, pages, administers, approves, builtin, created_by)
     VALUES ('${ADMIN_ROLE}', 'Administrator', $1::jsonb, true, false, true, 'system'),
            ('${CSC_ROLE}', 'CSC', $1::jsonb, false, true, true, 'system'),
            ('${DEFAULT_ROLE}', 'General user', '[]'::jsonb, false, false, true, 'system')
ON CONFLICT (key) DO NOTHING;
`;

/*
 * Approving belongs to CSC and to nothing else.
 *
 * Asserted on every boot rather than only at seeding, so a row edited
 * by hand cannot quietly hand the permission to another role. Its own
 * statement because a parameterised query may carry only one.
 */
const ONLY_CSC_APPROVES = `
UPDATE dm_roles SET approves = (key = '${CSC_ROLE}') WHERE approves <> (key = '${CSC_ROLE}');
`;

/*
 * The administrator role is "every page" by definition, so a page
 * added later has to reach it. Only that one: a general user's pages
 * are somebody's deliberate choice and are never widened from here.
 */
const WIDEN_ADMIN = `
UPDATE dm_roles SET pages = $1::jsonb WHERE key = '${ADMIN_ROLE}' AND administers;
`;

let ready: Promise<void> | null = null;
const ensure = (): Promise<void> =>
  (ready ??= ensureSchema().then(async () => {
    await db().query(SCHEMA);
    await db().query(SEED, [JSON.stringify(DM_PAGE_KEYS)]);
    await db().query(ONLY_CSC_APPROVES);
    await db().query(WIDEN_ADMIN, [JSON.stringify(DM_PAGE_KEYS)]);
    const done = await db().query(
      "SELECT 1 FROM dm_settings WHERE key = $1", [SPLIT_MARK]).catch(() => null);
    if (done && done.rowCount === 0) {
      await db().query(BACKFILL_ADD);
      await db().query(
        // No conflict target on purpose. The settings table's key
        // widened to (account_id, key) when partner accounts arrived,
        // and naming either one breaks on a boot where the other
        // module's schema has not been applied yet.
        `INSERT INTO dm_settings (key, value, updated_by) VALUES ($1, 'true', 'system')
         ON CONFLICT DO NOTHING`, [SPLIT_MARK]);
    }
    const docsDone = await db().query(
      "SELECT 1 FROM dm_settings WHERE key = $1", [DOCUMENTS_MARK]).catch(() => null);
    if (docsDone && docsDone.rowCount === 0) {
      await db().query(BACKFILL_DOCUMENTS);
      await db().query(
        `INSERT INTO dm_settings (key, value, updated_by) VALUES ($1, 'true', 'system')
         ON CONFLICT DO NOTHING`, [DOCUMENTS_MARK]);
    }
  }));

type Db = {
  key: string; name: string; pages: unknown; administers: boolean;
  approves: boolean; builtin: boolean; created_at: Date; created_by: string;
  deletes_signups: boolean; deletes_rfid: boolean; rfid_read_only: boolean;
  approves_vendors: boolean;
  account_id: string;
  holders?: string;
};

const shape = (r: Db): DmRoleDef => ({
  key: r.key,
  name: r.name,
  accountId: r.account_id ?? "",
  pages: Array.isArray(r.pages) ? (r.pages as unknown[]).filter(isDmPage) : [],
  administers: r.administers,
  approves: r.approves,
  // An account administrator holds both regardless; these are the roles
  // that have been handed one.
  deletesSignups: r.deletes_signups,
  deletesRfid: r.deletes_rfid,
  rfidReadOnly: r.rfid_read_only,
  approvesVendors: r.approves_vendors,
  builtin: r.builtin,
  holders: r.holders === undefined ? undefined : Number(r.holders),
  createdAt: r.created_at.toISOString(),
  createdBy: r.created_by,
});

/**
 * The roles in play.
 *
 * With an account: the shared template's roles plus that account's
 * own. Without one: every role there is, which is what the platform's
 * own Roles page shows.
 *
 * Never one account's roles inside another — that is the whole point
 * of the column, and filtering it here is what keeps a role picker
 * from offering somebody else's job titles.
 */
export async function listRoles(accountId?: string): Promise<DmRoleDef[]> {
  await ensure();
  const where = accountId === undefined
    ? ""
    : "WHERE r.account_id = '' OR r.account_id = $1";
  const { rows } = await db().query<Db>(
    `SELECT r.key, r.name, r.pages, r.administers, r.approves, r.builtin,
            r.deletes_signups, r.deletes_rfid, r.rfid_read_only, r.approves_vendors,
            r.account_id, r.created_at, r.created_by,
            (SELECT count(*) FROM dm_users u WHERE u.role_key = r.key) AS holders
       FROM dm_roles r
      ${where}
      ORDER BY r.account_id, r.administers DESC, r.builtin DESC, lower(r.name)`,
    accountId === undefined ? [] : [accountId]);
  return rows.map(shape);
}

export async function getRole(key: string): Promise<DmRoleDef | null> {
  await ensure();
  const { rows } = await db().query<Db>(
    `SELECT key, name, pages, administers, approves, builtin,
            deletes_signups, deletes_rfid, rfid_read_only, approves_vendors,
            account_id, created_at, created_by
       FROM dm_roles WHERE key = $1`, [key.trim().toLowerCase()]);
  return rows[0] ? shape(rows[0]) : null;
}

/** `Service Writer` → `service-writer`. Stable, so renaming keeps the holders. */
export function slug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export type RoleScope =
  /** A platform account administrator. May write anything. */
  | { kind: "platform" }
  /**
   * An administrator of ONE account, writing that account's own roles.
   *
   * Pages and the read-only modifier, and nothing that widens reach.
   * Administering, approving, deleting and signing vendors off all
   * stay with the platform — the rule this codebase has had since
   * roles existed is that somebody who can hand out a grant can hand
   * it to themselves, and an account's own administrator minting an
   * administrator is that rule with a partner's name on it.
   */
  | { kind: "account"; accountId: string };

export async function saveRole(opts: {
  /** Omitted creates one; given edits that role in place, holders intact. */
  key?: string;
  name: string;
  pages: DmPageKey[];
  administers: boolean;
  /** Who is writing it, which decides what they may write. */
  scope?: RoleScope;
  /** Grantable, and off unless ticked. Both are soft deletes. */
  deletesSignups?: boolean;
  deletesRfid?: boolean;
  /** Can open RFID Inventory without changing anything on it. */
  rfidReadOnly?: boolean;
  /** May approve a vendor, or send one back. */
  approvesVendors?: boolean;
  by: string;
}): Promise<DmRoleDef> {
  await ensure();
  const name = opts.name.trim();
  if (name === "") throw new Error("A role needs a name.");
  if (name.length > 60) throw new Error("That name is too long.");

  const pages = [...new Set(opts.pages.filter(isDmPage))];
  const existing = opts.key ? await getRole(opts.key) : null;
  const scope: RoleScope = opts.scope ?? { kind: "platform" };
  const owner = scope.kind === "account" ? scope.accountId : (existing?.accountId ?? "");

  if (scope.kind === "account") {
    // Their own account's roles, and only those. A shared role is the
    // template's and reaches every partner.
    if (existing && existing.accountId !== scope.accountId) {
      throw new Error(
        existing.accountId === ""
          ? "That is a shared template role. Only an account administrator can change it."
          : "That role belongs to another partner account.");
    }
    if (opts.administers) {
      throw new Error(
        "An account's own role cannot administer. Ask an account administrator — "
        + "somebody who can hand out administering can hand it to themselves.");
    }
    if (opts.deletesSignups === true || opts.deletesRfid === true
        || opts.approvesVendors === true) {
      throw new Error(
        "Deleting records and approving vendors are granted by an account "
        + "administrator, not from inside an account.");
    }
  }

  if (opts.key && !existing) throw new Error("No such role.");
  if (existing?.builtin) {
    // Its pages are the point of being able to edit it at all; its name
    // and its administering are what other things are written against.
    if (name !== existing.name) throw new Error("A built-in role cannot be renamed.");
    if (opts.administers !== existing.administers) {
      throw new Error("A built-in role's administrator rights cannot be changed.");
    }
  }

  /*
   * An account's role keys are prefixed with the account.
   *
   * Keys are global — `dm_users.role_key` points straight at one — so
   * two partners both calling a role "Service Writer" would otherwise
   * collide, and the second would silently edit the first's. The
   * prefix is invisible in the interface and makes that impossible.
   */
  const base = slug(name);
  if (base === "") throw new Error("That name has no letters or numbers in it.");
  const key = existing?.key ?? (owner === "" ? base : `${owner}__${base}`);
  if (!existing) {
    const clash = await getRole(key);
    if (clash) throw new Error(`There is already a role called ${clash.name}.`);
  }

  // `approves` is deliberately absent: it belongs to the built-in CSC
  // role and is not something a role editor can hand out.
  await db().query(
    `INSERT INTO dm_roles (key, name, pages, administers, builtin, created_by,
                           deletes_signups, deletes_rfid, rfid_read_only,
                           approves_vendors, account_id)
          VALUES ($1, $2, $3::jsonb, $4, false, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (key) DO UPDATE
        SET name = EXCLUDED.name, pages = EXCLUDED.pages,
            deletes_signups = EXCLUDED.deletes_signups,
            deletes_rfid = EXCLUDED.deletes_rfid,
            rfid_read_only = EXCLUDED.rfid_read_only,
            approves_vendors = EXCLUDED.approves_vendors,
            administers = CASE WHEN dm_roles.builtin THEN dm_roles.administers
                               ELSE EXCLUDED.administers END`,
    [key, name, JSON.stringify(pages), opts.administers, opts.by,
      opts.deletesSignups === true, opts.deletesRfid === true,
      opts.rfidReadOnly === true, opts.approvesVendors === true, owner]);
  return (await getRole(key))!;
}

/**
 * Delete a role.
 *
 * Refused while anybody holds it. Moving them somewhere automatically
 * would be a silent change to what several people can see, decided by
 * whoever happened to press delete.
 */
export async function removeRole(
  key: string, scope: RoleScope = { kind: "platform" },
): Promise<{ ok: boolean; reason?: string }> {
  await ensure();
  const role = await getRole(key);
  if (!role) return { ok: true };
  if (role.builtin) return { ok: false, reason: "A built-in role cannot be removed." };
  if (scope.kind === "account" && role.accountId !== scope.accountId) {
    return {
      ok: false,
      reason: role.accountId === ""
        ? "That is a shared template role, used by every partner."
        : "That role belongs to another partner account.",
    };
  }
  const { rows } = await db().query<{ n: string }>(
    "SELECT count(*) AS n FROM dm_users WHERE role_key = $1", [role.key]);
  const held = Number(rows[0]?.n ?? 0);
  if (held > 0) {
    return {
      ok: false,
      reason: `${held} ${held === 1 ? "person holds" : "people hold"} this role. `
        + "Move them to another one first.",
    };
  }
  await db().query("DELETE FROM dm_roles WHERE key = $1", [role.key]);
  return { ok: true };
}

export { DM_PAGES, DM_PAGE_KEYS, isDmPage, type DmPageKey };

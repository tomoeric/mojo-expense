/**
 * Entity groups: one partner, several legal entities, each its own portal.
 *
 *   pnpm exec tsx scripts/test-entity-groups.ts
 *
 * The failures here are quiet ones. Nothing crashes; somebody simply sees
 * an entity they were not given, or an entity ignores a setting its group
 * changed, or a fourth entity is silently missing from somebody who was
 * meant to cover the group.
 */
import {
  DUTCH_MILLER, accountsFor, assignedAccounts, childrenOf, createAccount,
  forgetAccountAccess, getAccount, setAccountParent, setAssignedAccounts,
  aliasTarget, changeAccountSlug, getAccountBySlug, setAccountStatus,
} from "../server/dutch-miller/accounts.js";
import {
  getAccountState, getPlacement, resetAccountState, resetPlacement,
  setAccountState, setPlacement,
} from "../server/dutch-miller/settings.js";
import { db } from "../server/db.js";

let failures = 0;
const check = (label: string, ok: boolean, detail = ""): void => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failures += 1;
};
const refused = async (fn: () => Promise<unknown>): Promise<string> => {
  try { await fn(); return ""; } catch (e) { return (e as Error).message; }
};

const BY = "eric.s@mojocarwash.com";
const ONE = "one-entity@dutchmiller.example";
const TWO = "two-entities@dutchmiller.example";
const GROUPWIDE = "whole-group@dutchmiller.example";
const MIXED = "mixed@dutchmiller.example";
const ids: string[] = [];
const people = [ONE, TWO, GROUPWIDE, MIXED];
const names = (list: { id: string }[]) => list.map((a) => a.id);
type Saved = { key: string; value: unknown; updated_by: string };
let savedDm: Saved[] = [];
const find = (opts: { email: string }) =>
  accountsFor({ ...opts, isAccountAdmin: false, allAccounts: false });

try {
  /*
   * This test writes Dutch Miller's two group-level settings, so it
   * keeps what was there and puts it back. Deleting them would be
   * harmless on a scratch database and destructive on a real one.
   */
  savedDm = (await db().query<Saved>(
    `SELECT key, value, updated_by FROM dm_settings
      WHERE account_id = $1 AND key IN ('sticker_placement','dealer_account_active')`,
    [DUTCH_MILLER]).catch(() => ({ rows: [] as Saved[] }))).rows;
  console.log("1. Entities belong to a group, one level deep");
  const a = await createAccount({ name: "Group Test Alpha", parentId: DUTCH_MILLER }, BY);
  const b = await createAccount({ name: "Group Test Beta", parentId: DUTCH_MILLER }, BY);
  const c = await createAccount({ name: "Group Test Gamma", parentId: DUTCH_MILLER }, BY);
  if (!a.ok || !b.ok || !c.ok) throw new Error("could not create entities");
  ids.push(a.account.id, b.account.id, c.account.id);
  check("an entity records its group", a.account.parentId === DUTCH_MILLER);
  check("Dutch Miller itself is top level", (await getAccount(DUTCH_MILLER))?.parentId === null);
  const kids = names(await childrenOf(DUTCH_MILLER));
  check("the group lists its entities",
    [a, b, c].every((x) => x.ok && kids.includes(x.account.id)));
  const deep = await createAccount({ name: "Too Deep", parentId: a.account.id }, BY);
  check("an entity cannot have entities of its own", !deep.ok);
  const orphan = await createAccount({ name: "Orphan", parentId: "acct_nope" }, BY);
  check("a group that does not exist is refused", !orphan.ok);

  console.log("\n2. Assigning one entity gives that entity and nothing beside it");
  await setAssignedAccounts(ONE, [a.account.id], BY);
  const mine = names(await find({ email: ONE }));
  check("they hold the entity", mine.includes(a.account.id));
  check("…not its sibling", !mine.includes(b.account.id) && !mine.includes(c.account.id));
  check("…and not the group", !mine.includes(DUTCH_MILLER));

  console.log("\n3. A chosen set holds exactly those");
  await setAssignedAccounts(TWO, [a.account.id, b.account.id], BY);
  const two = names(await find({ email: TWO }));
  check("both are held", two.includes(a.account.id) && two.includes(b.account.id));
  check("the third is not", !two.includes(c.account.id));

  console.log("\n4. Assigning the group covers every entity, including later ones");
  await setAssignedAccounts(GROUPWIDE, [DUTCH_MILLER], BY);
  const before = names(await find({ email: GROUPWIDE }));
  check("all three entities are held",
    [a, b, c].every((x) => x.ok && before.includes(x.account.id)));
  check("…and the group", before.includes(DUTCH_MILLER));
  const d = await createAccount({ name: "Group Test Delta", parentId: DUTCH_MILLER }, BY);
  if (!d.ok) throw new Error(d.problem);
  ids.push(d.account.id);
  check("an entity added afterwards is covered with no change",
    names(await find({ email: GROUPWIDE })).includes(d.account.id));
  check("…but not for somebody given a chosen set",
    !names(await find({ email: TWO })).includes(d.account.id));
  check("…nor for somebody given one entity",
    !names(await find({ email: ONE })).includes(d.account.id));

  console.log("\n5. Entities from two different groups cannot be mixed");
  const other = await createAccount({ name: "Other Group Test" }, BY);
  if (!other.ok) throw new Error(other.problem);
  ids.push(other.account.id);
  const rival = await createAccount({ name: "Other Entity", parentId: other.account.id }, BY);
  if (!rival.ok) throw new Error(rival.problem);
  ids.push(rival.account.id);
  const msg = await refused(() =>
    setAssignedAccounts(MIXED, [a.account.id, rival.account.id], BY));
  check("refused with a sentence", /one group/i.test(msg), msg);
  check("…and nothing was written", (await assignedAccounts(MIXED)).length === 0);

  console.log("\n6. Settings: the entity's own, then the group's, then the default");
  check("with nothing set, the default and says so",
    (await getPlacement(a.account.id)).source === "default"
    && (await getPlacement(a.account.id)).placement === "inside");
  await setPlacement("outside", BY, DUTCH_MILLER);
  const inherited = await getPlacement(a.account.id);
  check("an entity follows the group's value",
    inherited.placement === "outside" && inherited.source === "group", JSON.stringify(inherited));
  await setPlacement("inside", BY, a.account.id);
  const own = await getPlacement(a.account.id);
  check("its own value wins and says so",
    own.placement === "inside" && own.source === "entity");
  check("a sibling still follows the group",
    (await getPlacement(b.account.id)).placement === "outside");
  await setPlacement("inside", BY, DUTCH_MILLER);
  check("changing the group reaches an entity that never overrode",
    (await getPlacement(b.account.id)).placement === "inside");
  await setPlacement("outside", BY, DUTCH_MILLER);
  const reset = await resetPlacement(a.account.id);
  check("reset returns to following the group",
    reset.source === "group" && reset.placement === "outside");

  console.log("\n7. The partner-access switch inherits the same way, safely");
  check("open by default", (await getAccountState(a.account.id)).active === true);
  await setAccountState(false, "Group agreement under review", BY, DUTCH_MILLER);
  const shut = await getAccountState(a.account.id);
  check("an entity follows the group being shut",
    shut.active === false && shut.source === "group");
  await setAccountState(true, "", BY, a.account.id);
  check("an entity can override and stay open",
    (await getAccountState(a.account.id)).active === true);
  check("a sibling without an override stays shut",
    (await getAccountState(b.account.id)).active === false);
  await resetAccountState(a.account.id);
  await setAccountState(true, "", BY, DUTCH_MILLER);
  check("opening the group opens followers again",
    (await getAccountState(b.account.id)).active === true);

  console.log("\n8. A top-level partner with no group behaves exactly as before");
  check("Dutch Miller's own placement reads its own row",
    ["entity", "default"].includes((await getPlacement(DUTCH_MILLER)).source));
  check("another top-level partner is unaffected by Dutch Miller's value",
    (await getPlacement(other.account.id)).source === "default");

  console.log("\n9. An existing partner can be moved into a group, and out again");
  const grp = await createAccount({ name: "Group Test Parent" }, BY);
  const solo = await createAccount({ name: "Group Test Solo" }, BY);
  if (!grp.ok || !solo.ok) throw new Error("could not create the move fixtures");
  ids.push(grp.account.id, solo.account.id);
  const MOVER = "moves-in@dutchmiller.example";
  people.push(MOVER);
  await setAssignedAccounts(MOVER, [solo.account.id], BY);
  const GRPWIDE = "group-wide-2@dutchmiller.example";
  people.push(GRPWIDE);
  await setAssignedAccounts(GRPWIDE, [grp.account.id], BY);
  check("a group-wide person cannot see the standalone partner yet",
    !names(await find({ email: GRPWIDE })).includes(solo.account.id));
  const moved = await setAccountParent(solo.account.id, grp.account.id, BY);
  check("the move is accepted", !("problem" in moved) && moved.parentId === grp.account.id);
  check("its id and path did not change",
    !("problem" in moved) && moved.id === solo.account.id && moved.slug === solo.account.slug);
  check("the person assigned to it still holds it",
    names(await find({ email: MOVER })).includes(solo.account.id));
  check("the group-wide person now covers it",
    names(await find({ email: GRPWIDE })).includes(solo.account.id));
  check("the group lists it", names(await childrenOf(grp.account.id)).includes(solo.account.id));
  check("a group cannot become an entity while it has entities",
    "problem" in (await setAccountParent(grp.account.id, DUTCH_MILLER, BY)));
  check("an entity cannot be chosen as a group",
    "problem" in (await setAccountParent(grp.account.id, solo.account.id, BY)));
  check("a partner cannot be its own group",
    "problem" in (await setAccountParent(grp.account.id, grp.account.id, BY)));
  check("a group that does not exist is refused",
    "problem" in (await setAccountParent(solo.account.id, "acct_nope", BY)));
  const out = await setAccountParent(solo.account.id, null, BY);
  check("moving it out returns it to top level", !("problem" in out) && out.parentId === null);
  check("the group-wide person stops covering it",
    !names(await find({ email: GRPWIDE })).includes(solo.account.id));

  console.log("10. A group cannot be switched off while an entity works");
  const g2 = await createAccount({ name: "Group Test Parent", slug: "group-test-parent" }, BY);
  if (!g2.ok) throw new Error("no group");
  const e1 = await createAccount({ name: "Group Test E1", parentId: g2.account.id }, BY);
  const e2 = await createAccount({ name: "Group Test E2", parentId: g2.account.id }, BY);
  if (!e1.ok || !e2.ok) throw new Error("no entities");
  ids.push(g2.account.id, e1.account.id, e2.account.id);
  const stop1 = await setAccountStatus(g2.account.id, "inactive", BY, "testing the block");
  check("refused while entities are active", "problem" in stop1 && /entities first/i.test(stop1.problem));
  check("…and it names them", "problem" in stop1 && /E1/.test(stop1.problem) && /E2/.test(stop1.problem));
  check("…and the group is still active", (await getAccount(g2.account.id))?.status === "active");
  await setAccountStatus(e1.account.id, "inactive", BY, "closing E1 first");
  const stop2 = await setAccountStatus(g2.account.id, "inactive", BY, "testing the block");
  check("still refused while one is active", "problem" in stop2 && /E2/.test(stop2.problem) && !/E1/.test(stop2.problem));
  await setAccountStatus(e2.account.id, "inactive", BY, "closing E2 as well");
  const stop3 = await setAccountStatus(g2.account.id, "inactive", BY, "all entities are off");
  check("allowed once every entity is off", !("problem" in stop3) && stop3.status === "inactive");
  check("an entity can still be reactivated afterwards",
    !("problem" in await setAccountStatus(e1.account.id, "active", BY, "")));

  console.log("11. Changing a path keeps the old one working");
  const old = e2.account.slug;
  const moved2 = await changeAccountSlug(e2.account.id, "group-test-e2-new", BY);
  check("the path changes", !("problem" in moved2) && moved2.slug === "group-test-e2-new");
  check("its id is unchanged", !("problem" in moved2) && moved2.id === e2.account.id);
  check("the new path finds it", (await getAccountBySlug("group-test-e2-new"))?.id === e2.account.id);
  check("the old path still finds it", (await getAccountBySlug(old))?.id === e2.account.id);
  check("the old path is held as an alias, not a current path",
    (await aliasTarget(old))?.id === e2.account.id && (await aliasTarget("group-test-e2-new")) === null);
  const grab = await createAccount({ name: "Grabber", slug: old }, BY);
  check("nobody can create an account on a retired path", !grab.ok && /kept for its old links/.test(grab.problem));
  const steal = await changeAccountSlug(e1.account.id, old, BY);
  check("nor move another account onto it", "problem" in steal && /another partner/.test(steal.problem));
  check("a reserved path is refused", "problem" in await changeAccountSlug(e2.account.id, "admin", BY));
  check("a path held by another current account is refused",
    "problem" in await changeAccountSlug(e2.account.id, e1.account.slug, BY));
  check("the same path is refused", "problem" in await changeAccountSlug(e2.account.id, "group-test-e2-new", BY));
  const back = await changeAccountSlug(e2.account.id, old, BY);
  check("it can return to its own retired path", !("problem" in back) && back.slug === old);
  check("…which releases that alias and holds the other",
    (await aliasTarget(old)) === null && (await aliasTarget("group-test-e2-new"))?.id === e2.account.id);
} finally {
  await db().query("DELETE FROM dm_account_aliases WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  for (const p of people) {
    await forgetAccountAccess(p).catch(() => undefined);
  }
  await db().query(
    `DELETE FROM dm_settings WHERE account_id = $1
        AND key IN ('sticker_placement','dealer_account_active')`,
    [DUTCH_MILLER]).catch(() => undefined);
  for (const r of savedDm) {
    await db().query(
      `INSERT INTO dm_settings (key, value, updated_by, account_id) VALUES ($1, $2::jsonb, $3, $4)
       ON CONFLICT (account_id, key) DO NOTHING`,
      [r.key, JSON.stringify(r.value), r.updated_by, DUTCH_MILLER]).catch(() => undefined);
  }
  await db().query("DELETE FROM dm_settings WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_accounts WHERE id = ANY($1)", [ids]).catch(() => undefined);
  console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

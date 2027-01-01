# mojo-expense — working notes for Claude

## Always end with the deploy commands — BOTH blocks, every time

Every time work is finished and pushed, end the reply with **two** copy-paste
blocks. Not inline prose, not a description of what to run, and not one block
with the other described in words.

First, the normal deploy:

```bash
git pull origin main
pnpm install
pnpm run build
```

Then "restart".

Second, **always**, without waiting to be asked and without waiting for a pull
to fail — the divergent-branch recovery:

```bash
git fetch origin main
git branch backup-local-$(date +%s)
git reset --hard origin/main
pnpm install
pnpm run build
```

The Replit workspace picks up local commits on its own (an edit in the Replit
editor, an agent run), so `git pull` fails with `divergent branches` often
enough that making it a troubleshooting step means it is missing exactly when
it is needed.

WHAT CREATES THEM, since "Replit commits on its own" sounds like hand-waving
until you know which files: **`.replit` and `pnpm-lock.yaml` are both tracked.**
Replit rewrites `.replit` itself whenever the run config, ports or deployment
settings change, and `pnpm install` there can rewrite the lockfile when its
pnpm differs from the one that produced it. Either leaves a diff the
workspace's Git pane commits. Neither can simply be untracked: `.replit`
carries load-bearing config (VM deployment target, the host-chromium package,
port 5000) that a fresh clone would lose, and a lockfile belongs in the repo.
There is no CI and nothing else pushes, so a commit on `origin/main` that
nobody here wrote does not happen — a divergence is always the workspace. The `git branch backup-local-…` line runs first on purpose: it
parks whatever the workspace had on a dated branch, so the `reset --hard` never
destroys anything — which is what makes it safe to hand over unconditionally.

Neither block is optional; a reply that ends without both is incomplete. If a
step beyond restart is needed (re-run the import, change a secret), say so after
the blocks.

## Deploy fetch over a read-only SSH deploy key (no GitHub credential prompt)

- **`scripts/deploy-fetch.sh` is the normal first line of the deploy block.** It
  fetches `origin/main` over SSH with a GitHub deploy key (this one was given write access by the owner; the script only fetches) held in the
  Replit secret `DEPLOY_SSH_PRIVATE_KEY` (name only; never print, store or paste
  the value), so the Replit Shell does not stop on "Pass GitHub Credentials".
  Claude cannot click that prompt for the person, and the plain HTTPS fetch fails
  without it.
- **It also does the divergent-branch recovery.** It parks workspace commits on a
  `backup-local-<ts>` branch and uncommitted edits in `git stash`, then
  `reset --hard origin/main` and prints the short sha. Fetches `main` only.
- **It fails at once with `DEPLOY FETCH FAILED`** when the secret is missing,
  empty or rejected, so nothing builds from a stale checkout. Until the key is
  added to the repo (Settings, Deploy keys, read-only) and the secret is set,
  use the two blocks at the top of this file unchanged.
- Deploy block once the secret is set: `bash scripts/deploy-fetch.sh && pnpm
  install && pnpm run build`, then restart. The key pair is made by the person
  in the Replit Shell so the private key never passes through Claude.

## Before any change is called done

Seven steps. Not a style guide — every one of them is here because
skipping it shipped something broken, and the note under each says which.

**1. `pnpm run typecheck` and `pnpm run build`, both clean — AND RUN AFTER
THE LAST FILE IS WRITTEN, TEST SCRIPTS INCLUDED.**
Typecheck runs `scripts/check-sql-templates.mjs` first, which refuses a
backtick inside a SQL template literal — that has broken the build three
times and the error always lands dozens of lines from the cause.
`tsc` covers `scripts/` too, and a test script is written LAST, after the
typecheck that was run on the source. That shipped a build-breaking
`TS2353` to the deployment with "typecheck and build clean" in the commit
message: the typecheck was clean, and it was run before the file that
broke it existed. Running the suite is not a substitute — `tsx` executes
without typechecking, so a test can pass and still fail the build.
**The last command before committing is the typecheck, every time.**

**2. Run every affected suite against a real database, and say which in the
reply, with the count.** Not "tests pass": `25 suites pass` and the names of
the new ones. The suites need Postgres:

```bash
su postgres -s /bin/bash -c "/usr/lib/postgresql/16/bin/pg_ctl \
  -D /var/lib/postgresql/mojotest \
  -o '-p 5599 -k /tmp -c listen_addresses=127.0.0.1' -l /tmp/pg.log start"

export DATABASE_URL="postgres://postgres@127.0.0.1:5599/mojo"
export SESSION_SECRET="test-secret-at-least-32-characters-long"
pnpm exec tsx scripts/test-<name>.ts
```

A change to the Dutch Miller side means at least: `accounts`, `blocks`, `nav`,
`registration`, `isolation`, `signups`, `rfid`, `vendors`, `bulk`, `grants`,
`placement`, `sticker`, `dm-users`, `roles`, `notify`, `delivery`, `reminders`,
`vehicles`, `dealer-auth`, `view-scope`, `viewas-log`, `permissions`,
`app-access`, `events`, `propagation`, `custom-fields`.

Anything touching the arranging canvas or the Shared Template page also means
the two browser passes: `pnpm run build` first, then
`scripts/test-arrange-ui.ts` and `scripts/test-template-ui.ts`. They boot
`dist/server.js` on a spare port with a forged session cookie **and a
`mojo_app=dutch-miller` cookie** — the real switch endpoint sets that one
`secure: true`, so it never sticks over http.

**3. A new suite for any rule that could fail QUIETLY.** The test to write is
not the happy path — it is the one where the application keeps working and the
data is wrong: one partner reading another's records, a tag issued twice, a
hidden field skipping a validation, a template that is secretly a snapshot.
If the failure would show as a red screen, a test adds little; if it would
show as a plausible-looking page, it is the whole job.

**4. Boot the server and exercise the routes.** A typecheck cannot see a route
collision — `GET /events` was silently shadowed by a second route at the same
path, and only a real request found it. Anything touching routes, middleware
or permissions gets an HTTP pass; `scripts/test-isolation.ts` is the pattern,
assembling the same middleware stack as `index.ts` and speaking to it over a
socket with a real signed session cookie.

**5. A browser pass over every changed page.** Playwright is installed and
needs no options. Load the page with a forged session cookie, assert it
renders what it should, and assert **zero console errors** — a React crash
below the fold is invisible to every other check here. Click the controls that
were added; "it compiles" is not "the button works".

**6. Two things that only an EMPTY database shows.** Run the suites once
against a fresh database, because the live one has every table already and
hides both: a column or index that was never written (the signup soft-delete
shipped with the TypeScript referencing `deleted_at` and no `ALTER` for it),
and a module whose schema needs another module's table first (`signups` needs
`dm_rfid` and `dm_audit`; `accounts` needs `dm_users`). Harmless on this
deployment, fatal on the first boot of a new one.

```bash
psql -h /tmp -p 5599 -U postgres -d postgres -c "CREATE DATABASE mojofresh"
DATABASE_URL="postgres://postgres@127.0.0.1:5599/mojofresh" pnpm exec tsx scripts/test-accounts.ts
```

**7. Update `CLAUDE.md` in the SAME commit, and say in the reply what was NOT
done.** Both halves matter. A rule that lives only in a commit message is a
rule the next change breaks. And a summary that lists what works and stays
quiet about what does not is how three reviews in a row had to come back and
find the same gap — name the thing that is not built, the check that could not
be run here, and the verification that is still the user's to do on the
deployment.

### What counts as evidence

- **"It compiles" is not evidence.** Neither is "the page renders" for
  anything with a rule behind it.
- **Report the actual output.** If a suite fails, say so with what it said.
  If a step was skipped, say which and why.
- **Never claim a check that was not run.** vPIC is blocked by this
  container's proxy, so the vehicle lookups are only ever exercised on their
  offline paths here — that gets said every time rather than rounded up to
  "vehicles pass".
- **Clean up after a test.** A suite that leaves rows behind makes the next
  run lie. Every one here has a `finally` that removes what it made and
  nothing it did not.

### Two standing rules that are not negotiable

- **Isolation is re-checked whenever data or routes change.** One partner must
  never read another's members, tags, vendors, documents, layout or
  navigation, and an id from the wrong account must answer exactly as an id
  that never existed.
- **Hiding is never a control.** Removing a button, a field or a page from the
  interface changes presentation only. Whatever it protected is enforced on
  the server, or it is not enforced.

## Documents: each site's own files (owner, 2027-01-01)

`server/dutch-miller/documents.ts`, page `src/pages/dm-documents.tsx`, grant `documents`.

- **One page in the shared base rail** (`BASE` row `documents`, position 25), so every
  site has it, including every one created later, with no per-account copy. The
  insert runs on every boot, so existing sites got it on deploy.
- **The bytes are in Postgres** (`dm_documents.bytes`), not on a disk the deployment rebuilds.
- **The account is part of every lookup.** Another site's id answers 404, exactly as an id
  that never existed. Tested over HTTP in `test-documents.ts`.
- **Nothing is ever deleted.** "Delete" is an archive: `archived_at/by/note`, a reason of at
  least 5 characters enforced in the model. `documents.ts` issues no `DELETE` (a test greps for it).
  An archived file is visible and downloadable to an administrator only, and restorable.
- **Who may do what**: anybody holding the `documents` grant on that site uploads and downloads;
  archive and restore are `requireDmAdmin` on the server. Hiding the buttons is not the control.
- **The name in the system** (`x-title`) is what the list shows; blank takes the filename without
  its extension. The original filename is kept and is what a download is called.
- **Types are judged on the extension against a list** (`ALLOWED_TYPES`); html, svg, scripts and
  executables are not on it. Downloads are ALWAYS `attachment` with `nosniff` and the content type
  WE chose, never the sender's, so a stored file cannot run as a page on this origin. Limit 20 MB.
- **The raw upload skips the JSON parser** in `server/index.ts` (POST to exactly
  `/api/dutch-miller/documents`); the archive and restore calls under it stay JSON.
- **Existing roles**: a one-time backfill (marker `roles_grant_documents`) adds `documents` to every
  role that already opens at least one page. A role with no pages stays empty.
- `/.well-known/security.txt` is an explicit route in `server/index.ts` (static ignores dot
  directories); contact from `SECURITY_CONTACT`, expiry is computed.
- Tests: `scripts/test-documents.ts` (HTTP) and `scripts/test-documents-ui.ts` (browser, needs a
  build and `STAFF_DOMAINS=example.test`).
- **NOT done**: no malware scanning (an infected Word file would be stored and handed out as
  uploaded); download only, no in-page preview; no per-site storage quota; no rename of a file's
  name after upload.

## The sign-in page matches MOJO Mission Control

- **`src/components/sign-in.tsx` is a copy of mojomissioncontrol.com's login
  look**: night-blue field, the site-dot map (`sign-in-sites.ts`, copied from
  Mission Control's bundle), floating droplets, MOJO FAMILY OF BRANDS, white
  card. The assets are in `public/logos/` as webp, resized from Mission
  Control's PNGs; served before any auth guard by `express.static`. Inter and
  Outfit come from Google Fonts in `index.html`, and only this page names them.
- **What differs from Mission Control is deliberate**: the pill and the
  top-right say MOJO Car Wash Partners, the tagline and the "18 brands · 155
  sites" caption are gone (owner's call), and **the dealer door is an email and
  PASSWORD on the same card under the Microsoft button** (like Mission
  Control's), **folded away behind a "Sign in with email" link** until clicked
  (`EmailDoor` in `sign-in.tsx`; it opens by itself when the hash carries
  `?reset` or `?link`, so a notice is never hidden), with "Forgot password?"
  beside the label; a right password
  then asks for an emailed code on `#/verify`. `#/signin` still works and just
  shows this same page.
- **One look for every signed-out screen**: `SignInBackdrop`, `SignInCard` and
  `SignInCardHeading` in `sign-in.tsx` are shared by the Microsoft page and the
  dealer's code and set-up screens (`dealer-access.tsx`), so a new signed-out
  screen is built from them, never from a bare page.
- **The shell re-renders on `hashchange`** (`App.tsx`). The signed-out doors
  are picked from the hash, and without the listener the email link changed
  the URL and left the Microsoft page on screen.
- `scripts/test-signin-ui.ts` (needs a build) checks all of the above in a
  browser at desktop and phone widths, including that the email link switches.

## The whole app wears Mission Control's palette

- **Tokens live in `src/index.css`** and are read off Mission Control's live
  stylesheet: page `#F5F7FA`, ink `#0F1729`, border `#E1E7EF`, accent green
  `#29F558`, header navy `#0A1529` to `#111D33`, Inter body, Outfit headings.
- **The header (`dutch-miller.tsx`) is the navy gradient** with the droplet and
  a green wordmark; the user avatar is green. The shell is full width, no
  `max-w` on the page wrapper. Active rail items are a green tint, not grey.
- **The primary button is green, by ONE unlayered rule**: `.bg-foreground` in
  `index.css` (33 call sites still say `bg-foreground text-background`). It is
  unlayered on purpose so it beats Tailwind's utilities; do not rewrite the
  call sites, and do not move the rule into `@layer`.
- Not changed: the 20px card radius is applied to `rounded-lg/xl border bg-card`
  only; anything else keeps its own radius.
- The RFID Instructions page shows no photo while placement is Outside, because
  only the inside photo exists (see the sticker placement section). That is the
  designed behaviour, not a regression.

## Who may use the app

Emburse was removed from this deployment (its code and its notes live on the
`archive/emburse` branch). What is left of the two-product machinery:

- **`auth/apps.ts` says who holds MOJO Partners**: `DUTCH_MILLER_ALLOWED`, opt-in
  by list, layered on the tenant-wide `AUTH_ALLOWED`. A secret REPLACES the
  built-in default rather than adding to it, because a default nobody can remove
  is a backdoor.
- **The OIDC callback admits anybody who holds the app** (`appsFor(email,
  "microsoft")`), never `AUTH_ALLOWED` alone.
- **Signing in is not the same as having a role.** Somebody newly let through
  lands on the shell with no pages until an account administrator gives them a
  role under Users & Access. That is correct, and worth saying out loud when
  adding somebody, because it looks as though the fix did not work.
- **Hiding pages is not access control.** Every route under `/api/dutch-miller`
  sits behind `requireApp()`; put new routes there.

## The two doors (READ BEFORE TOUCHING ANY PERMISSION CHECK)

- **MOJO staff sign in with Microsoft. Dealer staff are INVITED by an admin
  and sign in with a PASSWORD and a six-digit emailed CODE, every time.**
  There is no self-signup anywhere; `/api/dm-auth/login` and `/forgot` send
  nothing to an address no admin invited, and answer identically either way so
  they cannot be used to find out who has an account.
- **NEVER decide "is this one of ours" from the email address.** Once an
  admin can invite an outside address, somebody invited as
  `anything@mojocarwash.com` would inherit staff powers. The test is the
  DOOR: `session.via === "microsoft"` AND the domain is in `STAFF_DOMAINS`
  (default `mojocarwash.com`, `mammothholdings.com`). Use `isStaff(user)`
  (`dutch-miller/users.ts`) and `isAdminUser(user)` (`auth/index.ts`) —
  both take a SESSION, not a string. A bare `isAdmin(email)` in a request
  path is the bug these replaced.
- **A link session gets Dutch Miller and nothing else**, enforced in
  `appsFor(email, via)` regardless of any list.
- **Super admin is pinned by `DM_SUPER_ADMINS`** (default
  `eric.s@mojocarwash.com`), never a row. Only a account admin can make
  somebody an admin, change one, switch one off or remove one — an admin
  who could promote could promote themselves. The old "empty table makes
  everyone an admin" fallback is GONE; the pinned account admin does that job
  without leaving the door open.
- **DEALER SIGN-IN IS A PASSWORD AND AN EMAILED CODE (owner, 2026-12-19).** It
  was code-only for one day (2026-12-18) and the owner asked for two factors:
  "the best security is the password and then a login code that goes to an
  email". Do not drop either half without asking.
  - **Step one, `POST /login`**: email and password. **One failure message for
    every way it can go wrong** (wrong password, no password yet, invited,
    disabled, staff, unknown), and an address with nothing to compare against
    is checked against a throwaway hash so the TIME does not say either
    (`dummyHash`, `password.ts`). Only a right password mails a code and parks
    the sign-in in the signed `dm_pending` cookie (kind `login`), so `/verify`
    cannot be reached without it. A wrong password is a `login.rejected`
    (counts toward the lockout of 8 in 15 minutes, per address).
  - **Step two, `POST /verify`**: the 6-digit code, 15 minutes, five guesses
    (then the code is burned), uniform failure sentence (`codeMessage`).
    **No trusted-browser skip** and nothing remembers a browser. A code has a
    PURPOSE (`dm_verify_codes.purpose`, `login` or `reset`): a reset code
    cannot finish a sign-in and a sign-in code cannot reset a password.
  - **Passwords** (`password.ts`): salted scrypt, stored in
    `dm_users.password_hash` which is deliberately NOT in `COLS` or the
    `DmUser` shape, so nothing that serialises a user can carry it. 12 to 128
    characters, judged on length, not recipes; common, repeated and
    address-built ones refused. `setPassword` and `clearPassword` bump
    `session_epoch` (every old session dies); the CALLER must `forgetEpoch`.
  - **Setting one**: at invite setup (`/onboard`, password plus confirm), or
    through **Forgot password** (`/forgot` then `/reset`): an emailed reset
    code and a new password. The password is judged BEFORE the code is spent.
    A reset signs nobody in. `/forgot` also IS how an active account that
    predates passwords chooses its first one, and an invited-not-set-up
    address is sent its invite again. Every well-formed address gets the same
    answer and the same next screen.
  - **Setup signs in without a code** (the invite link proved the inbox moments
    ago); every sign-in after that takes password AND code.
  - **Admins can require a new password** (Users, Manage, "Require a new
    password", `POST /users/:email/password/clear`): clears it and signs the
    person out; they choose another via Forgot password. Link-door accounts
    only.
  - **Resend** (`/resend-code`) works only from a sign-in that already passed
    the password, with a silent 30 second cooldown.
  - **The invite LINK survives for first-time setup only** (3 days). An old
    sign-in link redirects to `#/signin?link=expired`.
  - Audit: `password.set`, `password.reset`, `password.cleared`; never a
    password, a hash or a code in `detail`.
  - Tests: `scripts/test-password-signin.ts` (HTTP, mail captured at the Graph
    boundary, 51 checks: hashing, the second factor cannot be skipped, uniform
    failures, lockout, purpose-bound codes, reset, revocation, setup, admin
    clear, trail).
- **A LINK IS NEVER SPENT BY A GET** (still true for invites). Mail providers fetch the URLs in
  incoming messages to scan them, so a redeem-on-GET burned invites on
  delivery — reported from the real world within a day of shipping.
  `GET /redeem` only PEEKS (`peekToken`), parks the token in the signed
  httpOnly pending cookie and shows a Continue button; `POST /continue`
  spends it. Never move redemption back onto a GET, and never send an
  email from one.
- **Setting up asks for NO code** (it asks for a password to choose). Opening a
  one-time link emailed to the address already proves the inbox; a code to the
  same inbox proves it twice. The invite link is therefore the only credential
  in that flow, so it lives 3 days rather than 7.
- **Nothing is stored in the clear.** `dm_login_tokens` and
  `dm_verify_codes` hold SHA-256 only. Invite links are single-use (conditional
  `UPDATE`, same trick as the RFID claim) and asking again kills the previous
  one; codes last 15 minutes and asking again replaces the previous one. An
  invite cannot be browser-bound (an admin asks, somebody else opens), which
  is why it is only good for setting an account up and is itself the proof of
  the inbox.
- **Sessions are revocable** despite being stateless cookies: each link
  session carries `dm_users.session_epoch` from when it was minted, and
  disabling or revoking raises it. Checked in `authMiddleware`, cached 10s;
  call `forgetEpoch(email)` after any change so it bites at once.
- **Lockout and audit are one table** (`dm_audit`). The lockout is DERIVED
  from the trail over a rolling window, not stored, so it cannot drift from
  it and clears itself with nothing to sweep up. Never write a token, a
  code, or anything derived from one into `detail`. There is no route that
  edits or deletes a line, deliberately.
- **Email goes out through Graph** (`server/mail.ts`), sending as `MAIL_FROM`.
  It prefers a dedicated registration (`MAIL_TENANT_ID` / `MAIL_CLIENT_ID` /
  `MAIL_CLIENT_SECRET`) and falls back to the `AZURE_*` sign-in app. Prefer
  the dedicated one: the sign-in app also holds `Sites.ReadWrite.All` and
  `Mail.Read`. Scope it with an application access policy either way —
  `Mail.Send` as an application permission can otherwise send as ANY mailbox
  in the tenant. **Users → Test email** sends to the admin asking and nobody
  else, and passes the Graph status through for setup.
- **Access comes from a named ROLE, never from the person.** `dm_roles`
  holds name + pages + `administers`; `dm_users.role_key` points at one.
  The old per-person `pages` column is legacy and is no longer read. Two
  built-ins are seeded and cannot be renamed, removed, or have their
  administering changed — the guards and the default assignment are
  written against them. Their PAGES can be edited.
  - **`administers` implies every page**, whatever is ticked. An admin who
    could open Users but not Member Signups is not what anybody means.
  - A role cannot be deleted while anybody holds it; renaming keeps the
    key, so holders survive it. Deleting out from under somebody would
    grant nothing rather than everything (`dmAccessFor` checks).
  - **Approving a membership is the CSC role and nothing else**, via an
    `approves` column that is NOT offered in the role editor — a boot
    statement re-asserts `approves = (key = 'csc')` every time, so a
    row edited by hand cannot hand it to another role. An administrator
    does NOT get it: administering is "who may use the app", which is a
    different job from "this member may wash". The account admin does,
    because locking the owner out of their own app is not a security
    model. `canApprove()` in `routes.ts` also requires `isStaff`, so a
    dealer account given the CSC role still cannot approve.
  - **Only a SUPER admin writes roles** (`requireSuper`) or hands out one
    that administers. A role is a grant, so an admin who could write one
    could write themselves a better one.
- **The account menu is no longer gated on administering.** Its list is already
  filtered to what the person holds, and Vendors is granted by role rather than
  by level — a second check in `UserMenu` hid it from exactly the people it had
  been granted to.
- **Users, Roles and Settings live under the USER ICON, never in the rail.**
  The rail is for the pages people come here to do work in; these
  administer the app, and putting them in the same column makes an
  occasional errand look like part of the job.
  - **Users is a DIALOG, not a page** (`dm-people.tsx`), opening over
    whatever is on screen — setting a role is a thirty-second errand and
    losing your place to run it is the annoying part. It is the single
    users surface, with invite, test email, audit trail, and per-row
    edit · view as · switch off · resend · remove.
  - Its list has **no directory lookup and needs no Graph permission**.
    `DUTCH_MILLER_ALLOWED` IS the list of Microsoft accounts that may use
    the app, so the three sources are the pinned account admins, that
    secret, and anybody with a `dm_users` row. Reading the tenant would
    add hundreds of people who cannot sign in. Don't reintroduce it.
  - Roles and Settings stay routes (`#/roles`, `#/settings`) so the back
    button and a pasted link behave — they are simply not in the rail.
- **View as, for a account admin.** Reuses the existing `view-as` machinery
  (`VIEW_AS_COOKIE`, `viewAsMiddleware`), so the hard part — EVERY non-GET
  is refused while viewing, by allow-list — is already true for Dutch
  Miller routes. `mayView()` admits a pinned super admin,
  **Microsoft door only**: an invited account spelled like the owner
  must never inherit it.
  - **Authority on the REAL person, the view on the VIEWED one.** `/me` and
    `requirePage` read `req.user` (already swapped), so the rail and the
    refusals are faithfully theirs — including `staff`, or the viewer would
    see their own MOJO controls inside somebody else's app. `requireDmAdmin`
    stays on the real person, same precedent as `requireAdmin`, so the way
    out never disappears.
  - Candidates come from `dm_users` only — never an arbitrary address — and
    include invited accounts, since "what do they see?" is usually asked
    about somebody just added.
- **The Security Log is only what FAILED** (`SUSPICIOUS` in `audit.ts`,
  page under the user icon). Never add a successful sign-in to it:
  four real attempts buried in nine hundred ordinary lines is how they
  get missed — that is what the audit trail is for. It groups by
  address and by origin, because one address fumbling their own
  sign-in looks nothing like one origin reaching for several, and only
  the grouping tells them apart.
- **Email Settings** holds notifications and reminders. A reminder is
  daily on any days ticked or weekly on one; the scheduler checks each
  minute and records the MINUTE SLOT it last sent, which is what stops
  a restart loop mailing the same digest repeatedly. Nothing is sent
  when nothing is outstanding. Watch 12 AM (hour 0) and 12 PM (hour 12)
  if `hour24` is ever touched.
- **Bulk member upload is ALL OR NOTHING** (`dutch-miller/bulk.ts`). One
  bad row refuses the whole file, named by row and column, and the user
  re-uploads. Never make it partial: each accepted row spends an RFID
  tag permanently, so a half-import leaves tags issued against members
  who are not there and no way to tell which half landed.
  - The file carries NO RFID column — whoever fills it in cannot know
    which tags are free. Each row takes the next one via
    `createSignup(..., { assignAnyRfid: true })`, whose claim is
    `FOR UPDATE SKIP LOCKED` so two rows arriving together take two
    different tags instead of fighting over one.
  - Checking is a separate route from committing and writes nothing.
    Committing is ONE ROW PER REQUEST, so review-each and send-all are
    the same code path, differing only in whether the page waits.
  - The send-all choice lives in component state only, so it lasts for
    that upload and no longer. A remembered "don't ask again" would
    quietly turn every later import into a straight-through one.
  - Both the upload and the finished run are written to the audit trail
    (`bulk.uploaded`, `bulk.committed`).
- **Live updates are PUSHED, not polled** (`server/events.ts` +
  `src/lib/live.ts`). The shell holds one server-sent-events connection
  and `emitChange(topic)` on every write invalidates the matching
  queries. This exists because the notification is sent AFTER the
  response, so the step recording it lands once the page has already
  fetched — without a push the page shows something that stopped being
  true. The bus is in-process: fine for one Reserved VM, swap for
  Postgres LISTEN/NOTIFY if it is ever scaled out. Keep the heartbeat;
  proxies close a silent stream. A slow poll remains as a fallback only.
- **The tracker's four steps are events, not guesses**: submitted, email
  sent (Graph accepted it), opened in MOJO, completed. The third is
  OPENING THE RECORD, never an email open — that would be a pixel, and a
  pixel reads as "never opened" behind blocked images and as "opened"
  when a scanner prefetches, which is the exact behaviour that burned an
  invite here. The badge has three states to match: Submitted → Under
  review (somebody opened it) → Completed, and the three filters must
  stay mutually exclusive or the counts stop adding up.
- **Signup notifications** (Dutch Miller → Settings, admin only). Recipients
  live in `dm_settings`, a small key-value table with a TYPED ACCESSOR per
  key (`getSignupNotify`) — never reach in with a raw string. Three
  independent gates produce an empty list: switched off, no recipients, or
  a submitter-copy with notifications off; `recipientsFor()` is the only
  place that decides.
- **Sending is FIRE-AND-FORGET, outside the submission.** By the time it
  runs the member exists and the tag is claimed, so failing the request
  would tell a dealer their signup did not work when it did — and they
  cannot retry without burning a second tag. Every outcome goes to the
  audit trail (`notify.sent` / `notify.failed`) so a notification nobody
  got is visible rather than silent. One message PER RECIPIENT: a single
  bad address in `toRecipients` can take the whole send with it.
- Date formatting in `notify.ts` uses explicit components, not
  `dateStyle`/`timeStyle` — Intl THROWS when those are combined with
  `timeZoneName`, and in there the throw is swallowed, so every
  notification would silently become a `notify.failed` line.
- Tests: `scripts/test-dealer-auth.ts` (invite links, codes, lockout),
  `scripts/test-dm-users.ts` (roles, invite states, revocation) and
  `scripts/test-view-as.ts` (who may view, and that no view can write) and
  `scripts/test-notify.ts` (recipient parsing, the three empty-list gates,
  and what the message carries) and `scripts/test-roles.ts` (built-ins,
  renaming keeps holders, a held role cannot be deleted).
- **Two factors, one weakness.** Password (known) plus emailed code
  (possession of the inbox). The inbox is also how a password is reset, so
  whoever controls a dealer's mailbox can reset their password AND read the
  code: the second factor is only as strong as that mailbox. The onboarding
  form collects a contact number so an SMS or authenticator step can be added
  later without another migration.

## Inside Dutch Miller

- **Two layers, and they answer different questions.** `auth/apps.ts` (a
  Secret) says who comes through the door; `dutch-miller/users.ts` (the
  `dm_users` table) says what they find once inside. Being listed in
  `dm_users` grants nothing on its own, and being on the Secret's list grants
  no page.
- **An EMPTY `dm_users` makes everyone an administrator**, same reasoning as
  `AUTH_ADMINS`: a permission table that starts empty would lock the first
  person out of the page that fills it in. **The first row closes it**, so it
  cannot quietly stay open — and the shell says so in a banner while it is.
  The last administrator cannot be removed, because with the table non-empty
  the fallback does not come back.
- **`DM_PAGES` in `users.ts` is the one registry of pages.** The rail, the
  Users page's tick-boxes and the `requirePage()` guards all read it, so a new
  page is one entry there plus a route in the shell. Never keep a second copy
  in the UI: a typo in it grants access to nothing while looking like access
  to something.
- **The rail is built from `GET /api/dutch-miller/me`**, so a page somebody
  cannot open is never offered — and every route under `/api/dutch-miller`
  carries `requirePage()` or `requireDmAdmin` so that is a rule, not a
  decoration. Hiding is never the control.
- **RFID numbers are physical tags**, which is where the two hard rules come
  from: one of each (`number` is the primary key, and an upload reports the
  repeats it dropped rather than silently de-duplicating), and **issued once**
  — `useRfid` claims with `WHERE status <> 'used'` so the database picks the
  winner when two requests arrive together, and a used tag can never be made
  active again. Excel dropping a leading zero turns `01234+567890` into ten
  digits; the parser refuses those and says why rather than padding a guess.
- **Member Signups is two sub-pages of ONE page**, `#/member-signups/review`
  and `#/member-signups/add`. Access is granted at the parent, because a
  tick-box per tab would only be a way to hand somebody Add New without
  Review Existing. The rail renders `DM_PAGES[].children` as a dropdown —
  that is why the top tab row from the mockup is not there.
- **The generated values are minted AND SIGNED by the server** (`newHandle`
  / `handleIsOurs` in `signups.ts`, HMAC over `SESSION_SECRET`). The form
  carries the signature through verification untouched. Without it
  "read-only" is a styling choice: a client could post any creation time or
  replay a GUID. This is why there is no table of half-started drafts.
- **The tag is claimed in the SAME transaction that writes the member**, with
  a conditional `UPDATE … WHERE status = 'active'` rather than a read then a
  write, plus a unique index on `dm_member_signups.rfid` underneath. A tag
  issued with no member is lost; a member with no tag means the next customer
  gets the same one. `ON CONFLICT (guid) DO NOTHING` makes a retry or a
  double-click idempotent. **Selecting a tag in the form does nothing** — only
  Confirm & Submit claims it.
- **Two internal marks.** `submitted_at` — reached MOJO; always set, because
  the row only exists once it has (a separate always-true boolean would be a
  flag waiting to disagree with reality). `completed_at`/`completed_by` — a
  MOJO employee dealt with it, set only by an `@mojocarwash.com` account
  (`isMojoStaff`), NOT by a Dutch Miller administrator: being an admin of the
  dealer's app says nothing about working at MOJO. Reversible, because the
  alternative to an undo is a wrong record nobody can correct.
## The security workspace and the event trail

- **ONE table, three views.** `dm_audit` holds security, access and business
  events alike; Security, Sign-ins and Audit History are reads over it, not
  separate logs. An investigator's first question is "what else happened around
  then", and three tables cannot answer it.
- **Category, outcome and severity are DERIVED from the action**, in
  `event-catalog.ts`, never stored on the row. That is why the whole pre-existing
  trail arrives classified with no migration. Adding an action means one entry
  there — a row whose action has no entry reads as `unknown`, never as a guess.
- **`dm_audit.app` is `dutch-miller`, or empty for shared** (signing in,
  signing out, view-as). Rows tagged `emburse` are history from the removed
  product; they are kept (the trail is append-only and the owner has chosen to
  see how big it grows) and every Dutch Miller read appends `DM_SCOPE`, so they
  never appear on this security page. A new query that forgets `DM_SCOPE`
  leaks them straight back.
- **Successful sign-ins ARE recorded.** They were dropped once to keep the log
  short, which left it unable to answer the only question it is for: did the
  attempt eventually work. They are kept out of the Concerns feed, not out of the
  record. Never "fix" noise by dropping events.
- **`audit()` redacts.** Every detail line goes through `redact()` and every path
  loses its query string, because a sign-in link in a query string is exactly how
  a credential lands in the log meant to prove none leaked. Never bypass it.
- **`actor` is the EFFECTIVE identity, `actor_real` the person at the keyboard.**
  An action taken during a view belongs to both. Use the `who(req)` helper in
  `routes.ts` for every `audit()` call so a new route cannot record less.
- **Nothing automatic may call anything an incident.** `detect.ts` produces
  CONCERNS: a stated threshold, the count that met it, the events behind it, and
  a caveat saying what the pattern is NOT. One failure is never a concern. A
  sign-in after a run of refusals is raised FOR REVIEW and says so. Only a person,
  in `investigations.ts`, can record `confirmed-incident`, and only with a written
  conclusion.
- **Investigations never touch the evidence.** `dm_audit` is append-only — no code
  updates or deletes a row. Status, classification, notes and ownership live in
  `dm_investigations` / `dm_investigation_notes`, pointing at events by id.
- **Coverage & health states the gap.** Entra, the WAF and the network are NOT
  connected, and the page says an empty log is not proof nothing happened. If a
  source is ever connected, say so there; never imply coverage that does not exist.

## Member and RFID rules that must not be re-broken

- **An import may NEVER attest that a sticker is attached.** The tag is allocated
  by the server, one row at a time, AFTER the file was written — so nobody filling
  in that spreadsheet can know which sticker goes on which windshield. Bulk rows
  land `sticker_state = 'pending'`; the assignment manifest says which tag belongs
  to which vehicle; somebody confirms afterwards. Do not put a "Sticker Attached"
  column back in the template.
- **Three sticker states, not a boolean.** `confirmed` (somebody ticked it at
  submission), `pending` (an import allocated it), `legacy` (predates the
  question). A boolean made old rows read as "somebody checked and found none",
  which is a claim nobody made. Never backfill `legacy` to confirmed.
- **Approval requires `sticker_state = 'confirmed'`**, enforced in `setComplete`,
  not in the form. Approving means the member can drive up and wash.
- **Deleting a MEMBER does not free their tag** unless whoever deleted the record
  explicitly released it. A sticker already on a windshield must never be issued
  twice.
- **A deleted RFID never returns to the pool** — not by re-uploading the file that
  brought it in, not through Make active, not through `useRfid`.

## Vendors: approval on creation AND on every change

- **TWO tables, and that is the whole design.** `dm_vendors` holds the APPROVED
  record — nothing writes its fields except an approval — and
  `dm_vendor_revisions` holds every version ever proposed. If an edit wrote
  straight into the vendor there would be, between submitting and approving, a
  vendor on file nobody approved. That is the thing the review exists to prevent.
- **There is deliberately NO add control on the Vendors page.** Where a new
  vendor is submitted from has not been decided; the page is a register, and
  `VendorForm` still submits (it is what proposes a change from a vendor's
  detail). Wiring an add back in is rendering that same form with `BLANK` and
  no `vendorId` — do not build a second submit path.
- **Vendors is reached from the account menu, not the rail** — see the platform
  section below. The grant, the routes and the records are unchanged.
- A new vendor is a row with EMPTY approved content and one pending revision.
  `status: pending` with blank fields is not a half-written record; it is a
  request. Never "fix" it by writing the proposal into the vendor.
- Rejecting an edit leaves an established vendor exactly as it was, still
  approved. Only a vendor that was never approved becomes `rejected`.
- **One pending revision per vendor**, enforced by a partial unique index. A
  second proposal SUPERSEDES the first in the same transaction, so the history
  says what happened to it; two pending changes approved in turn would apply one
  over the other with nobody told.
- `validateVendor` is what stops a SUBMISSION (the contact block).
  `approvalBlockers` is what a REVIEWER should look at (W-9, insurance, expiry,
  tax ID) and is reported, never enforced — approving anyway is a decision with
  their name on it.
- Approving is its own grant (`dm_roles.approves_vendors`), deliberately not the
  CSC one: a membership says a car may be washed, a vendor says a company may be
  paid.

## MOJO Partners: one application, many partners

Dutch Miller was built as the only tenant there would ever be. It is now the
FIRST ACCOUNT on a platform, and every rule below exists so that a second one
cannot see its data.

- **`server/dutch-miller/accounts.ts` is the spine.** `dm_accounts` holds one row
  per partner: an immutable `id`, a unique `slug` (routing), a name, an
  affiliation, a status and the template version it was provisioned at.
- **The ID is the only ownership key.** A slug is a URL and a name is a label;
  both get changed by somebody who does not realise what hangs off them, which
  is exactly why neither may ever decide who reads what. Renaming an account
  moves no records, and there is a test that says so.
- **Dutch Miller's id is the CONSTANT `acct_dutchmiller`.** That is what made the
  migration a column default — `ADD COLUMN account_id text NOT NULL DEFAULT
  'acct_dutchmiller'` backfills every pre-existing row in one statement, with no
  script to run, no ordering to get right and nothing that can happen twice. A
  generated id would have needed all three. Never change it.
- **Scoped: `dm_member_signups`, `dm_rfid`, `dm_vendors`, `dm_settings`,
  `dm_audit`.** Shared: `dm_users`, `dm_roles`, `dm_investigations`,
  `dm_mail_sends`, the notification and reminder settings. That split is the
  brief's: users, roles, security and email are platform-wide and managed
  centrally; members, tags, vendors and sticker placement are the account's.
- **An RFID number stays a GLOBAL primary key.** A sticker is a physical thing
  with one number printed on it and the gate readers have never heard of
  accounts. Keying per account would let two partners hold the same number and
  bill the second car to the first one's membership. An upload of a number
  another partner holds adds nothing, reports it, and does NOT name who has it.
- **The account is part of every lookup, not a check after it.**
  `getSignup(guid, account)`, `getVendor(id, account)`. Another partner's record
  answers exactly as an id that never existed does — a GUID gets pasted into
  chats and left in bookmarks, and "find it, then see whether you were allowed"
  is the shape that leaks a name and a plate through an error message.
- **`dm_settings` is keyed on (account_id, key)**, with `''` meaning shared. The
  primary key was dropped and replaced by a unique index because `ADD PRIMARY
  KEY` has no `IF NOT EXISTS` and the statement runs on every boot. An
  `ON CONFLICT` on that table must name `(account_id, key)` or no target at all.
- **`dm_audit.account_id` is `''` for platform-wide events** — sign-ins,
  refusals, user administration — and set for business events. A scoped
  administrator reads their own partners plus the platform-wide rows
  (`historyScope` in `routes.ts`); an account administrator reads everything.
  Partner lifecycle has its own `partner.*` actions, deliberately NOT the
  `account.*` family, which has always meant a person's account.

### Which partner a request is in

- **ONE middleware ahead of every route in `routes.ts`**, same reasoning as the
  app guard above it: a route added later is scoped by being there rather than
  by somebody remembering. Forgetting the app guard shows one product to the
  other product's user; forgetting this shows one partner's members to another
  partner.
- **The browser says which account on the `X-Partner-Account` header**, set from
  the PATH by a `fetch` wrapper in `src/lib/partner.ts`. A header, not a
  re-rooted URL, because every route is already under `/api/dutch-miller` and
  moving them would break every emailed link in existence. The SSE stream takes
  `?account=` instead, because `EventSource` cannot set a header.
- **The path is the only source of truth, deliberately not a cookie.** A
  remembered selection is shared between tabs, so somebody comparing two
  partners would have both tabs reading the same one and would not find out
  until they acted on it.
- **A header naming an account they do not hold is REFUSED, not ignored.** The
  app cookie is ignored because it is a preference; this one is how somebody
  would go looking. Not-found and not-yours answer identically, so the error
  cannot be used to enumerate partners.
- **Patching `window.fetch` is heavy, and is the point.** There are some eighty
  calls to these routes; a header that has to be remembered at each would be
  missing from the one added next month — and would not fail loudly, it would
  read the wrong partner's data.

### Account Administrator and Admin

- **Account Administrator = the pinned list** (`DM_ACCOUNT_ADMINS`, falling back
  to `DM_SUPER_ADMINS`). Holds every account including ones created later,
  creates and deactivates them, and sets who may open what.
- **Admin = `administers`, within assigned accounts only.** `dm_account_access`
  holds explicit assignments; `dm_users.all_accounts` is the mark for MOJO staff
  who work across partners. The mark is NOT "tick all seven": the difference
  shows the day an eighth is created, when a list of seven is silently missing
  from it. An invited (link-door) account can never hold it.
- **Scope is a grant, so widening it is the account administrator's alone.** An
  admin cannot create a partner, deactivate one, give themselves every partner,
  or assign themselves another. Tested over HTTP, not just in the model.
- **Account scope and business permissions are separate questions.** Holding an
  account says nothing about what you may do in it; that is still the role.

### Entity groups: several legal entities under one partner

`dm_accounts.parent_id`. A **group** is a partner that has entities; an
**entity** is a partner whose `parent_id` names a group. Dutch Miller is the
first group, with three separate legal entities beneath it.

- **An entity is a full partner in its own right**: its own slug and portal
  (`/<slug>`), members, vendors, registration, layout, rail and settings. The
  group is not a workplace. It holds defaults and decides who may open all of
  its entities. Nothing about an entity's records changed: the id is still the
  only ownership key.
- **One level only.** An entity cannot have entities (`createAccount` refuses).
  A group is a top-level partner; there is no separate table for it.
- **People are assigned an entity, a chosen set of entities from ONE group, or
  the group.** A `dm_account_access` row on the group covers the group and every
  entity under it, **read at query time** in `accountsFor` (`ON x.account_id =
  a.id OR x.account_id = a.parent_id`), so an entity added later is covered with
  nothing to re-copy. Never expand a group grant into one row per entity: that
  is a snapshot, and the day a fourth entity is added somebody silently lacks it.
- **`setAssignedAccounts` refuses entities from two groups** ("Entities can only
  be assigned from one group at a time"), and the route returns it as a 400. The
  form enforces it too, but the model decides.
- **Switching is the model**: there is deliberately no combined list across
  entities. Somebody who holds a group picks an entity from the header switcher,
  which names the group ahead of the entity. The default landing account prefers
  an entity over its group.
- **Settings resolve entity, then group, then platform default**, at READ time
  (`readInherited` in `settings.ts`), never copied down. A change on the group
  reaches every entity that has not set its own. `source` on the result says
  which level answered, so a screen can say "inherited from the group". Resetting
  an entity (`/settings/placement/reset`, `/account/reset`) deletes ITS OWN row
  so it follows the group again; it never writes the group's value into the
  entity, which would be a copy that stops following.
- **Not inherited, on purpose**: vendor records (per entity), members, tags
  (the RFID pool stays global), registration and audit. Sharing one approved
  vendor across entities is a different feature and has not been built.
- **Who may create or change them**: creating an entity is the account
  administrator's alone, like creating any partner. Widening somebody to a group
  is a scope grant and stays with them too.
- **An EXISTING partner is moved into a group with `setAccountParent`**
  (`POST /accounts/:id/parent`, account administrator only, "Group" box in
  the partner's Manage dialog). It changes `parent_id` and nothing else: the
  id, slug, records, layout, settings and the people assigned to it all stay,
  so a saved link and a held assignment keep working. Refused when the target
  is itself an entity, when the partner has entities of its own, or when it is
  its own group. The way to turn Dutch Miller into an entity: create a new
  top-level partner as the group, then move `acct_dutchmiller` under it and
  rename it. Its own setting rows stay on it, so nothing it set is lost; the
  group starts with none, so it follows the platform default until set.
- **A group is ONLY a parent, never a workplace** (owner, 2026-12-16). The
  scoping middleware in `routes.ts` refuses any request whose resolved account
  has entities: 403 `isGroup: true`, naming the entities. That is the control;
  the partner list drops "Open Account" and the counts for a group and the header
  switcher lists workplaces only, but hiding is never the control. A group with
  no entities is by the model a standalone partner (there is no is-group flag),
  so it opens normally until its first entity exists.
- **A group cannot be deactivated while any entity is active**
  (`setAccountStatus` returns a problem naming them; the Manage dialog disables
  the button and says why). Deactivate the entities first.
- **A path CAN be changed, and the old one keeps working.** `changeAccountSlug`
  (`POST /accounts/:id/slug`, account administrator only, "Path" box in Manage)
  writes the retired path to `dm_account_aliases` in one transaction with the
  update. `getAccountBySlug` falls back to the alias, so emailed links and
  bookmarks resolve; the shell then forwards to the current path. An alias is
  never a way in on its own: the scoping middleware resolves it and then applies
  the same scope check, so somebody who does not hold the account gets the same
  403. A retired path cannot be reused by `createAccount` or by another
  account's change; its own account may take it back, which releases the alias.
  The account id never changes, so a rename or path change moves no records.
- `scripts/test-entity-groups.ts` (model, sections 10 and 11 cover the
  deactivation guard and the path change) and `scripts/test-group-routes.ts`
  (HTTP: group refused, alias scoped, route is account-admin only). NOT covered:
  the entity-level reset buttons over HTTP; the path-forward redirect in a browser.
- **Group settings (2026-12-19)**: a group cannot be opened as a workplace, so its
  shared settings are set from **Partner Accounts > Manage on the group**
  (`GroupSettings` in `dm-partners.tsx`), account administrator only. Two
  settings, both written on the GROUP's own account id and read by every entity
  that has not set its own (`readInherited`, never copied down): **sticker
  placement** and the **partner-access switch**. Routes:
  `GET/POST /accounts/:id/group-settings` (`requireSuperTo`; 404 for anything
  that is not a group; a value of `null` clears it back to the platform default;
  pausing needs a reason). Each change is audited with the group slug. Tests:
  `test-entity-users.ts` section 6 (HTTP) and `test-users-ui.ts` (browser).

### Users & Access inside an entity (owner, 2026-12-19)

- **Inside a partner, the Users list is that partner's people only**: a row on
  the entity, a row on its parent group (read at query time, never copied), or the
  All Accounts mark. The pinned account administrators are not listed; they hold
  everything by configuration. `userScope(req)` decides the scope: the account
  administrator gets everybody UNLESS the request carries `x-users-scope: partner`,
  which `partner.ts` adds on the rail's `#/admin/partner-users` page only. The
  user-icon Users & Access (`#/admin/users`) stays the platform list for the account
  administrator even inside a partner. Everyone else is always scoped to their partner.
- **Every response that returns users goes through `usersFor(req)`** (the GET
  routes and the mutation responses alike). A mutation that returned the raw list
  would hand an entity administrator the whole platform's people as a side effect.
  The partner list on `/people` and `/users` is narrowed the same way, and a
  person's row names only this partner and its group.
- **An entity administrator may act only on people whose access is THIS entity and
  nothing more** (`entityMayAct`, `reachOn` in `accounts.ts`): switch off, sign out,
  require a new password, remove, and change role. Somebody who also holds the group,
  another entity or the All Accounts mark is listed but refused with 403; somebody
  who does not hold the entity answers 404, as a person who does not exist. The
  account administrator is never refused. Hiding the buttons is not the control.
- **Rail**: an admin-only "Administration" divider with "Users & Access" at the
  foot of each partner's rail, route `#/admin/partner-users`, only when a partner path is
  in the URL. The user-icon menu still offers the platform page at `#/admin/users`.
- **The Manage menu in the Users list is FIXED to the window** (placed from the button's rectangle, opens upward when there is no room below, scrolls inside itself). It was absolutely positioned inside the list's scroll box and a row near the bottom opened a menu that was clipped and unreachable. Browser-tested in `scripts/test-users-ui.ts` (last row of a 14-person list in a 640px window: the menu opens fully inside it).
- Test: `scripts/test-entity-users.ts` (HTTP; direct, group-held, mark, other
  entity, the action guard, the platform list) and `scripts/test-users-ui.ts`
  (browser, needs a build: the rail page lists only that partner's people and
  names it, the Manage menu on the last row stays inside the window, group
  settings save and clear, no console errors).

### Two switches, and they are not the same

- **`dm_accounts.status`** — the ACCOUNT, deactivated. Blocks everybody but an
  account administrator, both doors, enforced in the middleware so a deep link
  or a stale tab cannot walk past it. Needs a reason. Keeps every record.
- **`dm_settings.dealer_account_active`, per account** — the partner's own door,
  paused. Shuts the EMAILED-LINK door only; MOJO staff keep working, because
  they are who would switch it back on and locking them out to lock out a
  partner turns a pause into an outage. Judged on `via`, never on the address.
  Open by default; switching OFF needs a reason, which the dealer is shown.
- Keeping both is deliberate: pausing a dealer's logins while MOJO clears a
  backlog is an ordinary week, and shutting the partner down is not.
- **A deactivated account stays in `accountsFor`.** Membership and permission to
  work are different questions — dropping it from the list would tell the dealer
  whose partner went dark that it is "not available to you", when what they need
  to read is that it was deactivated and why.

### Provisioning

- **A NAME is the whole requirement.** The path is suggested from it, the
  affiliation is optional, and nothing else is invented. An account that claims
  a reviewer it does not have is worse than one that plainly has none.
- **Idempotent on the slug.** A double-click or a retried request returns the
  account already there, flagged `created: false`, rather than minting a twin.
- **`RESERVED_SLUGS` is wider than the paths in use.** Reserving a word nobody
  wanted costs nothing; releasing one that is already in somebody's emailed URL
  costs a broken link.
- **Provisioning never copies.** Shared code, current defaults, empty data.
  Copying Dutch Miller's reviewers, tags or members is how one partner's details
  end up on another partner's screen.
- **`TEMPLATE_VERSION` is a RECORD, never a selector.** Every account is always
  rendered by the deployed code. The moment that number chooses behaviour it has
  become a fork, which is what this whole module exists to prevent.

### Routing and the shell

- **`/<slug>` is the account; `/` is the platform.** The page stays in the hash,
  so every existing `#/member-signups/review` link still works — a legacy link
  with no slug resolves to the person's first account, which for everybody today
  is Dutch Miller. The server already serves `index.html` for any path.
- **The header is MOJO Partners, with the partner's line under it** — "Dutch
  Miller — SUDS Car Wash", or the name alone when no affiliation is set. Never a
  dangling separator, never an invented wash.
- **One account and no slug: open it, do not offer it.** Somebody who works for
  one dealership lands in that dealership. An account administrator is the
  exception, because the list IS their page.
- **`PlatformShell` in `dutch-miller.tsx` is its own shell**, not the partner one
  with the pages swapped. Outside an account there is no partner whose members
  they would be, so a rail offering them would offer pages that cannot load.
  Users, Roles, Security and Email are the SAME pages there as inside an
  account, because they are the same shared configuration.
- **Vendors left the partner rail** (`DM_PAGES`), kept its grant
  (`DM_GRANTS`), its routes and its records, and is reached from the account
  menu like Users and Roles. The rail is the work a dealership comes to do;
  approving a company to be paid is not that job, and on a platform where most
  partners will never have a vendor it is an empty heading for nearly everybody.
  `#/vendors` is rewritten to `#/admin/vendors` in the shell, because a hash
  never reaches the server.

### Schema ordering, which only an empty database shows

`signups.ts` has a foreign key to `dm_rfid` and a backfill that reads
`dm_audit`; `accounts.ts` carries people over from `dm_users`. Each awaits the
others' `ensure*Schema()` now. On any database that has ever run this changes
nothing — and on an EMPTY one it is the difference between the app coming up and
the first request failing on whichever module happened to be touched first,
which is exactly what a new environment hits.

### The shared template and editable buckets

`server/dutch-miller/blocks.ts`. A PAGE has a fixed registry of items; a BUCKET
is a named group of some of them, shared; a LAYOUT is which buckets one
account's page shows, in what order and at what width. Four pages are built
this way: Member Signups (Review Existing and Add New), RFID Instructions and
RFID Inventory.

- **The registry is the whole vocabulary.** `ITEM` in `blocks.ts` names every
  field and piece of content a bucket may hold, per page. A key that is not in
  it is REFUSED on save rather than rendered as a gap — a gap is the hardest
  bug to notice and the person who notices it is a dealership. There is
  deliberately no free-text field name anywhere in the editor.
- **Definitions are shared; arrangements are the account's.** One bucket, so
  improving it improves it everywhere on the next deploy with nothing to
  re-copy. `dm_account_layout` holds overrides, and a row there is the only
  thing that makes a page the account's own.
- **Resolution happens at READ time, never at provisioning.** A new account is
  given no rows. `layoutFor()` starts from `dm_template_layout` and lays the
  account's overrides on top, which is what makes all three of these true at
  once: an untouched page follows a change to the base; an arranged page keeps
  its arrangement; a bucket added to the template later is available without
  being imposed. Copying the base into a new account would be a fork on day one
  and nothing on screen would say so. There is a test for exactly this.
- **An account's `items` override is null when it matches the bucket.** So an
  account that merely reordered a page still receives a field added to the
  shared bucket later. Freezing the list on a reorder is the subtle way this
  design turns back into a snapshot.
- **ESSENTIAL items cannot be hidden, unticked, or edited out of the shared
  bucket** — three separate code paths, three separate refusals, each tested.
  Hiding is presentation only: it deletes nothing and relaxes no validation, so
  an item a workflow depends on must stay on screen or the page quietly stops
  working. `layoutFor` also ignores a `hidden` row on such a bucket, because a
  row can arrive from a restore or a hand-edited database as well as a save.
- **Required-ness is not decided by the form.** The server validates every
  submission against its own rules, so a field taken off Add New cannot produce
  a record that would otherwise be refused — only a form that cannot be
  submitted. That is why required fields are registered essential rather than
  re-added by the page.
- **Archiving, never deleting.** A layout row still points at a retired bucket,
  so a dangling id would mean a page that fails to resolve. Bringing it back
  restores every account's arrangement exactly. A built-in cannot be retired:
  the base layout is made of them and a page with none left is a blank screen
  with no way back.
- **Both arrangement controls are offered.** Buttons that move a bucket one
  place AND dragging. The buttons are not a fallback — they are the ones that
  work with a keyboard and on a phone.
- **Restore deletes the overrides** rather than writing today's base into them,
  which is what keeps the page FOLLOWING the template afterwards.
- **An account's saved layout is the WHOLE page, not a per-bucket patch.** The
  first version merged the base into the gaps, which looks harmless and is
  not: a bucket somebody deliberately removed came back on the next load,
  because "absent from the account's rows" and "follow the base" meant the
  same thing. It also forced a bucket added to the base later into a layout
  somebody had customised — the one thing the brief says not to do. An account
  with NO rows still follows the base, which is what keeps a shared correction
  reaching everybody who has not arranged the page.
- **Promoting is how an account-level correction carries over.**
  `promoteLayout` makes one account's arrangement the shared base, so every
  partner created afterwards starts with it and every partner still following
  the base gets it now. It says how many that is BEFORE the click. Layout only
  — order, width, height — because what a bucket CONTAINS is a template edit
  and promoting a field selection would rewrite a shared definition from
  inside one partner. The promoting account stops overriding afterwards: it is
  the base now, and an override saying the same thing would be a copy that
  stops following the next correction. Account administrator only; it reaches
  other partners, so it cannot be one partner's administrator's to take.
- `scripts/test-blocks.ts` covers the model; `test-isolation.ts` covers the
  routes, including that an administrator cannot touch the shared template.

### A customised page still hears from the template

A whole-page override answers "an account keeps what it arranged" and, on its
own, answers it too well: before this, a correction promoted afterwards
reached every account still on the base and silently missed the customised
ones, and nobody was ever told. **Saving a complete page is NOT a reason for
later shared corrections to stop reaching it.** The rule now:

- **The account's arrangement is never overwritten.** No code path rewrites an
  account's layout because the base changed. That part was right and stays.
- **`dm_template_layout_rev` counts corrections, one row per page**, bumped
  inside the same transaction as `saveBaseLayout` with a note saying WHY.
  Bumping it with no change behind it would send every customised account to
  review something that did not happen.
- **`dm_account_layout.base_rev` records which revision an arrangement was
  made against.** Rows written before the column existed were caught up to the
  current revision once, in `ensure()` — an account that has not been left
  behind must not be told it has.
- **`layoutDrift()` computes the difference on every read** and the page shows
  it: what the shared layout has that this page does not, what this page has
  that it no longer does, and which buckets are placed differently. Only an
  account with its own arrangement can be behind; one following the base
  already has every correction by reading them, and telling it otherwise
  would train everybody to dismiss the notice.
- **Three answers, all the account's**: take one bucket of it (`adoptFromBase`,
  which keeps the rest of the page — a correction is usually about one bucket
  and "all or nothing" would make taking it cost an afternoon's work), take all
  of it, or keep ours (`acknowledgeDrift`, which changes no layout). Keeping
  ours is **not a permanent opt-out**: the next correction raises the notice
  again, because silence is the thing this mechanism exists to end.
- `scripts/test-propagation.ts` covers all of it; `test-arrange-ui.ts` proves
  the notice actually appears in a browser and that both buttons are there.

**What propagates, and what does not — the whole contract in one table:**

| Changed in the template | Account on the base | Account with its own layout |
| --- | --- | --- |
| A bucket's NAME, columns, or field list | immediately | **immediately** — definition, not arrangement |
| A field's label, help text, type | immediately | **immediately** |
| A field ADDED to a bucket | immediately | immediately, unless that account picked its own fields for that bucket — then it is in the inventory |
| A bucket's position / width / height | immediately | kept, **and the notice says so**, one click to take |
| A bucket ADDED to the base layout | immediately | offered in the notice and in Add-a-bucket; never imposed |
| A new bucket in the catalogue, not on the base | offered | offered |

`scripts/demo-propagation.ts` prints all six rows against live scratch
accounts and restores the template afterwards. Run it rather than reasoning
about it.

### Fields the template defines, with each account's data its own

`server/dutch-miller/fields.ts`. The registry is still the whole vocabulary
for what CODE provides, and it is still not enough: a partner asking for
"Deal Jacket #" cannot be told to wait for a deploy.

- **The definition is shared, the data is not.** `dm_template_fields` holds one
  definition; `dm_custom_values` is keyed on **(account, page, subject,
  field)** with the account FIRST, so isolation is a property of the schema
  rather than of remembering a WHERE clause. There is no read in that file
  that is not account-scoped.
- **`itemsFor(page)` is the full vocabulary** — code's items then the
  template's, oldest first — and everything that validates a key uses it. A
  key nobody defined is still refused rather than rendered as a gap.
- **A custom key is minted `cf_<slug>_<ts>`** so it can never shadow a
  code-registered key, now or after somebody registers a new one.
- **A custom field is never essential.** Essential means a workflow depends on
  it, and no workflow written before the field existed can.
- **Renaming is free; the KEY never moves.** Answers point at the key, so
  "Deal Jacket #" becoming "Jacket #" does not orphan a year of them.
- **Retire, never delete.** A retired field leaves the vocabulary and stops
  rendering without being taken out of the bucket, and every answer is kept;
  un-retiring brings them all back.
- **SUBJECT is what the answer is about**: a member record's guid on Review
  Existing, the empty string on Account Registration (one registration per
  partner). Add New passes `canWrite={false}` — the record the answer would
  belong to does not exist yet.
- `scripts/test-custom-fields.ts`, including the case that matters: two
  partners asking for the same subject id get their own answers and never
  each other's.

### "New", including on content that has been there for years

`dm_new_marks` (page, item key) plus `new_until` on buckets and custom fields.

- **It is presentation and nothing else** — no access, no validation, no
  ordering changes. It **expires by itself**, because a badge somebody has to
  remember to take down is still on the page in March.
- **It works on EXISTING content**, which is the case actually asked for: a
  field the application registered in 2019 that nobody has ever noticed. The
  marks table is separate from the things it marks precisely so that anything
  with a key on a page can carry one.
- Flagged from the Shared Template page: buckets from the canvas inspector,
  fields (code's and the template's alike) from "Fields on this page".

### The rail is a catalogue, arranged per account

`server/dutch-miller/nav.ts`. Same split as the buckets: a PAGE is code and
lives in the template; which pages an account shows, and whether each sits at
the top of the rail or under something else, is the account's.

- **The catalogue is code, deliberately.** A page is a route, a guard and a
  component, so "create a page" from an account editor could only ever mean a
  blank one — and a blank page in a dealership's rail is worse than no page.
  An account adds a page that already exists; a page that does not exist is
  added by shipping it. The picker says so rather than offering to invent one.
- **One instance per account, enforced by the PRIMARY KEY** on
  `dm_account_nav (account_id, page_key)`. The picker only offers what is
  unused, and that is a convenience: a second tab, a stale page and a retried
  request all walk past a picker. Adding the same page twice, under a different
  parent, or under a different name are all refused — the LABEL is a display
  name and the KEY is what decides duplicates. Two concurrent adds produce one
  winner and the loser is told, never a success that added nothing.
- **`dm_template_nav` is the shared base, resolved at read time.** An account
  with no additions follows a change to it; an account's own additions survive
  one. Account Registration is in the base, which is what puts it on Dutch
  Miller's rail and on every account provisioned after, with no per-account
  migration.
- **A base entry is not an account's to remove.** A dealership without Member
  Signups is not a layout choice, it is an outage with no way back from inside
  the app. Only what the account added comes off.
- **Routes did not move.** `member-signups/review`, `rfid-review`, `vendors` —
  every one is in somebody's bookmarks and in sent email. The rail decides
  where a BUTTON sits; `useRoute` in the shell matches route strings, longest
  first, and is driven by routes rather than by the rail's shape because the
  two are now different questions.
- **Vendors left the user menu and the base rail, and stayed in the
  catalogue.** It spent one release in the account menu, which was wrong for a
  second reason: that menu is where the app is administered and approving a
  company to be paid is work. Records, routes, reviews and audit history are
  untouched, and a partner that genuinely has vendors adds the button back.
- **Add Page exists at BOTH levels, and they are different jobs.** The
  account's picker (`components/add-page.tsx`) puts a button on ONE account.
  **Shared navigation** on the Shared Template page (`components/template-nav.tsx`
  → `addTemplateNav` / `removeTemplateNav`) puts it on the base rail, which
  reaches every account that has not already got that page — because the rail
  is read fresh rather than copied. Adding a page to twelve partners one
  account at a time is how eleven of them end up with it. Taking one off the
  base removes the BUTTON, never the page: its route, records and history are
  untouched, and an account that needs it adds it back. A heading with pages
  still under it is refused rather than orphaning them.
- **The parent-dependency prompt.** A page with a `naturalParent` (Review
  Existing and Add New belong under Member Signups) used to be REFUSED on a
  rail without that heading — naming a button the person cannot see and giving
  them nowhere to go. `navOptions` now reports `needsParent`, the picker says
  "saving will add Member Signups too", and `addNav({ withParent: true })`
  inserts the heading first. It is sent explicitly, never inferred server-side:
  putting a second button on somebody's navigation is not a side effect of
  adding the first, however obvious it looks from here. Removing the last page
  under a heading THIS ACCOUNT added takes the heading with it — an empty
  heading is a button that opens nothing.

### Account Registration

`server/dutch-miller/business.ts`, one row per partner in `dm_business`. The
page is shared; the record never is.

- **Opening it writes nothing and sends nothing.** An account with no record
  gets a usable empty draft — not a row, not an invented example. Reading a
  form and starting a process are different things.
- **A draft saves half-finished; a SUBMISSION is what validates.** Malformed
  values are refused either way, because catching a mistyped address at the
  keyboard beats finding out when the verification link bounces.
- **A failed submission keeps the draft** and lists everything missing at once.
  A submission that threw the form away is how somebody stops trying.
- **The verification belongs to the ADDRESS that was proved.** Changing the
  business email keeps the old verified address on the record and blocks the
  submission on the mismatch. Carrying it over would mean a registration
  approved on a check nobody did — the subtlest failure in this whole feature,
  and the one with its own test.
- **The agreement is recorded by VERSION**, not as a boolean. Accepting a
  version that is not the current one is refused, and a moved-on agreement is
  not an agreement anybody made.
- **Proof of business only when MOJO asks**, per account, off by default. An
  upload control that is always there invites paperwork nobody wanted and then
  has to store it. One live document; a replacement supersedes. The bytes live
  in Postgres, not on a disk the deployment rebuilds, and `documentBytes` takes
  the account id so another partner's id answers exactly as one that never
  existed — that rule matters more here than anywhere else, because the file is
  somebody's business licence.
- **Approving is a judgement, not a grant.** It records that MOJO accepts the
  business details and gives nobody a single extra page. Access is still Users
  & Access. Said on the panel, because "approved" is exactly the word somebody
  reads as "and now they can do more".
- **Naming a primary contact creates no login.** Said on the page, for the same
  reason.
- **The verification link is spent by a POST**, never by the GET that loaded
  the page — mail providers fetch URLs in incoming messages to scan them, which
  is the lesson the dealer invitations learned the hard way within a day of
  shipping. Single use, hashed, replaced when resent.
- **No tax IDs, bank details or card numbers**, deliberately. None is needed to
  say a dealership is who it says it is, and a field that exists gets filled in.
- Its buckets are in the same system as every other page, so an account can
  rearrange them; the required fields are registered essential and so cannot be
  hidden or unticked.
- `scripts/test-nav.ts` and `scripts/test-registration.ts`, plus HTTP coverage
  in `test-isolation.ts` for one account's rail and registration not reaching
  another's.
- **The grant is new, so only administrators hold it** until an account
  administrator ticks `account-registration` on a role. There is no backfill:
  a predecessor grant would be a guess, and inventing access is worse than
  somebody having to grant it.

### An account's own roles, and the people it invites

The shared template owns the BASE roles; an account adds its own on top. Both
are true at once and neither weakens the other.

- **`dm_roles.account_id`** — empty is a shared template role, present in every
  partner, writable only by a platform account administrator. An account id is
  one partner's own, invisible and inapplicable everywhere else.
- **Keys are prefixed with the account** (`acct_x__service-writer`). Keys are
  global because `dm_users.role_key` points straight at one, so two partners
  both calling a role "Service Writer" would collide and the second would
  silently edit the first's. The prefix is invisible in the interface.
- **An account's own role grants PAGES and `rfid_read_only`, nothing more.**
  Administering, deleting and approving vendors stay with the platform. The
  rule this codebase has had since roles existed — somebody who can hand out a
  grant can hand it to themselves — does not stop being true inside a partner.
  `rfid_read_only` is allowed because it RESTRICTS rather than grants.
- **`dmAccessFor(email, accountId)`.** An account-local role carried into
  another account grants nothing there, as if the person held no role at all.
  Without it, somebody assigned to two partners would take one partner's job
  title and its pages into the other. Every guard in `routes.ts` passes
  `req.account?.id`; the platform's own screens pass nothing, which means "not
  in an account".
- **Inviting from inside an account assigns that account**, added to what the
  person already holds rather than replacing it, so re-inviting somebody who
  works for two partners does not take the other away. Without it an invitee
  lands with a role and no partner to use it in, and the step that fixes that
  is the one that gets forgotten.
- **A role has to apply HERE to be handed out.** `/users` refuses a role that
  is neither shared nor this account's — it would give somebody a job title
  that grants nothing, which reads as a broken account.
- Roles & Permissions is no longer account-administrator-only: an account's
  administrator opens it to manage their own. What they may WRITE is decided
  on the page and again on the route, and the widening grants are not even
  rendered for them — a tick-box that would only be rejected is worse than
  none.
- `scripts/test-account-roles.ts`, plus HTTP coverage in `test-isolation.ts`.

### Editing a page in place

`ArrangedPage` in `components/buckets.tsx` is the one entry point: a page
passes its registry-key renderer and gets the live page, the pencil, and the
editor. Four pages use it and none of them knows how any of it works.

- **The editor edits the LIVE page, not a list beside it.** A list of
  dropdowns is easier to build and is the wrong thing: somebody arranging a
  page is deciding how it will look, and a control panel makes them imagine
  the result instead of seeing it.
- **Three control clusters, each in a fixed place so they are learnt once.**
  TOP-RIGHT of a bucket: settings, remove, drag handle, and the two arrows
  that do the same job with a keyboard. TOP-LEFT of a field: remove — the
  opposite corner on purpose, so it can never be mistaken for the bucket's.
  RIGHT-HAND INSPECTOR: width presets, columns, a height slider, the field
  inventory, and the buttons that end the session.
- **Everything is a DRAFT until Save**, which is the only reason Cancel can
  honestly claim to restore what was there.
- **A removed field returns to that bucket's inventory and can be put back.**
  The inventory is the bucket's template fields minus the ones placed in it —
  a field already on the page must never also be offered as something to add,
  because that is the duplicate somebody makes first. Deliberately NOT
  excluded from other buckets on the same page: the brief leaves that open,
  so the narrower rule is the one implemented.
- **Removing a field or a bucket is a layout change.** It deletes no template
  field, no submitted value and no other account's anything.
- **The editor's buttons carry their own accessible names** — "Save this
  page's arrangement", "Cancel arranging", "Restore the shared layout". On Add
  New the panel sits beside a form with its own Cancel and Submit, and two
  controls called Cancel is a trap for anybody reading the page rather than
  looking at it. The smoke test found this as a strict-mode violation, which
  is the same ambiguity a screen reader would have hit.
- **An empty section is always shown inside a bucket**, so a bucket that is
  not full says so and there is somewhere obvious for the next field to go.
- **The size controls must change the bucket ON THE CANVAS.** Width always
  did; height did not — `TALL[...]` was applied to the live page and not to
  the thing being edited, so the slider moved, nothing happened, and the
  change only appeared after saving and leaving. Both are applied in
  `EditableBucket` now, and the inspector prints "4/6 wide · 2 columns ·
  short, scrolls" because a slider with no readout is a control somebody has
  to guess at. The three heights are different KINDS of thing and the panel
  says which: auto fits, short caps and scrolls (shrinks a tall bucket), tall
  is a floor of 24rem (grows a short one, and does nothing to one that is
  already taller — which reads as broken unless the panel has said why).
  `scripts/test-arrange-ui.ts` measures the rendered box before and after.
- **The same canvas arranges the SHARED template** (`components/template-canvas.tsx`,
  from the Shared Template page). Same controls in the same corners, so
  somebody who has arranged one account's page already knows how to use it.
  Two differences, both stated on the panel before the save: moving or
  resizing a bucket changes the BASE LAYOUT (accounts following it get it;
  accounts with their own are told), while putting a field in or taking one
  out changes the BUCKET ITSELF for every partner at once, arrangement or
  not. The palette lists every field the page has — code's and the
  template's — minus the ones the selected bucket already holds.

### Shared administration says so on the page

All five sections say it now — Users & Access, Roles & Permissions, Account
Settings, Security, Email & Notifications. A setting that looks like this
account's and is not is how somebody switches off one partner's reminders and
stops everybody's.

Users & Access and Email & Notifications are platform-wide and now read that
way — "everyone who can reach the platform", "these recipients apply to every
partner account". They were still saying Dutch Miller, which is the kind of
wording that makes somebody switch off one partner's reminders and stop
everybody's.

A signup notification carries the partner's NAME in its subject and its body,
and its review link carries the partner's SLUG (`signupUrl(origin, guid,
slug)`). The settings are shared, so one reviewer's inbox holds every partner's
signups: without the name they are indistinguishable before opening, and
without the slug the link lands in the wrong account, where the record
correctly does not exist and the isolation rules working properly read as a
broken link.

## The member's own contact details

- **`customer_phone` / `customer_email` are the MEMBER's**, not the dealer's —
  `submitted_by` has always been the dealer. Optional (a walk-in at a desk does
  not always hand over both), validated when given, and shown on the record, the
  detailed export and the reviewer's email.
- Phone is stored FORMATTED by `formatPhone()`, so the list, the export and the
  email read the same without three callers agreeing on it. Anything with
  letters in it — an extension, a note — is kept exactly as typed.
- **Bulk columns are positional in the tests.** Adding a column to
  `BULK_COLUMNS` shifts every fixture row in `test-bulk.ts`.

## More than one CSC Reviewer

- `SignupNotify.reviewers` is a LIST. It was one person, on the reasoning that
  "who is reviewing this?" needs a single answer — which holds until that person
  is on holiday. Safe to share because approving is one-way and first-come: a
  second reviewer opening an approved record is told it is done.
- `getSignupNotify()` still reads BOTH older shapes (a flat `recipients` list,
  and a single `reviewer`). Do not drop that — the alternative to reading an old
  setting is silently sending nobody anything.
- A reviewer is never also a notifier, and `checkReviewer` runs per person, so a
  list where only the third cannot approve still says which one.

## Vehicle year, make and model

- **Year is arithmetic**, not a lookup: next year down to 1981 (the first
  17-character VIN). It works with no network, ever.
- **Make and model come from NHTSA vPIC** (`vpic.nhtsa.dot.gov`, free, no key),
  fetched SERVER-side and cached in `dm_vehicle_lookup` for 30 days — a form
  field must not wait on somebody else's website or stop working when it stops.
- **Three softnesses that must stay.** A seed list of makes is bundled so the
  field works behind a firewall; the catalogue adds to it and never replaces it.
  A stale cached list is served when a fetch fails — last year's models beat
  none. And a failed lookup returns empty rather than throwing.
- **Nothing is refused for being off the list.** These are `datalist`
  suggestions on a combo box, not an enumeration: a kit car, a fleet body or
  next spring's model must stay enterable, and every historical record is free
  text. Never turn these into strict selects.
- vPIC is **blocked by the dev container's proxy**, so the offline paths are
  what the tests exercise. Verify the live path on the deployment.

## Sticker placement: inside or outside the glass

- **ONE stored value** (`dm_settings.sticker_placement`, default `inside`) drives
  the RFID Instructions page, the diagram caption, and the wording of the
  confirmation a dealer ticks on a new signup. It is a property of the TAGS —
  an adhesive meant for the inside fails on the outside — not a preference.
- **Never make this copy in two places.** The two would disagree within a month,
  and the person it misleads is standing at a vehicle holding the sticker. Both
  variants live in `PLACEMENT` in `dm-rfid-instructions.tsx`; the one-line
  confirmation comes from `placementLine()` in the same file.
- Served on `/me` so the form and the page never render one wording then swap.
  Admin writes only; readable by anybody who can open the instructions.
- **A missing diagram shows a gap, never the other variant's photograph** — that
  picture shows the opposite of what the page is asking for. Drop an image at
  `public/rfid-sticker-placement-outside.webp` and it appears; nothing else
  needs changing.

## Email delivery

- **`sendOnce` (delivery.ts), not `sendMail`, for anything a person waits on.**
  Bounded retries (3 attempts, growing pause), transient failures only — a refused
  mailbox is not retried, because the answer will not change. Keyed on
  resource + kind + email so a second call cannot send a second copy.
- **Recipients are independent.** One bad address must never stop the reviewer's
  message; `Promise.allSettled` over one send each, never a combined
  `toRecipients`.
- **"Sent" means ACCEPTED BY MICROSOFT.** Delivery, bounces and reads are not
  observable here. Never word anything as though they were.
- **The CSC Reviewer is validated on every settings load**, against whether they
  can actually approve — reported, never refused, so a save cannot silently leave
  the previous reviewer in place.

## View as must show the VIEWED person's scope

- **What is SHOWN follows the viewed person; what is DONE follows the real one.**
  A view exists to answer "what can they see?", so an administrator's own
  buttons under somebody else's name is the view lying about the one thing it is
  for. Display flags go through `shownFor(req)` (reads `req.user`, which the
  middleware has already swapped); write guards keep using
  `req.viewingAs?.real ?? req.user`.
- Safe only because **every non-GET is refused while viewing** — view-as.ts's
  allow-list. Do not loosen that to make something work inside a view.
- Read guards follow the viewed person too: `requirePage`, `requireDmAdmin`,
  `requireApp`, and the app list on `/auth/user`. So a view can land on "this
  account is assigned to nothing", which is useful rather than broken.
- **The exit must survive every one of those.** Stop viewing is driven by
  `viewingAs`, never by `isAdmin` or by holding an app — including on the
  nothing-assigned screen, which replaces the whole shell and so carries its own.

## Permissions

- **`DM_GRANTS` is what a role is given; `DM_PAGES` is only the rail's layout.**
  Member Signups is one heading over TWO grants — `member-signups` (Review
  Existing) and `member-signups-add` (Add New) — because enrolling and reviewing
  are different jobs. Guards follow: reads use the first, create/bulk the second.
  The split backfilled Add New onto every role that held the old single grant,
  once, behind a marker row in `dm_settings` so an admin who removes it does not
  find it back after a restart.
- **"Account Administrator" is the name; `role: "super"` is still the stored
  and wire value**, as are `isSuperEmail`, `requireSuperTo` and `superOnly`.
  Renaming those buys nothing a reader can see and would break a cached client
  mid-deploy. `DM_ACCOUNT_ADMINS` is read before `DM_SUPER_ADMINS`, so the
  secret can be renamed whenever it suits and either name keeps working.
- **Deleting is grantable per role** (`dm_roles.deletes_signups` /
  `deletes_rfid`), off by default, set only by a account administrator, and
  **never implied by administering** — that rule has a test and must keep one.
  Both are soft deletes, which is what makes them safe to hand out.
- **RFID Inventory has a view-only mode** (`dm_roles.rfid_read_only`): the page,
  the counts and the search, with no buttons at all. It beats a delete grant and
  beats administering — administering is every PAGE, never a licence to change
  what is on one. The owner is never read-only. Enforced by `requireRfidWrite` on
  every RFID write, not just hidden.
- **Test-only tags** (`dm_rfid.test_only`): a real tag in the pool that the pool
  will never hand out, so no import can spend one, and that only the pinned
  owner can name on a signup (`mayUseTestTags`, judged on the REAL person).
  Marking and un-marking is the owner's alone. Not the same as holding one back:
  held is out of the pool, test is usable by one person on purpose.

- **Page access and action permissions are different questions.** `actions.ts`
  derives what a role can DO from the rules the guards apply; it is read-only in
  the UI on purpose. These are not stored per role, so editable checkboxes would
  broaden access the first time somebody saved one.
- **Approving belongs to the built-in CSC role and the pinned account admin.** The
  account admin inherits it from configuration — which is why approvals work with
  nobody holding CSC. Say that on screen rather than leaving it inferable from the
  code.

- **A view is STARTED from the eye icon on a person's row in Users**, never
  from the header. There is no picker beside the account menu — the row
  already says who they are, what role they hold and how many pages they see,
  and a second list in the header read as part of the signed-in identity. The
  only header control is **Stop viewing** (`dm-stop-viewing.tsx`), which must
  stay: once a view is on, everything below it is the other person's app,
  Users included, so the exit cannot live inside it.
- **The App switcher appears only for somebody holding BOTH products**, and
  is hidden outright while viewing as somebody. `apps` comes from the REAL
  person (a view changes whose data is on screen, never which products you
  hold). Stop viewing first, then switch.
- **Deleting is a MARK, never a DELETE — account admin only, note required.**
  Both member records (`deleteSignup`) and RFID numbers (`deleteRfids`) set
  `deleted_at` / `deleted_by` / `delete_note` and keep the row; neither issues
  a `DELETE`. A membership or a tag that simply vanished leaves nobody able to
  answer why a vehicle is on the plan or what became of a number, which is the
  question actually asked months later. The note is enforced in the model (≥5
  characters), not by the form, so a direct request cannot skip it. Both lists
  grow a **Deleted** chip, and the three live states still add up to **All** —
  deleted is counted beside them, never inside.
  - **A deleted member's tag stays issued unless explicitly released.** The
    dialog asks; there is no default. Releasing is the only path back to the
    pool, and it is the reason the unique index on `dm_member_signups.rfid` is
    **partial** (`WHERE deleted_at IS NULL`, `dm_member_signups_rfid_live`) —
    an unconditional one would let a deleted row hold a released number
    forever.
  - **A deleted RFID never comes back.** Not by re-uploading the file that
    brought it in (`addRfids` reports it as held-and-removed and adds nothing),
    not through Make active, and not through `useRfid`. A number returning
    quietly could land on a second windscreen while the first still carries the
    sticker.
  - Every delete writes `signup.deleted` / `rfid.deleted` to the audit trail
    with the note and the request's IP.
- Tests: `scripts/test-rfid.ts`, `scripts/test-dm-users.ts`,
  `scripts/test-signups.ts`, `scripts/test-accounts.ts` (partner isolation in
  the model), `scripts/test-blocks.ts` (the template and the per-account
  layouts), `scripts/test-nav.ts` (the rail catalogue and the one-instance
  rule), `scripts/test-registration.ts` (the business record and its review)
  and `scripts/test-isolation.ts` (isolation over HTTP, against a
  real server with a real session cookie — the only level at which a route
  collision or a mis-ordered middleware shows, and the level at which both have
  already bitten) — all need `DATABASE_URL`. The users test SKIPS against a non-empty `dm_users` rather
  than deleting somebody's configuration.

## Shape

- Standalone app. Not part of ninja-live-status: own repo, own Replit app, own
  Neon database. Shares only the Entra app registration for sign-in.
- Branch `main`. Deployed as a **Reserved VM**, so the process stays alive
  between requests and background timers actually fire.
- `pnpm run typecheck` and `pnpm run build` from the root. Verification scripts
  live in `scripts/` and run with `pnpm exec tsx`.

## How the built app is served (audit, 2026-12-19)

- **Compression is ours to do.** The platform proxy does not compress, and the
  546 KB bundle was going out at full size with `max-age=0`. `compression()` sits
  right after the security headers. The live-update stream sets
  `cache-control: no-transform`, which that middleware honours; never remove
  that header or the stream is buffered and live updates silently stop.
- **Hashed files are immutable, `index.html` is not.** Anything under
  `/assets/` is cached for a year; everything else is `no-cache`. A file that is
  not content-hashed must never be put under `assets/`.
- **The signed-in app is lazy-loaded** (`DutchMillerApp` in `App.tsx`), so a
  signed-out visitor downloads only the sign-in code (about 77 KB gzipped, down
  from about 145 KB, and nothing uncompressed any more). Keep new heavy imports
  out of `App.tsx`, `sign-in.tsx` and `dealer-access.tsx` or that win is lost.
- **`purgeOldTokens` is called at boot and daily** (it was never called before).
  `dm_audit` is append-only and has no retention, deliberately; it is indexed,
  and the table is small, but a retention policy is the owner's call.
- **A rejected promise is logged, not fatal** (`unhandledRejection`); an uncaught
  exception still exits so a clean process is started.
- **Dependencies were scanned with `pnpm audit --prod`**: Express 5.2.1 carried
  critical, high and moderate advisories in its own `proxy-addr`, `body-parser`
  and `qs`; 5.3.0 clears all three. Re-run the scan on every deploy that touches
  `package.json`.
- Tests: `scripts/test-serving.ts` (needs a build and DATABASE_URL).
- **NOT done:** the per-origin sign-in limit still reads the first
  `X-Forwarded-For` hop, which a caller can set; the proper fix is Cloudflare
  in front of the app (the owner's step).

## Schema is owned by db-bootstrap, not migrations

Tables and columns are created by idempotent `CREATE/ALTER … IF NOT EXISTS` in
`server/db.ts`, which runs on boot. A plain build + restart applies a schema
change; there is no migration step.

## Hardening the outside door: headers, a per-origin limit, emailed concerns

Dealer staff reach this app from the open internet, so three things sit in
front of the sign-in beyond the per-address lockout.

- **`server/security-headers.ts`, production only.** CSP (scripts from this
  origin only, never inline; styles allow Google Fonts; `frame-ancestors
  'self'`; `object-src 'none'`), nosniff, SAMEORIGIN, a strict referrer
  policy, a Permissions-Policy denying camera, microphone, geolocation,
  payment and usb, and HSTS at 180 days with NO `includeSubDomains` and NO
  `preload` (both are hard to undo and cover hosts nobody here owns).
  `Cache-Control: no-store` goes on `/api/dm-auth`, `/api/auth` and
  `/api/dutch-miller` only, never on receipt images. **A new script, font or
  image host must be added to the CSP or the page breaks in production only.**
  The browser suites run with `NODE_ENV=production`, so they see the CSP.
  When Turnstile is added it needs `https://challenges.cloudflare.com` in
  script-src and frame-src.
- **`server/door-limit.ts` limits by origin, in memory.** Per 10 minutes: 40
  calls of any kind and 10 sign-in or reset requests per origin, and 120 of them
  platform-wide. `GET /config` is exempt. The first trip per window writes one
  `ratelimit.ip` event, not one per refusal. **The origin is the first
  X-Forwarded-For hop, which a caller can set**, so the per-origin limit stops
  a script that does not try to hide; the platform-wide cap is what stops one
  that rotates the header. The counters reset on a restart. Behind Cloudflare
  the real address is `CF-Connecting-IP`, which this does not read yet.
- **`ratelimit.ip` is a medium security event, and two of them from one origin
  raise a concern** (`detect.ts`, `rateLimitHits`). The concern's caveat says a
  shared office address looks the same.
- **`server/dutch-miller/concern-alerts.ts` emails concerns** of medium
  severity and above every 10 minutes, once per concern per 24 hours
  (`dm_concern_alerts`, claimed by one conditional upsert so overlapping runs
  send once). Recipients are `SECURITY_ALERT_EMAILS` (comma or semicolon list),
  else the pinned account administrators. A run that cannot send because mail
  is not configured does NOT claim the concern, so configuring mail later still
  alerts. The message says the concern is not a finding and nothing was
  blocked. Its link to the Security page needs `PUBLIC_ORIGIN`.
- Tests: `scripts/test-hardening.ts`. The HTTP pass was run by hand against
  the built server.

**Not done, deliberately:** Cloudflare and Turnstile (the owner is setting up
the account); the lockout abuse where anyone can lock a vendor's address by
sending eight wrong passwords or reset requests for it (they count toward
the lockout, as link requests always did; it clears itself after 15 minutes);
Entra sign-in logs and the hosting firewall are still not connected to the
Security page. `test-vehicles.ts` fails one check ("marked as cache rather than
catalogue") with or without this change; vPIC is blocked in this container.

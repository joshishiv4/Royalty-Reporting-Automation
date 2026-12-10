# 048 — Which students on the roster are holding an email up

**Status:** active · **Priority:** high · **Depends on:** 047

## The problem

`/admin` lists every SDC student and says which have no parent recorded: 131 of
218 on 10 Dec 2026. It cannot say which of those 131 matters today.

Measured the same day: **7 of them were holding 12 attended lessons** that
cannot be emailed until somebody maps a parent. The other 124 are children
nobody has taught yet. The page gives both groups identical weight, so the seven
are invisible in a list of a hundred and thirty-one.

Task 047 put those 12 lessons on the approvals page. This puts the same fact on
the page where the mapping is actually done.

## What it does

- A third tile beside *218 SDC students* and *131 still need attention*:
  **7 are holding up 12 lessons**, amber, drawn only when there are some.
- A fourth view, **Lessons waiting**, beside *Needs attention* — the subset of
  it that is urgent.
- On the row, under "No parent recorded": **3 lessons waiting · since 6 Dec**.
- Those students sorted first inside the roster, most lessons first: one mapping
  releases every lesson of that student's at once.

## How

Migration `0090` replaces three functions. `app.signoff_roster_rows` counts the
student's `skipped` / `no-parent` lessons in the query it already runs;
`signoff_admin_roster` carries the count and learns a `waiting` filter;
`signoff_admin_roster_counts` carries the two totals.

**In SQL, not over HTTP.** `lesson_signoff` is in `public`, in this database,
beside the mirror the roster already joins. The portal's other route to this
fact — asking the royalty service, as the approvals page does — resolves a
mapping per student over the network and takes 3-6 seconds; the roster would
inherit all of it to draw one badge.

**The count is zero for a student who is ready**, whatever `skip_reason` says —
57 of the 64 students holding one that day had been mapped since. The gate lives
inside `signoff_roster_rows`, so every caller reads the same gated number.

## Acceptance criteria

- [ ] The tile, the tab and the row badge show 7 students / 12 lessons against
      the real roster.
- [ ] A student mapped since their lesson was skipped shows no badge and is not
      in the waiting view, though `skip_reason` still says `no-parent`.
- [ ] The waiting view pages on its own count, not on the attention count.
- [ ] A portal deployed ahead of 0090 draws no tile, no tab and no badge — and
      does not read the absence as "nothing is waiting".
- [ ] The two screens agree: the students here are the students on the
      approvals page.
- [ ] Both repositories: tests, typecheck and build pass.

## Open

- **0090 has not been applied anywhere.** No database connection is available
  from this session - `.env` carries a Supabase service-role key, not a
  Postgres URL - so the SQL is unrun. It must be applied before any of this is
  visible.
- **0089 is recorded as never applied either.** 0090 sits on top of it and
  replaces functions 0089 also replaced, so the order matters: 0089 first.

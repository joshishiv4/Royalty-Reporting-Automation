# Progress: Show the lessons nobody can be sent

## Checklist

- [x] Measure the set before designing for it — 115 lessons, 64 students, 1–9 Dec.
- [x] Establish why they are invisible, from the code rather than from memory:
      `skipped`/`no-parent` written at `lesson-signoff.ts:705`, queue reads
      `status=eq.pending` at `lesson-signoff-approval.ts:250`.
- [x] Confirm the list is self-clearing before promising it is — the upsert
      re-evaluates any row that is not `sent` or `signed`.
- [x] Price the one-off manual send and reject it with reasons, not a shrug.
- [x] Service: `awaitingMapping`, typed `ReminderRow` (no `approved_at` in the
      column list), `lesson_date_iso` sliced rather than parsed.
- [x] Route: `unmapped` + `unmapped_count`, additive.
- [x] Portal: the client read, the pure grouping module, the section, the page.
- [x] Tests — 8 service, 1 route, 18 portal grouping, 3 portal client.
- [x] Mutation-test every guarantee. Ten mutations, ten red, all restored.
- [x] Docs: ARCHITECTURE (the module row and the route row), STATUS (+ date).
- [ ] See it on the deployed portal against the real 115 rows.

- [x] **Looked at it on the real data, and it was wrong.** The first build
      trusted `skip_reason`; William O'Brien showed as unmapped while the roster
      read Ready. Measured: 57 of 64 students already mapped, 103 lessons of
      115. Reworked to resolve live, per student, and to count the remainder.
- [x] Five more mutations on the live resolution, all red, all restored.
- [x] **The live resolution was too slow to use** — 18-20s against an 8s
      timeout, so the page read "the royalty service did not answer". Lookups
      batched 24 wide (width chosen from a measurement, not taste) and the
      portal's queue read given its own 20s budget. Now 3-6s.
- [x] Three more mutations on the batching — a mis-sliced batch hands one
      student another's answer, which is silent. All red, all restored.

- [x] Shown to the user: the already-mapped count was cut, and the section
      restyled — a student-count badge beside the heading, amber lesson pills
      matching the roster's "No parent recorded", dates under the name, and the
      remedy drawn as a button rather than a bare link.

## Last step

Built in both repositories (10 Dec 2026). `npm run verify` passes in each.

**Two things were only caught by looking.** The first was a test that could
not fail; the second was the feature itself being 89% wrong, which no test
would ever have found because every fixture agreed with the stored column.

**One test could not fail and was rewritten.** The ordering case named its
students "Five Lessons" and "One Lesson" — alphabetical order and lesson-count
order agreed, so deleting the count sort left it green. The mutation run is what
caught it; the names now oppose the counts ("Zoe Three" before "Ada One").

## The page, made readable (10 Dec 2026)

Shown to the user against the real 115 rows through a local stand-in, and
reworked on what they said: the "a further 103 lessons" line taken out, FI and
teacher columns added where a row had a hand's width of empty table, and then
the page as a whole.

- **How long each row has waited**, on both lists. Counted from `as_of` — today
  in the STUDIO's timezone, computed by `studioToday` and sent with the payload
  — because the portal renders on a UTC server five hours ahead of the studio
  and its own clock is already tomorrow for the last five hours of each day.
- **Two counts above both tables**, so "what is waiting" is answered before
  either list is read. The blocked count was previously below the fold.
- **A heading and a count on the queue**, which had neither, so the two halves
  read as equals rather than as a page and a footnote.
- **The testing banner made quiet**, and the duplicated recipient address fixed
  — the name line fell back to the address and the line beneath repeated it,
  which was all four queue rows that day.

**Twelve mutations, two survived, both the test's fault.** A plain date read
through a local `Date` is wrong only where an offset or a daylight-saving
change intervenes, so on this machine (Asia/Calcutta) the broken version agreed
every time. Both tests now pin a zone — `America/New_York` for the service's
slice, and four zones including `Pacific/Auckland` for the portal's day count,
where local arithmetic reads 25 Sep to 5 Oct 2026 as nine days and it is ten.

## Blockers

- Two repositories, so this cannot land as one commit.
- Nothing has been seen against real data — the 115 rows are in the dev
  database, and this has only been exercised against fixtures.

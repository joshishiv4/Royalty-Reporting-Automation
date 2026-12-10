# 048 — progress

## 10 Dec 2026 — built, not yet applied

Migration `0090` written; portal built against it, degrading to nothing when the
columns are absent.

**Expected numbers, computed from the same data by another route** (the service's
`awaitingMapping` plus a direct read of `lesson_signoff`): `lesson_signoff` holds
115 skipped/no-parent lessons across 64 students; after the ready-gate, **7
students and 12 lessons** - Michael Guggino 3 (since 6 Dec), Anthony Priciandaro
3 (6 Dec), Karlvin Sonny 2 (8 Dec), then Uzair Zaman, Laurie Maitland, Anthony
Poole and Jason Germain with one each. The tile should read 7 and 12.

**Four mutations, four red**: `heldCount` trusting whatever arrives (PostgREST
sends bigint as a string); `hasWaiting` asking "> 0" instead of "is the field
there", which is what tells a studio with nothing waiting apart from a portal
running ahead of its migration; the waiting view paging on the attention count
it narrows; and the URL forgetting the view.

## Blockers

- **The SQL is unrun.** There is no database connection in this session, so
  `0090` has been written and reasoned about but never executed. Everything
  under "Expected numbers" above is a prediction.
- 0089 is recorded as never applied; it must go first.

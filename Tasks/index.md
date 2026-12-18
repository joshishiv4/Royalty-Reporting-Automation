# Task Index

Auto-maintained registry of all tasks. Reflects YAML frontmatter from each `task.md`.
Sorted by status (done last), then priority, then ID.

| ID  | Title | Status | Priority | Depends on | Path |
|-----|-------|--------|----------|------------|------|
| 037 | WellnessLiving profile notes into app.teacher_note, linked and kept in sync | active | medium | 033 | `active/037-wl-note-into-teacher-note/` |
| 036 | Private notes — optionally tag a student, still visible only to the teacher | active | medium | 033 | `active/036-private-note-student-tag/` |
| 035 | sync_queue retention — prune done rows on a 20-day window | active | high | — | `active/035-sync-queue-retention/` |
| 034 | Course-recommendation quiz — interest questions → a Claude-suggested course | active | high | 033 | `active/034-course-recommendation-quiz/` |
| 033 | Teacher notes — private (personal) and public (to a student), the portal's first write path | active | high | 032 | `active/033-teacher-student-notes/` |
| 025 | Identity hub — identity, student and teacher, maintained by trigger | active | high | — | `active/025-identity-hub/` |
| 028 | Portal auth — email OTP sign-in linked to an identity | active | high | 025 | `active/028-portal-auth-identity-link/` |
| 040 | Lesson sign-off report as a Google Sheet — one tab per month, updated hourly | active | medium | 038 | `active/040-signoff-report-google-sheet/` |
| 041 | WellnessLiving webhook — a sign-off form the moment attendance is marked | backlog | medium | 038 | `backlog/041-wellnessliving-webhook/` |
| 043 | Several relationships per student, with one receiving the sign-off | active | high | 042 | `active/043-several-relations-per-student/` |
| 044 | Admin approval gate — nothing is emailed to a parent until an admin releases it | active | high | 042, 043 | `active/044-signoff-admin-approval-gate/` |
| 045 | Send a sign-off to a chosen address while testing, instead of the parent | active | high | 044 | `active/045-signoff-test-recipient/` |
| 046 | Map a parent who has no WellnessLiving profile — record a typed address in the portal | active | high | 042, 043 | `active/046-signoff-parent-typed-address/` |
| 047 | Show the lessons nobody can be sent — "Waiting on a parent mapping" on the approvals page | active | high | 042, 044 | `active/047-signoff-unmapped-lessons-visible/` |
| 048 | Which students on the roster are holding an email up | active | high | 047 | `active/048-roster-lessons-waiting/` |
| 042 | Send the sign-off form to the parent — student→parent mapping by an admin in the portal | active | high | 038, 040 | `active/042-signoff-parent-email-mapping/` |
| 038 | Jotform lesson sign-off automation — per-lesson parent signature, reminders, Drive, month-end merge | backlog | high | — | `backlog/038-jotform-lesson-signoff-automation/` |
| 039 | Jotform webhook — check and file a signed sign-off within a minute of submission | active | medium | 038 | `active/039-jotform-webhook-instant-filing/` |
| 026 | organization, program and cohort — the context row source | backlog | high | 025 | `backlog/026-organization-program-cohort/` |
| 031 | Session projection — cohort, class_session, attendance_record and their links | backlog | high | 025, 026 | `backlog/031-session-cohort-projection/` |
| 027 | Hub reconciliation — prove the triggers are still working | backlog | high | 025 | `backlog/027-hub-reconciliation-check/` |
| 029 | Read endpoints and dashboard wiring — the four sections that have a source | backlog | high | 026, 028, 031 | `backlog/029-read-endpoints-dashboard-wiring/` |
| 030 | Portal-to-WL identity match — one human, still one row | backlog | medium | 025, 028 | `backlog/030-portal-wl-identity-match/` |
| 032 | Teacher sign-in — the same door, a read-only roster behind it | backlog | high | 028 | `backlog/032-teacher-portal-auth/` |
| 049 | End-of-day sign-off digest — today's lessons, and whether each parent's form was sent | backlog | high | 038 | `backlog/049-signoff-daily-digest/` |
| 008 | Live-verification checklist for behaviour only mocks can prove today | backlog | high | — | `backlog/008-live-verification-checklist/` |
| 017 | P5.1 — request the client report and wait for it to finish | backlog | high | — | `backlog/017-client-report-request/` |
| 018 | P5.2 — read the client report page by page | backlog | high | 017 | `backlog/018-client-report-paged-read/` |
| 019 | P5.3 — save clients into person without duplicates | backlog | high | 018 | `backlog/019-save-clients-dedup/` |
| 016 | sync_job_state — per-job progress and the clean-completion watermark | done | high | 012 | `done/016-sync-job-state-progress/` |
| 020 | P5.6 — pull service, category and location details | done | medium | — | `done/020-service-location-detail/` |
| 001 | Bound the in-process retry ladder by attempts, not by delay source | done | critical | — | `done/001-bound-retry-ladder-attempts/` |
| 004 | Give a request a total deadline derived from the pass budget | done | medium | 001 | `done/004-request-deadline-from-budget/` |
| 002 | Classify body-read failures as transient | done | high | — | `done/002-classify-body-read-failures/` |
| 003 | Handle WlAuthError inside the request retry loop | done | high | — | `done/003-handle-auth-error-in-request-loop/` |
| 007 | Apply the health-views/RLS migration to the live DB and run its isolation proof | done | high | — | `done/007-apply-and-prove-health-views-rls/` |
| 005 | Stop the sync route echoing raw error messages, and keep step errors | done | medium | — | `done/005-redact-route-error-messages/` |
| 006 | Settle and document what the retry ladders actually promise | done | medium | — | `done/006-settle-retry-ladder-promises/` |
| 013 | Supabase write client — PostgREST upsert/insert over fetch | done | high | — | `done/013-supabase-write-client/` |
| 010 | M03a — writer and raw_link (staff→person slice) | done | high | 013 | `done/010-m03a-writer-raw-link/` |
| 011 | M03b — the durable sync_queue claim, requeue and dead-letter loop | done | high | 010 | `done/011-m03b-queue-loop/` |
| 012 | M03c — resume cursor, sync_run accounting, and route wiring | done | high | 011 | `done/012-m03c-resume-and-route/` |
| 014 | M03a-purchases — purchase + purchase_item writer (money null) | done | high | 010 | `done/014-m03a-purchases-writer/` |
| 015 | Purchase receipt enrichment — money and the payment breakdown | done | high | 014 | `done/015-purchase-receipt-money/` |
| 021 | Purchase recipient — uid_recipient from the element endpoint | done | high | 014, 015 | `done/021-purchase-recipient/` |
| 022 | P6.1 — pull each client's profile details | done | high | 010 | `done/022-client-profile-enrichment/` |
| 023 | P6.2 — membership and refund detail on the purchase item | done | high | 014, 021 | `done/023-purchase-membership-detail/` |
| 024 | P6.3 — keep the original response, and measure what it costs | done | medium | 010, 015, 022, 023 | `done/024-raw-payload-retention/` |
| 009 | M03 sync engine — writer + durable queue (umbrella) | done | high | — | `done/009-m03-sync-engine-writer/` |

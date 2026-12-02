-- =============================================================================
-- student_parent isolation proof (0075) - only an admin reads a parent's address
--
-- RUNS INSIDE A TRANSACTION AND ROLLS BACK. It creates two people, an identity
-- for each of a student, a teacher and an admin, and one mapping - then signs in
-- as each in turn. Nothing survives.
--
-- WHY IT CREATES ROWS RATHER THAN ASSERTING ON REAL ONES. The same argument as
-- portal_auth_isolation.sql: a policy returning zero rows passes "a teacher
-- cannot read parent addresses" for the wrong reason if there were no rows to
-- read. The mapping has to exist for the zero to mean anything.
--
-- WHY THIS TABLE GETS ITS OWN PROOF. app.student_parent holds a client's name
-- and email beside a minor's. Everything else in `app` is a student's own
-- coursework; this is the one table where a leak reaches a third party who never
-- used the portal.
--
-- HOW THE USER IS FAKED. auth.uid() reads the `sub` claim out of
-- request.jwt.claims. Setting that GUC and switching to `authenticated` is what
-- PostgREST does per request, so the policies run as the portal will run them.
--
-- THIS TEST CAN FAIL - that is the point. Measured by mutation:
--
--     drop policy student_parent_admin_select on app.student_parent;
--
-- turns D1 red ("admin sees 1 mapping") and leaves A1/B1/C1 green, because those
-- assert zero and dropping a policy only ever removes rows. The sharper mutation
-- is the one that matters:
--
--     create policy tmp_open on app.student_parent for select using (true);
--
-- turns A1, B1 AND C1 red at once - a student, a teacher and an anonymous caller
-- all reading a parent's email address. If that mutation does not turn all three
-- red, this file is not testing what it claims.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- Fixtures. Two WL people and three portal identities.
-- -----------------------------------------------------------------------------
insert into public.person (uid, k_business, first_name, last_name, email)
values ('zz-test-student', 'test-biz', 'Testy', 'Student', 'student@example.test'),
       ('zz-test-parent',  'test-biz', 'Testy', 'Parent',  'parent@example.test');

insert into app.student (id) values ('11111111-1111-1111-1111-111111111111');
insert into app.teacher (id) values ('22222222-2222-2222-2222-222222222222');

insert into app.identity (id, uid, auth_user_id, student_id, is_admin)
values ('aaaaaaaa-0000-0000-0000-000000000001', 'zz-test-student',
        'aaaaaaaa-1111-1111-1111-111111111111',
        '11111111-1111-1111-1111-111111111111', false);

insert into app.identity (id, auth_user_id, teacher_id, is_admin)
values ('aaaaaaaa-0000-0000-0000-000000000002',
        'bbbbbbbb-1111-1111-1111-111111111111',
        '22222222-2222-2222-2222-222222222222', false);

insert into app.identity (id, auth_user_id, is_admin)
values ('aaaaaaaa-0000-0000-0000-000000000003',
        'cccccccc-1111-1111-1111-111111111111', true);

insert into app.student_parent (uid, parent_uid, relationship_type, mapped_by)
values ('zz-test-student', 'zz-test-parent', 'parent',
        'aaaaaaaa-0000-0000-0000-000000000003');

-- -----------------------------------------------------------------------------
-- A. The student the mapping is ABOUT reads nothing.
--
-- This is the case most likely to be got wrong, because every other policy in
-- `app` is built on "you may read your own row". Here the student's own row is
-- the one thing they must not have: it carries their parent's address, and a
-- student does not need their parent's contact details from us.
-- -----------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub": "aaaaaaaa-1111-1111-1111-111111111111"}';

select 'A1 student sees 0 mappings' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent;

-- -----------------------------------------------------------------------------
-- B. A teacher reads nothing - including for a student they teach.
-- -----------------------------------------------------------------------------
set local request.jwt.claims = '{"sub": "bbbbbbbb-1111-1111-1111-111111111111"}';

select 'B1 teacher sees 0 mappings' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent;

-- -----------------------------------------------------------------------------
-- C. An anonymous caller reads nothing.
-- -----------------------------------------------------------------------------
set local role anon;
set local request.jwt.claims = '';

select 'C1 anon sees 0 mappings' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent;

-- -----------------------------------------------------------------------------
-- D. The admin reads it. Without this the file passes by having no readable
--    rows at all, which is the failure mode described in the header.
-- -----------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub": "cccccccc-1111-1111-1111-111111111111"}';

select 'D1 admin sees 1 mapping' as check,
       count(*) as actual, 1 as expected,
       count(*) = 1 as pass
  from app.student_parent;

select 'D2 admin is recognised' as check,
       app.current_is_admin()::text as actual, 'true' as expected,
       app.current_is_admin() as pass;

-- -----------------------------------------------------------------------------
-- E. A teacher is not an admin. The capability is what gates the table, so a
--    false here and a zero in B1 are two statements of the same guarantee - and
--    if they ever disagree, the policy is reading something other than this.
-- -----------------------------------------------------------------------------
set local request.jwt.claims = '{"sub": "bbbbbbbb-1111-1111-1111-111111111111"}';

select 'E1 teacher is not admin' as check,
       app.current_is_admin()::text as actual, 'false' as expected,
       not app.current_is_admin() as pass;

-- -----------------------------------------------------------------------------
-- F. The signer rule, asserted here as well as in 0075's trailing check,
--    because this file is what someone runs after changing it.
-- -----------------------------------------------------------------------------
reset role;

select 'F1 parent and guardian sign' as check,
       (app.signoff_can_sign('parent') and app.signoff_can_sign('guardian')) as pass;

select 'F2 dependants never sign' as check,
       (not app.signoff_can_sign('child')
        and not app.signoff_can_sign('dependent')
        and not app.signoff_can_sign('care_receiver')) as pass;

-- -----------------------------------------------------------------------------
-- G. The GRANTS, not just the policies.
--
-- ADDED AFTER THIS FILE PASSED WHILE THE PAGE COULD NOT SAVE (2 Dec 2026).
-- Sections A-F all exercise the table through `authenticated` and all of them
-- assert on ROWS. A missing GRANT does not change which rows come back - it
-- refuses the statement before any policy is consulted - so every one of them
-- stayed green while an administrator could not record a parent.
--
-- Two different permissions, and this file only ever tested one:
--   GRANT  may this role touch the table at all?
--   POLICY which rows, once it may?
-- -----------------------------------------------------------------------------
reset role;

select 'G1 authenticated may select' as check,
       has_table_privilege('authenticated', 'app.student_parent', 'select') as pass;

select 'G2 authenticated may insert' as check,
       has_table_privilege('authenticated', 'app.student_parent', 'insert') as pass;

select 'G3 authenticated may update' as check,
       has_table_privilege('authenticated', 'app.student_parent', 'update') as pass;

select 'G4 authenticated may delete' as check,
       has_table_privilege('authenticated', 'app.student_parent', 'delete') as pass;

-- And the grant must not have arrived WITHOUT the policies, which would be the
-- opposite mistake: every signed-in student reading every parent’s address.
select 'G5 RLS still on, four policies' as check,
       (select relrowsecurity from pg_class where oid = 'app.student_parent'::regclass)
       and (select count(*) from pg_policies
             where schemaname = 'app' and tablename = 'student_parent') = 4 as pass;

rollback;

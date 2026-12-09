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
-- EXTENDED BY 0089 (task 046). A typed-address mapping - a parent with no WL
-- client profile - is the one row that carries a name and an address of its own
-- rather than resolving both from `public.person`, so it is the row whose leak
-- costs the most and the row most likely to be forgotten by a policy written
-- with the WL case in mind. Sections A-D therefore assert over BOTH kinds, and
-- section H proves the typed name reaches the greeting and cannot sit beside a
-- parent_uid.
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
-- turns D1 red ("admin sees all 4 fixtures") and leaves A1/B1/C1 green, because those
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

-- A SECOND RELATIONSHIP FOR THE SAME STUDENT, TYPED (0089). Not the recipient:
-- the WL parent above already holds the flag and 0083's trigger never moves one.
insert into app.student_parent
       (uid, parent_email, parent_first_name, parent_last_name, relationship_type, mapped_by)
values ('zz-test-student', 'typed@example.test', 'Typed', 'Guardian', 'guardian',
        'aaaaaaaa-0000-0000-0000-000000000003');

-- A SECOND STUDENT WHOSE ONLY PARENT IS TYPED, so the typed row is the one that
-- receives and the greeting has nowhere else to get a name from. Two mappings:
-- one named, one not, because NULL and '' are the two ways a name can be absent
-- and 0089 exists partly to stop the second reaching the portal.
insert into public.person (uid, k_business, first_name, last_name, email)
values ('zz-test-student-2', 'test-biz', 'Testy', 'Student2', 'student2@example.test');

insert into app.student_parent
       (uid, parent_email, parent_first_name, parent_last_name, relationship_type, mapped_by)
values ('zz-test-student-2', 'typed2@example.test', 'Tara', 'Deegan', 'parent',
        'aaaaaaaa-0000-0000-0000-000000000003');

insert into app.student_parent
       (uid, parent_email, relationship_type, mapped_by)
values ('zz-test-student-2', 'nameless@example.test', 'guardian',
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

select 'A2 student sees 0 typed addresses' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent
 where parent_uid is null;

-- -----------------------------------------------------------------------------
-- B. A teacher reads nothing - including for a student they teach.
-- -----------------------------------------------------------------------------
set local request.jwt.claims = '{"sub": "bbbbbbbb-1111-1111-1111-111111111111"}';

select 'B1 teacher sees 0 mappings' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent;

select 'B2 teacher sees 0 typed addresses' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent
 where parent_uid is null;

-- -----------------------------------------------------------------------------
-- C. An anonymous caller reads nothing.
-- -----------------------------------------------------------------------------
set local role anon;
set local request.jwt.claims = '';

select 'C1 anon sees 0 mappings' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent;

select 'C2 anon sees 0 typed addresses' as check,
       count(*) as actual, 0 as expected,
       count(*) = 0 as pass
  from app.student_parent
 where parent_uid is null;

-- -----------------------------------------------------------------------------
-- D. The admin reads it. Without this the file passes by having no readable
--    rows at all, which is the failure mode described in the header.
-- -----------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub": "cccccccc-1111-1111-1111-111111111111"}';

-- COUNTED OVER THIS FILE'S OWN FIXTURES, NOT THE WHOLE TABLE.
--
-- THIS WAS WRONG UNTIL 9 DEC 2026 and would have failed on any database with
-- real mappings in it. The assertion was `count(*) = 1` over all of
-- app.student_parent, which is only true where the studio has recorded nothing -
-- an empty dev database. Run against a live one it goes red while proving
-- nothing, which is the worst kind of red: it trains whoever ran it to ignore
-- the file.
--
-- The zeroes in A-C are still over the WHOLE table, and must stay that way: a
-- student must read none of ANYBODY's mapping, not merely none of these four.
-- The asymmetry is the point - "reads nothing" is a claim about everything,
-- "reads them all" only needs rows we put there.
select 'D1 admin sees all 4 fixtures' as check,
       count(*) as actual, 4 as expected,
       count(*) = 4 as pass
  from app.student_parent
 where uid in ('zz-test-student', 'zz-test-student-2');

-- SPLIT BY KIND, so a policy that happened to cover only WL-identified parents
-- could not pass D1 on the strength of the others.
select 'D3 admin sees the 3 typed fixtures' as check,
       count(*) as actual, 3 as expected,
       count(*) = 3 as pass
  from app.student_parent
 where uid in ('zz-test-student', 'zz-test-student-2')
   and parent_uid is null;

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

-- -----------------------------------------------------------------------------
-- H. The typed parent's own name (0089, task 046).
--
-- WHY HERE AND NOT ONLY IN THE MIGRATION. 0089's trailing guards run once, on
-- the day it is applied, and cannot exercise the resolution against data - there
-- are no typed mappings on that day by construction. This file creates them.
-- -----------------------------------------------------------------------------
set local role authenticated;
set local request.jwt.claims = '{"sub": "cccccccc-1111-1111-1111-111111111111"}';

-- The panel's list shows the typed name, where before 0089 it had none to show.
select 'H1 typed name reaches the panel' as check,
       coalesce(r.parent_name, '(null)') as actual, 'Tara Deegan' as expected,
       r.parent_name = 'Tara Deegan' as pass
  from public.signoff_student_relations('zz-test-student-2') r
 where r.parent_email = 'typed2@example.test';

-- AND A NAMELESS ONE IS NULL, NOT ''. The concatenation these functions build
-- the name with returns the empty string for a row with neither part, which the
-- portal rendered as a blank where it meant "nobody told us".
select 'H2 a nameless typed parent is NULL' as check,
       coalesce(r.parent_name, '(null)') as actual, '(null)' as expected,
       r.parent_name is null as pass
  from public.signoff_student_relations('zz-test-student-2') r
 where r.parent_email = 'nameless@example.test';

-- The greeting. This is what the studio asked for: a typed parent greeted by
-- name instead of "Hello,".
reset role;

select 'H3 the greeting uses the typed first name' as check,
       coalesce(public.signoff_parent_recipient('zz-test-student-2') ->> 'parent_first_name', '(null)') as actual,
       'Tara' as expected,
       public.signoff_parent_recipient('zz-test-student-2') ->> 'parent_first_name' = 'Tara' as pass;

-- AND THE PERSON ROW STILL WINS where WL has the parent, which is the half of
-- 0088 this must not have broken.
select 'H4 a WL parent''s name still comes from person' as check,
       coalesce(public.signoff_parent_recipient('zz-test-student') ->> 'parent_first_name', '(null)') as actual,
       'Testy' as expected,
       public.signoff_parent_recipient('zz-test-student') ->> 'parent_first_name' = 'Testy' as pass;

-- THE BOUNDARY. A name may not sit beside a parent_uid - that is the row where
-- 0088's reasoning holds and a stored name would be the stale second copy it
-- refused. Asserted by trying it: the constraint is the only thing that can
-- refuse this, since nothing in the portal would ever send it.
do $
begin
  insert into app.student_parent
         (uid, parent_uid, parent_first_name, relationship_type, mapped_by)
  values ('zz-test-student-2', 'zz-test-parent', 'Stale', 'parent',
          'aaaaaaaa-0000-0000-0000-000000000003');
  raise exception 'H5 FAILED: a name was accepted beside parent_uid';
exception
  when check_violation then
    raise notice 'H5 pass: a name beside parent_uid is refused';
end
$;

rollback;

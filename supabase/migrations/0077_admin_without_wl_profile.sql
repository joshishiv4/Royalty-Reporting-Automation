-- =============================================================================
-- 0077  An administrator who has no WellnessLiving profile
-- =============================================================================
--
-- THE GAP. 0075 made `is_admin` a capability on an identity, and every identity
-- in this database is created by 0040's projection from a `person` row - which
-- is to say, from WellnessLiving. So an administrator had to be a WL client or
-- WL staff before they could be an administrator here. The studio's own answer,
-- 2 Dec 2026: being in WellnessLiving is not compulsory for the person who
-- administers the studio. A bookkeeper or an office manager need not be either.
--
-- THE SCHEMA ALREADY ALLOWED THIS; NOTHING COULD REACH IT. 0039 made
-- `identity.uid` nullable on purpose and indexed it PARTIALLY - "many
-- portal-native rows can coexist with no uid" - but no code path has ever
-- created one, and one could not sign in if it had: `app.identity_for_email()`
-- matches an address against `app.student.email` or `app.teacher.email`, and an
-- identity with neither role carries an address nowhere at all.
--
-- THE REJECTED WORKAROUND, recorded because it works and should not be used. A
-- WL-less admin CAN be given an `app.teacher` row with their email and a NULL
-- uid, today, by hand. It signs in. It is also a lie in the data: 0039 states
-- that "a teacher is a person WL marks with the staff profile type", the
-- bookkeeper would land on `/teacher` with an empty roster, and they would be
-- counted wherever teachers are counted. A lie in the data is the hardest kind
-- to find later, so this migration makes the honest case possible instead.
--
-- WHY THE ADDRESS GOES ON `identity` AND NOT ON A NEW `app.admin` TABLE. A role
-- table is how student and teacher work, and it is right for them: each carries
-- a name, contact details and rows that hang off it. An admin carries one fact -
-- an address to sign in with - and 0075 already settled that admin is a
-- CAPABILITY rather than a role. A table would re-open that question, and
-- `identity_one_role_check` would then have a third thing to be exclusive with.
--
-- Depends on 0039, 0054, 0055 and 0075. Safe to re-run.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The address, and a name to show beside it.
--
-- `admin_name` IS NOT DECORATION. `student_parent.mapped_by` (0075) points at an
-- identity, and the portal shows who recorded a mapping. A student or teacher
-- identity has a name on its role row; an identity with neither has a name
-- nowhere, so an audit trail would read "recorded by (nothing)" for exactly the
-- people this migration exists to create. Nullable, because the email is a
-- usable fallback and refusing the insert over a display name would be worse.
-- -----------------------------------------------------------------------------
alter table app.identity
  add column if not exists admin_email text,
  add column if not exists admin_name  text;

comment on column app.identity.admin_email is
  'The address a studio administrator signs in with when they have NO student '
  'and NO teacher row to carry one - that is, when they are not in '
  'WellnessLiving at all. Null for everybody else, including admins who do have '
  'a role: theirs is already on their role row, and a second copy would be a '
  'second thing to keep current.';

comment on column app.identity.admin_name is
  'What to show beside that address - in student_parent.mapped_by, mainly. An '
  'identity with no role has a name nowhere else. Nullable; the portal falls '
  'back to the address.';

-- -----------------------------------------------------------------------------
-- 2. An address that grants nothing is a trap.
--
-- Without this, `admin_email` can be set on an ordinary identity, where it does
-- precisely one thing: lets that address sign in as that person. It would look
-- like a note and behave like a credential. Stated as a constraint so it cannot
-- be left to whoever writes the next UPDATE.
-- -----------------------------------------------------------------------------
alter table app.identity
  drop constraint if exists identity_admin_email_needs_admin;

alter table app.identity
  add constraint identity_admin_email_needs_admin
  check (admin_email is null or is_admin);

-- -----------------------------------------------------------------------------
-- 3. Uniqueness, enforced here rather than discovered at the sign-in form.
--
-- `identity_for_email()` answers NULL when SEVERAL rows match, and the sign-in
-- form answers 202 either way - that uniform reply is deliberate (0054), and it
-- means a duplicated address does not fail loudly, it fails silently FOR BOTH
-- PEOPLE. Refusing the second write is the only moment anybody finds out.
--
-- Case- and space-insensitive, because that is how the match is done.
-- -----------------------------------------------------------------------------
create unique index if not exists identity_admin_email_key
  on app.identity (lower(btrim(admin_email)))
  where admin_email is not null;

-- -----------------------------------------------------------------------------
-- 4. The matching rule, widened a third time.
--
-- 0054 moved this rule into one function precisely so it could be widened in one
-- place: `link_signed_in_identity()` calls it, so sending a code and linking the
-- account at verification both change here, together. Two copies would drift,
-- and the drift would mail codes to people the verify step then refuses.
--
-- THE `count(*) = 1` RULE IS UNTOUCHED, and it is what makes this safe. An
-- address that is a student's AND an admin's still matches twice and still
-- returns NULL - a refusal. That is the right direction: an ambiguous address
-- must never resolve to whichever row happens to sort first, least of all when
-- one of the candidates holds a capability.
--
-- A NULL `admin_email` cannot match: the comparison is NULL and the row is not
-- counted - the same treatment 0055 gives a teacher with no email, and 0054 the
-- 17 emailless students.
-- -----------------------------------------------------------------------------
create or replace function app.identity_for_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select case when count(*) = 1 then (array_agg(i.id))[1] end
  from app.identity i
  left join app.student s on s.id = i.student_id
  left join app.teacher t on t.id = i.teacher_id
  where lower(trim(s.email)) = lower(trim(p_email))
     or lower(trim(t.email)) = lower(trim(p_email))
     or lower(trim(i.admin_email)) = lower(trim(p_email));
$$;

comment on function app.identity_for_email(text) is
  'The single identity whose student row, teacher row OR admin address carries '
  'this address, or NULL when zero or several do. NULL is an answer, not an '
  'error - the caller must treat "no such address" and "ambiguous address" '
  'identically. Widened to the teacher role by 0055 and to WellnessLiving-less '
  'administrators by 0077; 0054''s contract is otherwise unchanged. '
  'service_role only: this answers whether an address is on the roll, which is '
  'what the sign-in form''s uniform reply exists to withhold.';

-- Re-stated rather than assumed, for the reason 0055 gives: `create or replace`
-- keeps the existing grants, but a reader should not have to know that, and a
-- re-run on a database where 0054 never ran would otherwise leave this
-- reachable by `authenticated` - which would hand any signed-in student a
-- membership probe for every address they can think of.
revoke execute on function app.identity_for_email(text) from public;
revoke execute on function app.identity_for_email(text) from authenticated, anon;
grant  execute on function app.identity_for_email(text) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Guards. Each one is a thing that has to be true for a WL-less admin to be
--    able to sign in at all, asserted rather than assumed.
-- -----------------------------------------------------------------------------
do $$
declare
  v_id    uuid;
  v_found uuid;
begin
  -- The function must still be SECURITY DEFINER with a pinned search_path.
  -- 0053's header calls an unpinned one the trap, and a `create or replace`
  -- that dropped either would be silent.
  if not exists (
    select 1 from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app'
      and p.proname = 'identity_for_email'
      and p.prosecdef
      and coalesce(array_to_string(p.proconfig, ','), '') like '%search_path%'
  ) then
    raise exception '0077: identity_for_email is no longer a pinned SECURITY DEFINER';
  end if;

  -- `authenticated` must not be able to call it. This is the membership probe.
  if has_function_privilege('authenticated', 'app.identity_for_email(text)', 'execute') then
    raise exception '0077: authenticated can execute identity_for_email';
  end if;

  -- An admin with no WellnessLiving profile can be created, and is found by
  -- their address. This is the whole point of the migration, so it is tested
  -- rather than described.
  insert into app.identity (uid, is_admin, admin_email, admin_name)
  values (null, true, '0077-probe@example.invalid', '0077 Probe')
  returning id into v_id;

  v_found := app.identity_for_email('  0077-PROBE@Example.Invalid  ');
  if v_found is distinct from v_id then
    raise exception '0077: a WL-less admin was not found by their address (case/space folding)';
  end if;

  -- A second identity cannot take the same address. Without this the pair of
  -- them silently stop being able to sign in.
  begin
    insert into app.identity (uid, is_admin, admin_email)
    values (null, true, '0077-PROBE@example.invalid');
    raise exception '0077: a duplicate admin address was accepted';
  exception
    when unique_violation then null;  -- what must happen
  end;

  -- An address on a non-admin row would be a credential wearing a note's
  -- clothing.
  begin
    insert into app.identity (uid, is_admin, admin_email)
    values (null, false, '0077-other@example.invalid');
    raise exception '0077: admin_email was accepted on a non-admin identity';
  exception
    when check_violation then null;   -- what must happen
  end;

  delete from app.identity where id = v_id;
end
$$;

-- =============================================================================
-- 0075  student_parent, the admin capability, and who may sign a sign-off
-- =============================================================================
--
-- WHY THIS EXISTS. Task 038 shipped the lesson sign-off with ONE recipient -
-- `SIGNOFF_TO`, the studio admin - who then forwards every Jotform link to the
-- parent by hand. That forwarding is the last manual step in an otherwise
-- automated flow. Task 042 removes it by sending each form to the parent.
--
-- WHY THE MAPPING IS STORED AT ALL, RATHER THAN SYNCED. WellnessLiving has no
-- relationships API. WL Support (George), Nov 2026: the profile's Relationships
-- section is UI-only; no endpoint returns it and no credential level unlocks it.
-- Seven candidate paths were probed and every one 404s - see WL-API-NOTES,
-- "Client groups, visit status, relationships and webhooks". So the student ->
-- parent link cannot be read from WL and must be recorded by a human who can see
-- it in the back office.
--
-- WHY A uid AND NOT AN EMAIL ADDRESS. Measured 2 Dec 2026: a parent shown in
-- WL's Relationships section is THEMSELF a WL client, with their own uid,
-- profile and email. Student Ryan Deegan (uid 32277096) shows "Parent(s) of
-- Ryan -> Tara Deegan"; Tara is uid 57584618, and both rows were already in
-- public.person with a non-null email. So this table points at the parent's
-- person row and the address is read from it. An address typed into the portal
-- would be a second copy of a value WL owns, and it would go stale silently the
-- first time a parent changes it in WL. `parent_email` exists only for a parent
-- who has no WL client profile at all - a relationship WL itself cannot show.
--
-- ONE ROW PER STUDENT, AND THAT IS THE POINT. A student may have two parents in
-- WL. A sign-off has one recipient. The primary key on `uid` forces the studio
-- to choose which parent signs rather than letting this code guess - the same
-- decision `chooseFi` already makes for a student in two FI groups, where two
-- candidates hold the lesson instead of picking one.
--
-- SUPERSEDED BY 0083, AND THE ABOVE IS LEFT STANDING BECAUSE IT WAS HALF RIGHT.
-- The reasoning held for THE RECIPIENT and failed for THE RECORD: with one row
-- possible, recording the father deleted the mother. 0083 re-keys this table on
-- a surrogate `id` and moves the guarantee to a partial unique index on
-- (uid) where is_recipient - "at most one may receive, and only an eligible
-- one", which a primary key could not say. Read this file as the shape the
-- table had on 2 Dec 2026, not as the shape it has now.
--
-- WHICH SCHEMA, AND WHY `app`. This is portal-owned data: written by an admin
-- through the portal, protected by portal RLS, never touched by the sync's
-- writers. That is precisely the population migration 0047 moved out of public.
-- The sync still needs to READ it, and its PostgREST client addresses `public`
-- only - so the read is exposed as public.signoff_parent_recipient() below rather than
-- by teaching the shared client about schemas for the sake of one table.
--
-- Safe to re-run.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The admin capability.
--
-- A CAPABILITY, NOT A THIRD ROLE, AND THE REASON IS 0039's OWN CONSTRAINT.
-- `identity_one_role_check` makes student_id and teacher_id mutually exclusive:
-- "a teacher is a person WL marks with the staff profile type and EVERYONE ELSE
-- is a student. Those are exclusive, so holding both roles is a bug rather than
-- a case." The studio admin is staff, so they already hold the teacher role. A
-- third EXCLUSIVE role would force a choice between administering the studio and
-- teaching in it. A boolean composes with the existing role and leaves 0039's
-- decision untouched.
--
-- SAFE AGAINST THE PROJECTION. 0040's trigger upserts identity naming
-- (uid, k_staff, k_business, ghl_contact_id, synced_at) and its DO UPDATE SET
-- lists only those - checked before adding this column. A sync pass therefore
-- cannot reset an admin flag, and a new identity row simply takes the default.
-- -----------------------------------------------------------------------------
alter table app.identity
  add column if not exists is_admin boolean not null default false;

comment on column app.identity.is_admin is
  'Studio administrator. A CAPABILITY, not a role: it composes with student_id / '
  'teacher_id rather than competing with them, because identity_one_role_check '
  '(0039) makes those two exclusive and the admin is normally also a teacher. '
  'Granted by hand; nothing in the sync or the projection writes it.';

-- -----------------------------------------------------------------------------
-- 2. Who may sign.
--
-- WL's Add Relationship dialog offers exactly ten types, read in full from the
-- dropdown on 2 Dec 2026: Parent, Guardian, Spouse, Sibling, Child, Dependent,
-- Friend, Caregiver, Care receiver, Other.
--
-- THREE OF THEM POINT THE WRONG WAY. WL names the same link from both ends - the
-- student's profile says "Parent(s) of Ryan", the parent's says "Children of
-- Tara". Read from the student's side, `child`, `dependent` and `care_receiver`
-- all describe someone who depends on the STUDENT. Emailing a student's lesson
-- details to their own child or dependant is a privacy incident, not a
-- misconfiguration. Note how close `care_receiver` sits to `caregiver` in that
-- dropdown while meaning its exact opposite: this is a mistake the schema should
-- make impossible, not one a convention should discourage.
--
-- WHY THIS IS A FUNCTION IN THE DATABASE RATHER THAN A CONSTANT IN THE SYNC.
-- TWO repositories need this answer. The sync needs it to decide whether to
-- send; the portal (a different repo) needs it to tell the admin, at the moment
-- they save, that this mapping will never produce an email. A rule duplicated
-- across two repositories is a rule that will disagree with itself. The database
-- is the one thing both of them already share.
--
-- Parent and Guardian only, decided by the studio 2 Dec 2026. Task 038 settled
-- the underlying rule: "the parent signs, even for adult (22+) students".
-- Caregiver and Spouse were considered and deliberately excluded; adding one
-- later is a one-line change here and needs no migration elsewhere.
-- -----------------------------------------------------------------------------
create or replace function app.signoff_can_sign(p_relationship_type text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_relationship_type in ('parent', 'guardian')
$$;

comment on function app.signoff_can_sign(text) is
  'May a person in this relationship receive and sign the lesson sign-off form? '
  'Parent and Guardian only (studio decision, 2 Dec 2026). The single definition '
  'for BOTH repositories - the sync reads it through signoff_parent_recipient(), the '
  'portal calls it to warn an admin before they save. child / dependent / '
  'care_receiver describe someone who depends on the student and must never be '
  'sent anything.';

grant execute on function app.signoff_can_sign(text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. The mapping.
-- -----------------------------------------------------------------------------
create table if not exists app.student_parent (
  -- The STUDENT's WellnessLiving client id. One row per student as of 0075;
  -- 0083 re-keys this table on a surrogate `id` and this column stops being
  -- unique - see the supersession note in the header.
  uid                text        primary key
                                 references public.person (uid) on delete cascade,

  -- The parent's person row. The normal case, and the reason an email is not
  -- stored: person.email is refreshed by every clients sync.
  parent_uid         text        references public.person (uid) on delete restrict,

  -- The fallback, for a parent with no WL client profile. WL's Relationships
  -- section cannot show such a person, so the admin types the address and owns
  -- keeping it right.
  parent_email       varchar(255),

  -- One of WL's ten, normalised to snake_case. Read FROM THE STUDENT'S SIDE:
  -- 'parent' means this person is the student's parent.
  relationship_type  text        not null
                                 constraint student_parent_relationship_type_check
                                 check (relationship_type in (
                                   'parent', 'guardian', 'spouse', 'sibling',
                                   'child', 'dependent', 'friend', 'caregiver',
                                   'care_receiver', 'other'
                                 )),

  -- Who recorded it, and when. A mapping decides where a child's lesson details
  -- are emailed, so it is never anonymous.
  mapped_by          uuid        references app.identity (id) on delete set null,
  mapped_at          timestamptz not null default now(),
  note               text,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  -- EXACTLY ONE of the two ways to reach the parent. Neither set is an unmapped
  -- student wearing a mapped student's clothes; both set is two addresses with
  -- no rule for choosing between them.
  constraint student_parent_one_address_check check (
    (parent_uid is not null and parent_email is null)
    or (parent_uid is null and parent_email is not null)
  ),

  -- A student is not their own parent. Cheap to state, impossible to debug from
  -- the symptom - a form that arrives addressed to the person who must not sign it.
  constraint student_parent_not_self_check check (
    parent_uid is null or parent_uid <> uid
  )
);

comment on table app.student_parent is
  'Which WellnessLiving client is a student''s parent, and in what relationship. '
  'Recorded by an admin in the portal because WL has NO relationships API (WL '
  'Support, Nov 2026) - the link exists only on the profile screen. SUPERSEDED '
  'BY 0083: this table held one row per student until then, and now holds one '
  'row per RELATIONSHIP with exactly one flagged is_recipient. A sign-off still '
  'has one recipient, and which one is still a studio decision rather than a '
  'guess - it is now an explicit flag instead of a side-effect of the primary '
  'key. Read by the sync through public.signoff_parent_recipient().';

comment on column app.student_parent.parent_uid is
  'The parent''s own person row. Preferred over parent_email because the address '
  'is then read live from person.email, which every clients sync refreshes. A '
  'stored copy goes stale silently the first time the parent changes it in WL.';

comment on column app.student_parent.relationship_type is
  'One of WL''s ten relationship types, snake_cased, read FROM THE STUDENT''S '
  'SIDE. Only the types app.signoff_can_sign() accepts produce an email; the '
  'rest are recorded and held. child / dependent / care_receiver describe '
  'someone who depends on the student and are never a signer.';

create index if not exists student_parent_parent_uid_idx
  on app.student_parent (parent_uid);

drop trigger if exists student_parent_set_updated_at on app.student_parent;
create trigger student_parent_set_updated_at
  before update on app.student_parent
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. Row Level Security.
--
-- This table holds a client's name and email address alongside a minor's. It is
-- the most sensitive thing the portal has ever stored, and the ONLY population
-- that may read it is an admin. A student or teacher session must read nothing -
-- not their own row, not a classmate's.
--
-- The definer function mirrors app.current_teacher_id() from 0055: NULL/false
-- must mean no rows, and the policies compare rather than branch.
-- -----------------------------------------------------------------------------
create or replace function app.current_is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select i.is_admin from app.identity i where i.auth_user_id = auth.uid() limit 1),
    false
  )
$$;

comment on function app.current_is_admin() is
  'Is the signed-in human a studio administrator? FALSE for a student, a teacher, '
  'an unlinked human and an anonymous caller alike - and false must mean no rows. '
  'The mirror of current_teacher_id() (0055).';

revoke execute on function app.current_is_admin() from public;
grant  execute on function app.current_is_admin() to authenticated, service_role;

alter table app.student_parent enable row level security;

drop policy if exists student_parent_admin_select on app.student_parent;
create policy student_parent_admin_select on app.student_parent
  for select using (app.current_is_admin());

drop policy if exists student_parent_admin_insert on app.student_parent;
create policy student_parent_admin_insert on app.student_parent
  for insert with check (app.current_is_admin());

drop policy if exists student_parent_admin_update on app.student_parent;
create policy student_parent_admin_update on app.student_parent
  for update using (app.current_is_admin()) with check (app.current_is_admin());

drop policy if exists student_parent_admin_delete on app.student_parent;
create policy student_parent_admin_delete on app.student_parent
  for delete using (app.current_is_admin());

-- -----------------------------------------------------------------------------
-- 5. The sync's read.
--
-- WHY A FUNCTION AND NOT A TABLE READ. The sync's SupabaseClient addresses
-- `public` and sends no Accept-Profile header, so it cannot see an `app` table.
-- The choice was between teaching that shared client about schemas - a change to
-- the one file every writer in the project goes through, for the sake of a
-- single table - and exposing this one read, which is what `rpc` already exists
-- for ("used where SQL can express something PostgREST cannot").
--
-- It resolves the address but NOT the decision. `can_sign` is returned rather
-- than applied, because a student whose mapping cannot sign must still appear in
-- the report as held - a filter here would make them vanish instead, which is
-- the failure mode this whole task exists to remove.
-- -----------------------------------------------------------------------------
-- RETURNS jsonb, AND THAT IS THE CLIENT'S SHAPE RATHER THAN A PREFERENCE.
-- SupabaseClient.rpc() hands back `rows[0]` for an array body, so a
-- set-returning function would quietly collapse to its first row. A single
-- jsonb object - or SQL NULL for a student nobody has mapped - is unambiguous
-- in the one place where "no mapping" and "first of several" must not look alike.
create or replace function public.signoff_parent_recipient(p_uid text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select to_jsonb(r)
    from (
      select sp.uid,
             sp.parent_uid,
             sp.relationship_type,
             coalesce(p.email, sp.parent_email) as parent_email,
             app.signoff_can_sign(sp.relationship_type) as can_sign
        from app.student_parent sp
        left join public.person p on p.uid = sp.parent_uid
       where sp.uid = p_uid
    ) r
$$;

comment on function public.signoff_parent_recipient(text) is
  'One student''s parent mapping: the address resolved live from person.email, '
  'and whether that relationship may sign. NULL when nobody has mapped them. '
  'For the sync, whose client addresses `public` only and cannot see an `app` '
  'table. It returns a mapping that CANNOT sign rather than hiding it, because '
  'the caller has to tell "held" apart from "unmapped" - both stop the email, '
  'and only one of them is waiting on an admin.';

revoke execute on function public.signoff_parent_recipient(text) from public, authenticated;
grant  execute on function public.signoff_parent_recipient(text) to service_role;

-- -----------------------------------------------------------------------------
-- 6. Guards. An assertion that fails loudly beats a table that is quietly open.
-- -----------------------------------------------------------------------------
do $$
declare n int;
begin
  if not (select relrowsecurity from pg_class where oid = 'app.student_parent'::regclass) then
    raise exception '0075: RLS is not enabled on app.student_parent';
  end if;

  select count(*) into n from pg_policies
   where schemaname = 'app' and tablename = 'student_parent';
  if n <> 4 then
    raise exception '0075: expected 4 policies on app.student_parent, found %', n;
  end if;

  -- The three wrong-direction types must never be signers. Stated as a test
  -- rather than a comment, because this is the one mistake with a victim.
  if app.signoff_can_sign('child')
     or app.signoff_can_sign('dependent')
     or app.signoff_can_sign('care_receiver') then
    raise exception '0075: a dependant of the student was accepted as a signer';
  end if;

  if not app.signoff_can_sign('parent') or not app.signoff_can_sign('guardian') then
    raise exception '0075: parent or guardian was refused as a signer';
  end if;
end
$$;

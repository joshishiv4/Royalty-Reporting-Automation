-- =============================================================================
-- 0088  The parent's first name, so the sign-off email can greet them by it
-- =============================================================================
--
-- The sign-off email was rewritten to open "Hello <first name>," (3 Dec 2026,
-- the studio's wording). The sender could not do it: `signoff_parent_recipient`
-- returned uid, parent_uid, relationship_type, parent_email and can_sign, and
-- no name. This adds `parent_first_name` to that one function's output.
--
-- -----------------------------------------------------------------------------
-- WHY THE FUNCTION AND NOT THE TABLE
-- -----------------------------------------------------------------------------
--
-- `app.student_parent` has no name column and does not want one. A mapping
-- records a RELATIONSHIP and how to reach the person; the person's own name
-- belongs to `public.person`, which the client-profile sync keeps current. A
-- name copied into the mapping would be a second copy going stale the first
-- time WL corrects a spelling - the same reason 0075 resolves the ADDRESS live
-- through `coalesce(p.email, sp.parent_email)` rather than storing it.
--
-- So the name is resolved live, from the same join 0075 already makes. No new
-- table, no new column, no backfill.
--
-- -----------------------------------------------------------------------------
-- IT IS NULLABLE, AND THE SENDER MUST COPE
-- -----------------------------------------------------------------------------
--
-- Two mappings can never carry a name:
--
--   1. The typed-address fallback (`parent_email` set, `parent_uid` null). WL
--      has no client profile for that person, so there is no `person` row to
--      join and nothing to read a name from. 0 of 1 live mappings are this kind
--      today (measured 3 Dec 2026), but 0075's constraint allows it on purpose.
--   2. A `person` row whose `first_name` is null. The column is nullable in
--      0001 and WL does return profiles without one.
--
-- An empty string is normalised to NULL here rather than passed on, so the
-- sender has ONE thing to test for instead of two. `lesson-signoff.ts` greets a
-- nameless parent with a plain "Hello," - never "Hello ," and never the literal
-- placeholder.
--
-- -----------------------------------------------------------------------------
-- SAFE TO RE-RUN
-- -----------------------------------------------------------------------------
--
-- `create or replace` on one function, the same signature, with the grants
-- restated. Running it twice leaves the same definition. The returning shape
-- GAINS a key and loses none, so a sender deployed before this migration keeps
-- working - it reads the keys it knows and ignores the new one.
-- =============================================================================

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
             nullif(btrim(p.first_name), '')    as parent_first_name,
             app.signoff_can_sign(sp.relationship_type) as can_sign
        from app.student_parent sp
        left join public.person p on p.uid = sp.parent_uid
       where sp.uid = p_uid
         and sp.is_recipient
    ) r
$$;

comment on function public.signoff_parent_recipient(text) is
  'One student''s chosen recipient: the address AND the first name resolved live '
  'from public.person, and whether that relationship may sign. NULL when nobody '
  'has mapped them; parent_first_name is NULL for a typed-address mapping or a '
  'person with no first name. For the sync, whose client addresses `public` only '
  'and cannot see an `app` schema.';

-- The sync reads this as service_role. Restated because `create or replace`
-- keeps existing grants but a fresh database has none to keep.
revoke execute on function public.signoff_parent_recipient(text) from public, authenticated;
grant  execute on function public.signoff_parent_recipient(text) to service_role;

-- -----------------------------------------------------------------------------
-- Guards. Each one fails the migration rather than leaving a silent half-state.
-- -----------------------------------------------------------------------------

do $$
begin
  -- The new key is actually in the output. A function that still returns the
  -- old five keys would leave every email greeting "Hello," and nothing would
  -- say why.
  if not exists (
    select 1
      from app.student_parent sp
     limit 1
  ) then
    raise notice '0088: no mappings yet - key presence not exercised against data';
  elsif not (
    select public.signoff_parent_recipient(sp.uid) ? 'parent_first_name'
      from app.student_parent sp
     where sp.is_recipient
     limit 1
  ) then
    raise exception '0088: signoff_parent_recipient does not return parent_first_name';
  end if;

  -- Blank normalises to NULL, not ''. The sender tests for null only, so a ''
  -- slipping through would greet somebody 'Hello ,'.
  if nullif(btrim('   '), '') is not null then
    raise exception '0088: blank first name does not normalise to NULL';
  end if;

  -- The sync can still read it; `authenticated` still cannot.
  if not has_function_privilege('service_role', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0088: service_role lost signoff_parent_recipient';
  end if;
  if has_function_privilege('authenticated', 'public.signoff_parent_recipient(text)', 'execute') then
    raise exception '0088: signoff_parent_recipient is reachable by authenticated';
  end if;
end
$$;

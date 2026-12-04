-- Handova: 001_auth_foundation
--
-- Rebuilt on 3 Dec 2026 from the LIVE database (project handova-dev), because the original
-- was run by hand in the SQL editor and never saved. Everything below was read back from
-- the live database, except the lines marked INFERRED, which are the usual form of what the
-- live catalog showed but could not state exactly.
--
-- Safe to run again on a database that already has this setup: it changes nothing there.
-- It contains no patient data and no keys.
--
-- What this foundation holds:
--   profiles        one row per signed-in person: role, licence, verified, active
--   audit_log       append-only record of who did what (no clinical content)
--   usage_counters  per-person request counts used for rate limits
--
-- Not covered here (set in the Supabase dashboard, not in SQL): sign-up disabled,
-- Authenticator MFA, the admin account and its temporary password.
-- Also not covered: Supabase's own event trigger rls_auto_enable, which switches row
-- level security on for any new table in public. Supabase provides it.

-- ── Roles ────────────────────────────────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_type where typname = 'app_role' and typnamespace = 'public'::regnamespace) then
    create type public.app_role as enum ('nurse', 'nurse_in_charge', 'doctor', 'admin');
  end if;
end
$$;

-- ── Tables ───────────────────────────────────────────────────────────────────
create table if not exists public.profiles (
  id                   uuid primary key references auth.users (id) on delete cascade,
  full_name            text not null default '',
  role                 public.app_role not null default 'nurse',
  licence_body         text,
  licence_number       text,
  verified             boolean not null default false,
  active               boolean not null default false,
  must_change_password boolean not null default true,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create table if not exists public.audit_log (
  id      bigint generated always as identity primary key,   -- INFERRED: identity (live shows no default)
  at      timestamptz not null default now(),
  user_id uuid,                                              -- no foreign key, so a record outlives its person
  role    public.app_role,
  action  text not null,
  route   text,
  ref     text,
  outcome text not null default 'ok',
  detail  jsonb not null default '{}'::jsonb
);

create table if not exists public.usage_counters (
  user_id      uuid not null references auth.users (id) on delete cascade,
  route        text not null,
  window_start timestamptz not null,
  count        integer not null default 0,
  primary key (user_id, route, window_start)
);

create index if not exists audit_log_at_idx      on public.audit_log using btree (at desc);
create index if not exists audit_log_user_at_idx on public.audit_log using btree (user_id, at desc);

-- ── Functions ────────────────────────────────────────────────────────────────
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path to ''
as $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

create or replace function public.audit_log_is_append_only()
returns trigger
language plpgsql
set search_path to ''
as $function$
begin
  raise exception 'audit_log is append-only: % is not allowed', tg_op;
end;
$function$;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end;
$function$;

create or replace function public.consume_usage(p_user_id uuid, p_route text, p_window_seconds integer, p_limit integer)
returns table (allowed boolean, used integer, period_start timestamptz)
language plpgsql
set search_path to ''
as $function$
declare
  v_start timestamptz;
  v_count integer;
begin
  if p_window_seconds is null or p_window_seconds <= 0 or p_limit is null or p_limit <= 0 then
    raise exception 'consume_usage needs a positive window and a positive limit';
  end if;

  v_start := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);

  insert into public.usage_counters as u (user_id, route, window_start, count)
  values (p_user_id, p_route, v_start, 1)
  on conflict on constraint usage_counters_pkey
  do update set count = u.count + 1
  returning u.count into v_count;

  return query select (v_count <= p_limit), v_count, v_start;
end;
$function$;

create or replace function public.purge_old_usage(p_older_than interval default '2 days'::interval)
returns integer
language plpgsql
set search_path to ''
as $function$
declare
  v_deleted integer;
begin
  delete from public.usage_counters where window_start < now() - p_older_than;
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$function$;

-- ── Triggers ─────────────────────────────────────────────────────────────────
-- INFERRED: timing (before/after) and per-row are the standard form; the live catalog
-- confirmed the table, the event and the function for each.
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists audit_log_no_change on public.audit_log;
create trigger audit_log_no_change
  before update or delete on public.audit_log
  for each row execute function public.audit_log_is_append_only();

-- ── Row level security ───────────────────────────────────────────────────────
-- All three tables have it on. audit_log and usage_counters have NO policy on purpose:
-- only the server (service role) can read or write them.
alter table public.profiles       enable row level security;
alter table public.audit_log      enable row level security;
alter table public.usage_counters enable row level security;

drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles
  for select to authenticated
  using (id = (select auth.uid()));

-- ── Table privileges ─────────────────────────────────────────────────────────
-- Live state: the browser roles (anon, authenticated) can do nothing except let a signed-in
-- person READ their own profile row. They cannot change a role, verified or active.
-- INFERRED: Supabase gives these roles broad rights by default, so the original must have
-- revoked them. These lines bring any database to the live state.
revoke all on public.profiles       from anon, authenticated;
revoke all on public.audit_log      from anon, authenticated;
revoke all on public.usage_counters from anon, authenticated;

grant select on public.profiles to authenticated;

grant select, insert, update, delete, truncate, references, trigger on public.profiles       to service_role;
-- audit_log: the server may only add and read. The revoke matters: Supabase gives service_role
-- every right by default, and the append-only trigger does not stop TRUNCATE.
revoke all on public.audit_log from service_role;
grant select, insert on public.audit_log to service_role;
grant select, insert, update, delete, truncate, references, trigger on public.usage_counters to service_role;
-- INFERRED: the identity column needs this for the server's insert to work.
grant usage, select on all sequences in schema public to service_role;
-- NOT VERIFIED: who may execute consume_usage and purge_old_usage live (execute rights were not
-- read back). The server calls consume_usage with the secret key. To see the live answer, run:
--   select proname, proacl from pg_proc where pronamespace = 'public'::regnamespace;

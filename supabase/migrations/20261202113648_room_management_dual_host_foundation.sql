-- Room creation + dual-host foundation for Acho Werewolf.
-- Additive migration: preserves existing room IDs, room codes, game state and awakening data.

alter table public.ww_rooms
  add column if not exists special_cards_enabled boolean not null default false,
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by text;

-- Room codes become case-insensitive alphanumeric identifiers (4-12 chars).
-- Existing six-digit room codes remain valid and unchanged.
do $$
declare c record;
begin
  for c in
    select conname
    from pg_constraint
    where conrelid = 'public.ww_rooms'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%room_code%'
  loop
    execute format('alter table public.ww_rooms drop constraint %I', c.conname);
  end loop;
end $$;

update public.ww_rooms set room_code = upper(room_code) where room_code <> upper(room_code);

alter table public.ww_rooms
  add constraint ww_rooms_room_code_format_check
  check (room_code ~ '^[A-Z0-9]{4,12}$');

alter table public.ww_rooms
  add constraint ww_rooms_room_code_uppercase_check
  check (room_code = upper(room_code));

-- Two independent host sessions per room. A disconnected session reserves its
-- slot for five minutes; stale slots are released atomically during the next claim.
create table if not exists public.ww_host_sessions (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.ww_rooms(id) on delete cascade,
  slot smallint not null check (slot in (1, 2)),
  device_id text not null check (char_length(device_id) between 16 and 80),
  session_token_hash text not null unique check (session_token_hash ~ '^[a-f0-9]{64}$'),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  released_at timestamptz
);

create unique index if not exists ww_host_sessions_room_slot_active_uidx
  on public.ww_host_sessions(room_id, slot) where released_at is null;

create unique index if not exists ww_host_sessions_room_device_active_uidx
  on public.ww_host_sessions(room_id, device_id) where released_at is null;

create index if not exists ww_host_sessions_room_seen_idx
  on public.ww_host_sessions(room_id, last_seen_at desc)
  where released_at is null;

-- Append-only action history. Actor labels are snapshotted so logs remain readable
-- even after a host session has been released.
create table if not exists public.ww_host_action_logs (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.ww_rooms(id) on delete cascade,
  host_session_id uuid references public.ww_host_sessions(id) on delete set null,
  actor_slot smallint check (actor_slot in (1, 2)),
  actor_label text not null,
  action text not null,
  target text,
  result text not null default 'success' check (result in ('success', 'rejected', 'failed')),
  error_code text,
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);

create index if not exists ww_host_action_logs_room_created_idx
  on public.ww_host_action_logs(room_id, created_at desc);

alter table public.ww_host_sessions enable row level security;
alter table public.ww_host_action_logs enable row level security;

-- Host session claiming is serialized by locking the parent room row.
create or replace function public.ww_claim_host_session(
  p_room_id uuid,
  p_device_id text,
  p_session_token_hash text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_room_id uuid;
  v_session public.ww_host_sessions%rowtype;
  v_slot smallint;
  v_active_count integer;
begin
  if p_device_id is null or char_length(p_device_id) < 16 or char_length(p_device_id) > 80
     or p_session_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'invalid_host_session_input';
  end if;

  select id into v_room_id
  from public.ww_rooms
  where id = p_room_id and deleted_at is null
  for update;

  if not found then
    raise exception 'room_not_found_or_deleted';
  end if;

  update public.ww_host_sessions
  set released_at = now()
  where room_id = p_room_id
    and released_at is null
    and last_seen_at <= now() - interval '5 minutes';

  select * into v_session
  from public.ww_host_sessions
  where room_id = p_room_id
    and device_id = p_device_id
    and released_at is null
  for update;

  if found then
    update public.ww_host_sessions
    set session_token_hash = p_session_token_hash,
        last_seen_at = now()
    where id = v_session.id
    returning * into v_session;
  else
    select candidate.slot into v_slot
    from generate_series(1, 2) as candidate(slot)
    where not exists (
      select 1 from public.ww_host_sessions s
      where s.room_id = p_room_id
        and s.slot = candidate.slot
        and s.released_at is null
    )
    order by candidate.slot
    limit 1;

    if v_slot is null then
      raise exception 'host_slots_full';
    end if;

    insert into public.ww_host_sessions(room_id, slot, device_id, session_token_hash)
    values (p_room_id, v_slot, p_device_id, p_session_token_hash)
    returning * into v_session;
  end if;

  select count(*)::integer into v_active_count
  from public.ww_host_sessions
  where room_id = p_room_id and released_at is null;

  return jsonb_build_object(
    'sessionId', v_session.id,
    'slot', v_session.slot,
    'lastSeenAt', v_session.last_seen_at,
    'activeCount', v_active_count
  );
end;
$$;

create or replace function public.ww_release_host_session(
  p_room_id uuid,
  p_session_token_hash text
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_count integer;
begin
  update public.ww_host_sessions
  set released_at = now()
  where room_id = p_room_id
    and session_token_hash = p_session_token_hash
    and released_at is null;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

-- One awakening match can independently choose whether to use the room's
-- enabled special-card system. A room with the system disabled can never enable it.
alter table public.ww_awakening_matches
  add column if not exists special_cards_in_match boolean not null default false;

grant execute on function public.ww_claim_host_session(uuid, text, text) to service_role;
grant execute on function public.ww_release_host_session(uuid, text) to service_role;

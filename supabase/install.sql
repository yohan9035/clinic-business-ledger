-- 택스차트 데이터베이스 전체 설치 파일 (최종본)
-- Supabase 대시보드 → SQL Editor 에 통째로 붙여넣고 Run 을 누르세요.
-- 처음 설치할 때도, 나중에 다시 실행해도 안전합니다. (이미 있는 표와 데이터는 그대로 두고, 규칙과 함수만 최신으로 맞춥니다)
-- 마스터 이메일을 바꾸려면 아래 '마스터 지정' 줄의 이메일을 고치세요.

-- ========== 1. 회원 가계부 ==========
create table if not exists public.ledgers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  -- 한 사람의 데이터가 비정상적으로 커지는 것을 막습니다 (약 1MB).
  constraint ledgers_data_size check (pg_column_size(data) < 1000000)
);

-- 로그인한 사용자에게 표 사용 권한을 줍니다. (어느 줄을 볼 수 있는지는 아래 RLS가 정합니다)
grant usage on schema public to authenticated;
grant select, insert, update on table public.ledgers to authenticated;

alter table public.ledgers enable row level security;

-- ========== 1-2. 한 기기만 로그인 ==========
-- 로그인할 때 그 기기의 세션을 "현재 기기"로 등록합니다. 다른 기기의 세션은 가계부를 읽고 쓸 수 없습니다.
create table if not exists public.active_sessions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_id text not null,
  updated_at timestamptz not null default now()
);
alter table public.active_sessions add column if not exists last_seen timestamptz not null default now();
alter table public.active_sessions enable row level security;
revoke all on table public.active_sessions from anon, authenticated;

-- 지금 요청을 보낸 세션이 마지막으로 로그인한 기기인지 (아직 등록 전이면 허용)
create or replace function public.is_current_session()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce(
    (select s.session_id = coalesce(auth.jwt() ->> 'session_id', '')
     from public.active_sessions s where s.user_id = auth.uid()),
    true)
$$;
revoke execute on function public.is_current_session() from public, anon;
grant execute on function public.is_current_session() to authenticated;

-- 2단계 인증(구글 OTP) 확인용 (아래 맨 끝 '2단계 인증' 부분에서 다시 정의)
create or replace function public.mfa_ok()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
$$;

-- 로그인 직후 호출: 이 기기를 현재 기기로 등록
-- 1-3. 사용 현황 기록 (하루 단위 집계: 로그인 횟수, 가계부 저장 횟수)
create table if not exists public.usage_daily (
  day date not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  logins integer not null default 0,
  saves integer not null default 0,
  primary key (day, user_id)
);
alter table public.usage_daily enable row level security;
revoke all on table public.usage_daily from anon, authenticated;

create or replace function public.track_usage(who uuid, kind text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  today date := (now() at time zone 'Asia/Seoul')::date;
begin
  if who is null then return; end if;
  insert into public.usage_daily (day, user_id, logins, saves)
  values (today, who, case when kind = 'login' then 1 else 0 end, case when kind = 'save' then 1 else 0 end)
  on conflict (day, user_id) do update
    set logins = public.usage_daily.logins + excluded.logins,
        saves = public.usage_daily.saves + excluded.saves;
end;
$$;
revoke execute on function public.track_usage(uuid, text) from public, anon, authenticated;

create or replace function public.claim_session()
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  sid text := auth.jwt() ->> 'session_id';
  partner_name text;
begin
  if auth.uid() is null or sid is null then
    raise exception '로그인이 필요합니다';
  end if;
  -- OTP를 등록한 계정은 OTP까지 통과해야 이 기기로 등록 (비밀번호만으로는 다른 기기를 끊을 수 없음)
  -- OTP를 등록하지 않은 계정은 예전처럼 비밀번호 로그인만으로 등록
  if not public.mfa_ok() then
    raise exception '2단계 인증(구글 OTP)을 먼저 해 주세요' using errcode = '42501', hint = 'mfa_required';
  end if;
  -- 공동명의: 상대 원장이 최근 3분 안에 사용 중이면 로그인을 막습니다 (한 번에 한 분만)
  select coalesce(nullif(op.owner_name, ''), '공동명의') into partner_name
    from public.partners me
    join public.partners o on o.ledger_owner = me.ledger_owner and o.user_id <> me.user_id
    join public.active_sessions s on s.user_id = o.user_id
    left join public.profiles op on op.user_id = o.user_id
    where me.user_id = auth.uid() and s.session_id <> 'released' and s.last_seen > now() - interval '3 minutes';
  if partner_name is not null then
    raise exception '공동명의 % 원장님이 지금 사용 중입니다', partner_name using errcode = 'P0001', hint = 'partner_active';
  end if;
  -- 상대 원장의 이전 로그인은 끊습니다 (열어 둔 창에서 저장되지 않게)
  update public.active_sessions s set session_id = 'released'
    where s.user_id in (select o.user_id from public.partners me join public.partners o on o.ledger_owner = me.ledger_owner and o.user_id <> me.user_id where me.user_id = auth.uid());
  insert into public.active_sessions (user_id, session_id, updated_at, last_seen) values (auth.uid(), sid, now(), now())
  on conflict (user_id) do update set session_id = excluded.session_id, updated_at = now(), last_seen = now();
  perform public.track_usage(auth.uid(), 'login');
end;
$$;
revoke execute on function public.claim_session() from public, anon;
grant execute on function public.claim_session() to authenticated;

-- 사용 중 표시 (화면이 1분마다 보냄) / 로그아웃 때 비우기
create or replace function public.session_heartbeat()
returns void
language sql security definer set search_path = ''
as $$
  update public.active_sessions s set last_seen = now()
  where s.user_id = auth.uid() and s.session_id = (auth.jwt() ->> 'session_id')
$$;
revoke execute on function public.session_heartbeat() from public, anon;
grant execute on function public.session_heartbeat() to authenticated;

create or replace function public.release_session()
returns void
language sql security definer set search_path = ''
as $$
  update public.active_sessions s set last_seen = now() - interval '1 day'
  where s.user_id = auth.uid() and s.session_id = (auth.jwt() ->> 'session_id')
$$;
revoke execute on function public.release_session() from public, anon;
grant execute on function public.release_session() to authenticated;

-- 회원 본인이 가계부를 저장할 때만 입력 횟수로 셉니다 (관리자 편집은 제외)
create or replace function public.ledgers_track_save()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if auth.uid() is not null and public.my_ledger_owner() = new.user_id
     and (tg_op = 'INSERT' or new.data is distinct from old.data) then
    perform public.track_usage(auth.uid(), 'save');
  end if;
  return new;
end;
$$;
revoke execute on function public.ledgers_track_save() from public, anon, authenticated;
drop trigger if exists ledgers_track_save on public.ledgers;
create trigger ledgers_track_save after insert or update on public.ledgers
  for each row execute function public.ledgers_track_save();

-- ========== 2. 관리자 ==========
create table if not exists public.admins (
  email text primary key check (email = lower(email)),
  role text not null check (role in ('master','viewer')),
  invited_by text,
  created_at timestamptz not null default now()
);
alter table public.admins add column if not exists name text check (name is null or char_length(name) between 1 and 30);
alter table public.admins enable row level security;
revoke all on table public.admins from anon, authenticated;

-- 2. 관리자 활동 기록 (열람·편집·탈퇴·초대·해제)
create table if not exists public.admin_logs (
  id bigint generated always as identity primary key,
  admin_email text not null,
  action text not null,
  target_email text,
  at timestamptz not null default now()
);
alter table public.admin_logs enable row level security;
revoke all on table public.admin_logs from anon, authenticated;

-- 관리 기록은 2년 동안 보관하고, 그보다 오래된 기록은 새 관리 기록이 남을 때 자동으로 지웁니다.
-- (개인정보처리방침의 보관 기간과 같아야 합니다. 정리에 실패해도 관리자 작업은 그대로 진행됩니다.)
create index if not exists admin_logs_at_idx on public.admin_logs (at);
create or replace function public.purge_old_admin_logs()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  delete from public.admin_logs g where g.at < now() - interval '2 years';
  return null;
exception when others then
  raise warning '오래된 관리 기록을 지우지 못했습니다: %', sqlerrm;
  return null;
end;
$$;
revoke execute on function public.purge_old_admin_logs() from public, anon, authenticated;
drop trigger if exists admin_logs_purge_old on public.admin_logs;
create trigger admin_logs_purge_old after insert on public.admin_logs
  for each statement execute function public.purge_old_admin_logs();

-- 3. 마스터 지정
insert into public.admins (email, role) values ('ssuk9035@gmail.com', 'master')
on conflict (email) do update set role = 'master';

-- 4. 내 관리자 권한 확인 (메일 인증을 마친 계정만)
create or replace function public.admin_role()
returns text
language sql stable security definer set search_path = ''
as $$
  select a.role
  from public.admins a
  join auth.users u on lower(u.email) = a.email
  where u.id = auth.uid() and u.email_confirmed_at is not null
$$;

-- 내부용: 권한이 모자라면 중단하고, 통과하면 관리자 이메일을 돌려줌
create or replace function public.admin_require(need text)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare
  my_role text := public.admin_role();
  my_email text;
begin
  if my_role is null or (need = 'master' and my_role <> 'master') then
    raise exception '관리자 권한이 없습니다' using errcode = '42501';
  end if;
  if not public.is_current_session() then
    raise exception '다른 기기에서 로그인되어 이 기기의 권한이 끝났습니다' using errcode = '42501';
  end if;
  select lower(u.email) into my_email from auth.users u where u.id = auth.uid();
  return my_email;
end;
$$;

-- ========== 3. 가입 승인 ==========
create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  clinic_name text not null check (char_length(clinic_name) between 1 and 100),
  owner_name text not null check (char_length(owner_name) between 1 and 50),
  business_number text not null check (business_number ~ '^[0-9]{3}-[0-9]{2}-[0-9]{5}$'),
  phone text not null check (phone ~ '^0[0-9]{1,2}-[0-9]{3,4}-[0-9]{4}$'),
  opened_on date,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  reject_reason text,
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by text
);
-- 예전 버전에서 만든 표에 전화번호 칸이 없으면 추가
alter table public.profiles add column if not exists phone text;
-- 개업일(사업자등록증의 개업연월일) 칸
alter table public.profiles add column if not exists opened_on date;
alter table public.profiles enable row level security;
revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
drop policy if exists "본인 사업장 정보 읽기" on public.profiles;
create policy "본인 사업장 정보 읽기" on public.profiles
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- 2. 승인 여부 (가계부 보안 규칙에서 사용)
create or replace function public.is_approved()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.user_id = auth.uid() and p.status = 'approved'
  )
$$;
revoke execute on function public.is_approved() from public, anon;
grant execute on function public.is_approved() to authenticated;

-- 공동명의(공동사업) 연결: 원장 2명이 대표 장부(ledger_owner) 하나를 함께 씁니다. 관리자만 연결합니다.
create table if not exists public.partners (
  user_id uuid primary key references auth.users(id) on delete cascade,
  ledger_owner uuid not null references auth.users(id) on delete cascade,
  share numeric(5,2) not null check (share > 0 and share < 100),
  linked_at timestamptz not null default now()
);
alter table public.partners enable row level security;
revoke all on table public.partners from anon, authenticated;

-- 내가 쓰는 장부의 주인 (공동명의면 대표 장부, 아니면 나)
create or replace function public.my_ledger_owner()
returns uuid
language sql stable security definer set search_path = ''
as $$
  select coalesce((select p.ledger_owner from public.partners p where p.user_id = auth.uid()), auth.uid())
$$;
revoke execute on function public.my_ledger_owner() from public, anon;
grant execute on function public.my_ledger_owner() to authenticated;

-- 회원 → 그 회원이 쓰는 장부 주인
create or replace function public.ledger_owner_of(member uuid)
returns uuid
language sql stable security definer set search_path = ''
as $$
  select coalesce((select p.ledger_owner from public.partners p where p.user_id = member), member)
$$;
revoke execute on function public.ledger_owner_of(uuid) from public, anon, authenticated;

-- 3. 가계부 보안 규칙: 본인(또는 공동명의 대표 장부) + 승인된 회원만
drop policy if exists "본인 가계부 읽기" on public.ledgers;
create policy "본인 가계부 읽기" on public.ledgers
  for select to authenticated
  using (user_id = (select public.my_ledger_owner()) and (select public.is_approved()) and (select public.is_current_session()));

drop policy if exists "본인 가계부 만들기" on public.ledgers;
create policy "본인 가계부 만들기" on public.ledgers
  for insert to authenticated
  with check (user_id = (select public.my_ledger_owner()) and (select public.is_approved()) and (select public.is_current_session()));

drop policy if exists "본인 가계부 수정" on public.ledgers;
create policy "본인 가계부 수정" on public.ledgers
  for update to authenticated
  using (user_id = (select public.my_ledger_owner()) and (select public.is_approved()) and (select public.is_current_session()))
  with check (user_id = (select public.my_ledger_owner()) and (select public.is_approved()) and (select public.is_current_session()));

-- 4. 회원이 사업장 정보 제출 (처음 제출 또는 반려 후 다시 제출)
drop function if exists public.submit_profile(text, text, text);
drop function if exists public.submit_profile(text, text, text, text);
create or replace function public.submit_profile(clinic text, owner text, bizno text, tel text, opened date)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  digits text := regexp_replace(coalesce(bizno, ''), '[^0-9]', '', 'g');
  tel_digits text := regexp_replace(coalesce(tel, ''), '[^0-9]', '', 'g');
  tel_formatted text;
  current_status text;
begin
  if auth.uid() is null then
    raise exception '로그인이 필요합니다';
  end if;
  if not public.mfa_ok() or not public.is_current_session() then
    raise exception '2단계 인증과 현재 기기 확인이 필요합니다' using errcode = '42501';
  end if;
  if char_length(trim(coalesce(clinic, ''))) = 0 or char_length(trim(clinic)) > 100 then
    raise exception '상호를 확인해 주세요';
  end if;
  if char_length(trim(coalesce(owner, ''))) = 0 or char_length(trim(owner)) > 50 then
    raise exception '원장 이름을 확인해 주세요';
  end if;
  if char_length(digits) <> 10 then
    raise exception '사업자등록번호는 숫자 10자리입니다';
  end if;
  if tel_digits !~ '^0[0-9]{8,10}$' then
    raise exception '전화번호를 확인해 주세요';
  end if;
  if opened is null or opened < date '1950-01-01' or opened > ((now() at time zone 'Asia/Seoul')::date + interval '2 years')::date then
    raise exception '개업일을 확인해 주세요';
  end if;
  if tel_digits like '02%' then
    tel_formatted := '02-' || substr(tel_digits, 3, char_length(tel_digits) - 6) || '-' || right(tel_digits, 4);
  else
    tel_formatted := substr(tel_digits, 1, 3) || '-' || substr(tel_digits, 4, char_length(tel_digits) - 7) || '-' || right(tel_digits, 4);
  end if;
  select p.status into current_status from public.profiles p where p.user_id = auth.uid();
  if current_status = 'approved' then
    raise exception '이미 승인된 회원입니다';
  end if;
  insert into public.profiles (user_id, clinic_name, owner_name, business_number, phone, opened_on, status, reject_reason, submitted_at, reviewed_at, reviewed_by)
  values (auth.uid(), trim(clinic), trim(owner),
          substr(digits, 1, 3) || '-' || substr(digits, 4, 2) || '-' || substr(digits, 6, 5),
          tel_formatted, opened, 'pending', null, now(), null, null)
  on conflict (user_id) do update set
    clinic_name = excluded.clinic_name, owner_name = excluded.owner_name,
    business_number = excluded.business_number, phone = excluded.phone, opened_on = excluded.opened_on, status = 'pending',
    reject_reason = null, submitted_at = now(), reviewed_at = null, reviewed_by = null;
end;
$$;
revoke execute on function public.submit_profile(text, text, text, text, date) from public, anon;
grant execute on function public.submit_profile(text, text, text, text, date) to authenticated;

-- 5. 마스터의 승인·반려 (기록 남김)
create or replace function public.admin_review(target uuid, decision text, reason text default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  target_mail text;
begin
  if decision not in ('approved', 'rejected') then
    raise exception '승인 또는 반려만 선택할 수 있습니다';
  end if;
  select u.email into target_mail from auth.users u where u.id = target;
  update public.profiles p set
    status = decision,
    reject_reason = case when decision = 'rejected' then nullif(trim(coalesce(reason, '')), '') end,
    reviewed_at = now(),
    reviewed_by = me
  where p.user_id = target;
  if not found then
    raise exception '제출된 사업장 정보가 없습니다';
  end if;
  insert into public.admin_logs (admin_email, action, target_email)
  values (me, case when decision = 'approved' then 'approve' else 'reject' end, target_mail);
end;
$$;
revoke execute on function public.admin_review(uuid, text, text) from public, anon;
grant execute on function public.admin_review(uuid, text, text) to authenticated;

-- 5-2. 담당 관리자 (회원마다 한 명, 관리자가 해제되면 자동으로 미지정)
create table if not exists public.member_managers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  manager_email text references public.admins(email) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.member_managers enable row level security;
revoke all on table public.member_managers from anon, authenticated;

-- 6. 회원 목록에 사업장 정보 추가 (기존 함수를 바꿉니다)
drop function if exists public.admin_list_members();
create function public.admin_list_members()
returns table (user_id uuid, email text, joined_at timestamptz, last_sign_in_at timestamptz,
               confirmed boolean, saved_at timestamptz, admin_role text,
               clinic_name text, owner_name text, business_number text, phone text,
               status text, reject_reason text, submitted_at timestamptz, reviewed_at timestamptz,
               opened_on date, manager_email text, manager_name text, last_input_on date, last_login_on date,
               joint_owner uuid, joint_share numeric, dep_request_year integer, dep_requested_at timestamptz)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query
    select u.id, u.email::text, u.created_at, u.last_sign_in_at,
           u.email_confirmed_at is not null, l.updated_at, a.role,
           p.clinic_name, p.owner_name, p.business_number, p.phone,
           p.status, p.reject_reason, p.submitted_at, p.reviewed_at,
           p.opened_on, mm.manager_email, ma.name,
           (select max(ud.day) from public.usage_daily ud where ud.user_id = u.id and ud.saves > 0),
           (select max(ud.day) from public.usage_daily ud where ud.user_id = u.id and ud.logins > 0),
           pt.ledger_owner, pt.share, dr.year, dr.requested_at
    from auth.users u
    left join public.partners pt on pt.user_id = u.id
    left join public.dep_requests dr on dr.user_id = u.id
    left join public.ledgers l on l.user_id = u.id
    left join public.admins a on a.email = lower(u.email)
    left join public.profiles p on p.user_id = u.id
    left join public.member_managers mm on mm.user_id = u.id
    left join public.admins ma on ma.email = mm.manager_email
    order by (dr.requested_at is not null) desc, (p.status = 'pending') desc nulls last, dr.requested_at desc nulls last, u.created_at desc;
end;
$$;
revoke execute on function public.admin_list_members() from public, anon;
grant execute on function public.admin_list_members() to authenticated;

-- ========== 공동명의 장부 ==========
-- 공동명의 정보 (화면 계산용): 대표 장부, 내 지분, 상대 지분·이름
create or replace function public.joint_info(member uuid)
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object('_joint', jsonb_build_object(
           'owner', me.ledger_owner, 'member', me.user_id, 'isOwner', me.user_id = me.ledger_owner,
           'myShare', me.share, 'otherShare', o.share,
           'partnerId', o.user_id, 'partnerName', coalesce(op.owner_name, '')))
  from public.partners me
  join public.partners o on o.ledger_owner = me.ledger_owner and o.user_id <> me.user_id
  left join public.profiles op on op.user_id = o.user_id
  where me.user_id = member
$$;
revoke execute on function public.joint_info(uuid) from public, anon, authenticated;

-- 로그인한 원장의 공동명의 정보
create or replace function public.my_joint()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null then return null; end if;
  return public.joint_info(auth.uid()) -> '_joint';
end;
$$;
revoke execute on function public.my_joint() from public, anon;
grant execute on function public.my_joint() to authenticated;

-- 공동 장부 저장: 마지막으로 불러온 뒤 상대 원장이 바꿨으면 저장하지 않고 최신 장부를 돌려줍니다 (화면에서 합쳐서 다시 저장)
create or replace function public.save_joint_ledger(payload jsonb, base timestamptz)
returns table (ok boolean, data jsonb, updated_at timestamptz)
language plpgsql security definer set search_path = ''
as $$
declare
  owner uuid := public.my_ledger_owner();
  cur_data jsonb;
  cur_at timestamptz;
begin
  if auth.uid() is null or not public.is_approved() or not public.is_current_session() then
    raise exception '저장 권한이 없습니다' using errcode = '42501';
  end if;
  if not exists (select 1 from public.partners p where p.user_id = auth.uid()) then
    raise exception '공동명의 장부가 아닙니다' using errcode = '42501';
  end if;
  if jsonb_typeof(payload) <> 'object' then
    raise exception '장부 형식이 올바르지 않습니다';
  end if;
  select l.data, l.updated_at into cur_data, cur_at from public.ledgers l where l.user_id = owner for update;
  if cur_at is not null and base is distinct from cur_at then
    return query select false, cur_data, cur_at;
    return;
  end if;
  insert into public.ledgers (user_id, data, updated_at) values (owner, payload - '_joint', now())
  on conflict (user_id) do update set data = excluded.data, updated_at = excluded.updated_at;
  return query select true, null::jsonb, l.updated_at from public.ledgers l where l.user_id = owner;
end;
$$;
revoke execute on function public.save_joint_ledger(jsonb, timestamptz) from public, anon;
grant execute on function public.save_joint_ledger(jsonb, timestamptz) to authenticated;

-- 공동명의 풀기 (해제·탈퇴 때): 두 원장 모두에게 현재 공동 장부를 복사하고, 개인 세금 설정을 각자 돌려줍니다
create or replace function public.partners_split(member uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  owner uuid;
  shared jsonb;
  r record;
begin
  select p.ledger_owner into owner from public.partners p where p.user_id = member;
  if owner is null then return; end if;
  select coalesce(l.data, '{}'::jsonb) into shared from public.ledgers l where l.user_id = owner;
  shared := coalesce(shared, '{}'::jsonb);
  for r in select p.user_id from public.partners p where p.ledger_owner = owner loop
    insert into public.ledgers (user_id, data, updated_at)
      values (r.user_id, (shared - 'taxBy') || jsonb_build_object('tax', coalesce(shared -> 'taxBy' -> (r.user_id::text), shared -> 'tax', '{}'::jsonb)), now())
    on conflict (user_id) do update set data = excluded.data, updated_at = now();
  end loop;
  delete from public.partners p where p.ledger_owner = owner;
end;
$$;
revoke execute on function public.partners_split(uuid) from public, anon, authenticated;

-- 관리자: 같은 사업자번호 원장 두 명을 공동명의로 연결 (마스터만)
create or replace function public.admin_link_partners(member_a uuid, member_b uuid, keep uuid, keep_share numeric)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  other uuid;
  biz_a text; biz_b text;
  keep_data jsonb; other_data jsonb;
begin
  if member_a is null or member_b is null or member_a = member_b then
    raise exception '서로 다른 두 회원을 골라 주세요';
  end if;
  if keep is distinct from member_a and keep is distinct from member_b then
    raise exception '공동 장부로 쓸 원장을 골라 주세요';
  end if;
  if keep_share is null or keep_share <= 0 or keep_share >= 100 then
    raise exception '손익분배비율은 0보다 크고 100보다 작아야 합니다';
  end if;
  other := case when keep = member_a then member_b else member_a end;
  select regexp_replace(coalesce(p.business_number, ''), '[^0-9]', '', 'g') into biz_a from public.profiles p where p.user_id = member_a;
  select regexp_replace(coalesce(p.business_number, ''), '[^0-9]', '', 'g') into biz_b from public.profiles p where p.user_id = member_b;
  if coalesce(biz_a, '') = '' or biz_a is distinct from biz_b then
    raise exception '사업자등록번호가 같은 회원만 연결할 수 있습니다';
  end if;
  if (select count(*) from public.profiles p where p.user_id in (member_a, member_b) and p.status = 'approved') < 2 then
    raise exception '두 원장님 모두 가입 승인된 뒤에 연결할 수 있습니다';
  end if;
  if exists (select 1 from public.partners p where p.user_id in (member_a, member_b) or p.ledger_owner in (member_a, member_b)) then
    raise exception '이미 공동명의로 연결된 회원입니다. 먼저 해제해 주세요';
  end if;
  select l.data into keep_data from public.ledgers l where l.user_id = keep;
  select l.data into other_data from public.ledgers l where l.user_id = other;
  insert into public.partners (user_id, ledger_owner, share) values (keep, keep, keep_share), (other, keep, 100 - keep_share);
  insert into public.ledgers (user_id, data, updated_at)
    values (keep, coalesce(keep_data, '{}'::jsonb) || jsonb_build_object('taxBy', jsonb_build_object(
              keep::text, coalesce(keep_data -> 'tax', '{}'::jsonb),
              other::text, coalesce(other_data -> 'tax', '{}'::jsonb))), now())
  on conflict (user_id) do update set data = excluded.data, updated_at = now();
  insert into public.admin_logs (admin_email, action, target_email)
    select me, 'link', u.email from auth.users u where u.id = other;
end;
$$;
revoke execute on function public.admin_link_partners(uuid, uuid, uuid, numeric) from public, anon;
grant execute on function public.admin_link_partners(uuid, uuid, uuid, numeric) to authenticated;

-- 관리자: 손익분배비율 바꾸기 (마스터만)
create or replace function public.admin_set_share(member uuid, member_share numeric)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  owner uuid;
begin
  select p.ledger_owner into owner from public.partners p where p.user_id = member;
  if owner is null then
    raise exception '공동명의로 연결된 회원이 아닙니다';
  end if;
  if member_share is null or member_share <= 0 or member_share >= 100 then
    raise exception '손익분배비율은 0보다 크고 100보다 작아야 합니다';
  end if;
  update public.partners p set share = case when p.user_id = member then member_share else 100 - member_share end
    where p.ledger_owner = owner;
  insert into public.admin_logs (admin_email, action, target_email)
    select me, 'share', u.email from auth.users u where u.id = member;
end;
$$;
revoke execute on function public.admin_set_share(uuid, numeric) from public, anon;
grant execute on function public.admin_set_share(uuid, numeric) to authenticated;

-- 관리자: 공동명의 해제 (마스터만, 두 원장 모두 현재 장부를 각자 복사해 가짐)
create or replace function public.admin_unlink_partners(member uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
begin
  if not exists (select 1 from public.partners p where p.user_id = member) then
    raise exception '공동명의로 연결된 회원이 아닙니다';
  end if;
  insert into public.admin_logs (admin_email, action, target_email)
    select me, 'unlink', u.email from auth.users u where u.id = member;
  perform public.partners_split(member);
end;
$$;
revoke execute on function public.admin_unlink_partners(uuid) from public, anon;
grant execute on function public.admin_unlink_partners(uuid) to authenticated;

-- ========== 감가상각 입력 요청 ==========
-- 원장이 '담당자에게 입력 요청'을 누르면 기록하고, 관리자가 리셋을 입력하면 지웁니다
create table if not exists public.dep_requests (
  user_id uuid primary key references auth.users(id) on delete cascade,
  year integer not null,
  requested_at timestamptz not null default now()
);
alter table public.dep_requests enable row level security;
revoke all on table public.dep_requests from anon, authenticated;

create or replace function public.request_dep_input(for_year integer)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.is_approved() or not public.is_current_session() then
    raise exception '승인된 회원만 요청할 수 있습니다' using errcode = '42501';
  end if;
  if for_year is null or for_year < 2000 or for_year > 2100 then
    raise exception '연도가 올바르지 않습니다';
  end if;
  insert into public.dep_requests (user_id, year, requested_at) values (auth.uid(), for_year, now())
  on conflict (user_id) do update set year = excluded.year, requested_at = now();
end;
$$;
revoke execute on function public.request_dep_input(integer) from public, anon;
grant execute on function public.request_dep_input(integer) to authenticated;

-- 요청 지우기 (같은 장부를 쓰는 공동명의 원장 요청도 함께)
create or replace function public.clear_dep_requests(member uuid)
returns void
language sql security definer set search_path = ''
as $$
  delete from public.dep_requests d
  where d.user_id = member
     or d.user_id in (select p.user_id from public.partners p where p.ledger_owner = public.ledger_owner_of(member))
$$;
revoke execute on function public.clear_dep_requests(uuid) from public, anon, authenticated;

-- 관리자: 요청 완료 처리 (마스터 또는 담당 관리자)
create or replace function public.admin_clear_dep_request(target uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
begin
  if public.admin_role() <> 'master' and not exists (
    select 1 from public.member_managers mm where mm.user_id = target and mm.manager_email = me
  ) then
    raise exception '담당 회원의 요청만 처리할 수 있습니다' using errcode = '42501';
  end if;
  perform public.clear_dep_requests(target);
end;
$$;
revoke execute on function public.admin_clear_dep_request(uuid) from public, anon;
grant execute on function public.admin_clear_dep_request(uuid) to authenticated;

-- ========== 새 가입 신청 알림 메일 (마스터에게) ==========
-- Resend API 키는 Supabase Vault에 'resend_api_key' 이름으로 넣어 두어야 보냅니다. 키가 없으면 조용히 건너뜁니다.
-- pg_net은 public이 아닌 extensions 스키마에 둡니다 (Security Advisor: extension_in_public).
-- pg_net은 스키마를 옮길 수 없는 확장이라, 예전 설치로 public에 있으면 지우고 다시 설치합니다.
-- (보내는 중이던 알림 요청 대기열만 사라지고, net.http_post를 부르는 함수는 그대로 동작합니다.)
do $$ begin
  create schema if not exists extensions;
  if exists (
    select 1 from pg_extension e join pg_namespace n on n.oid = e.extnamespace
    where e.extname = 'pg_net' and n.nspname <> 'extensions'
  ) then
    drop extension pg_net;
  end if;
  create extension if not exists pg_net schema extensions;
exception when others then
  raise notice 'pg_net 확장을 켤 수 없어 알림 메일을 보내지 않습니다: %', sqlerrm;
end $$;

create or replace function public.html_text(v text)
returns text
language sql immutable set search_path = ''
as $$
  select replace(replace(replace(replace(coalesce(v, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;'), '"', '&quot;')
$$;

-- 마스터 전원에게 메일 보내기 (보냈으면 true)
create or replace function public.mail_masters(subject text, html text)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  api_key text;
  recipients jsonb;
begin
  select ds.decrypted_secret into api_key from vault.decrypted_secrets ds where ds.name = 'resend_api_key' limit 1;
  if api_key is null or api_key = '' then return false; end if;
  select jsonb_agg(a.email order by a.email) into recipients from public.admins a where a.role = 'master';
  if recipients is null then return false; end if;
  perform net.http_post(
    url := 'https://api.resend.com/emails',
    headers := jsonb_build_object('Authorization', 'Bearer ' || api_key, 'Content-Type', 'application/json'),
    body := jsonb_build_object('from', '택스차트 <no-reply@taxchart.kr>', 'to', recipients, 'subject', subject, 'html', html)
  );
  return true;
exception when others then
  raise warning '알림 메일을 보내지 못했습니다: %', sqlerrm;
  return false;
end;
$$;
revoke execute on function public.mail_masters(text, text) from public, anon, authenticated;

-- 메일은 Resend(국외)를 거치므로 상호·원장 이름·이메일만 넣습니다. 사업자번호·개업일은 관리자 화면에서 확인합니다.
-- 같은 회원이 반복 제출해도 알림은 10분에 한 번, 하루 3통까지만 보냅니다. (메일 한도 보호. 신청 자체는 그대로 접수됩니다)
create table if not exists public.profile_notices (
  user_id uuid not null references auth.users(id) on delete cascade,
  sent_at timestamptz not null default now()
);
create index if not exists profile_notices_user on public.profile_notices (user_id, sent_at);
alter table public.profile_notices enable row level security;
revoke all on table public.profile_notices from anon, authenticated;

create or replace function public.notify_new_profile()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  member_mail text;
begin
  if new.status <> 'pending' then return new; end if;
  if tg_op = 'UPDATE' and old.status = 'pending' and old.submitted_at is not distinct from new.submitted_at then return new; end if;
  if exists (select 1 from public.profile_notices n where n.user_id = new.user_id and n.sent_at > now() - interval '10 minutes')
     or (select count(*) from public.profile_notices n where n.user_id = new.user_id and n.sent_at > now() - interval '1 day') >= 3 then
    return new;
  end if;
  delete from public.profile_notices n where n.user_id = new.user_id and n.sent_at <= now() - interval '1 day';
  insert into public.profile_notices (user_id) values (new.user_id);
  select u.email into member_mail from auth.users u where u.id = new.user_id;
  perform public.mail_masters(
    '[택스차트] 새 가입 신청 · ' || coalesce(new.clinic_name, '') || ' ' || coalesce(new.owner_name, '') || ' 원장',
    '<div style="font-family:''Apple SD Gothic Neo'',''Malgun Gothic'',sans-serif;max-width:480px;padding:20px;color:#14213d">'
    || '<p style="font-size:18px;font-weight:bold;color:#1c2f96;margin:0 0 14px">새 가입 신청이 들어왔습니다</p>'
    || '<table style="font-size:14px;line-height:1.8;border-collapse:collapse">'
    || '<tr><td style="color:#56627a;padding-right:14px">상호</td><td><b>' || public.html_text(new.clinic_name) || '</b></td></tr>'
    || '<tr><td style="color:#56627a;padding-right:14px">원장</td><td>' || public.html_text(new.owner_name) || '</td></tr>'
    || '<tr><td style="color:#56627a;padding-right:14px">이메일</td><td>' || public.html_text(member_mail) || '</td></tr>'
    || '</table>'
    || '<p style="font-size:13px;color:#56627a;margin:12px 0 0">사업자번호와 개업일은 관리자 화면에서 확인해 주세요.</p>'
    || '<p style="margin:20px 0"><a href="https://taxchart.kr/?admin" style="display:inline-block;background:#1c2f96;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:bold">관리자 화면에서 승인하기</a></p>'
    || '<p style="font-size:12px;color:#56627a">택스차트 관리자 알림 · 이 메일은 발신 전용입니다.</p></div>'
  );
  return new;
exception when others then
  return new;   -- 메일이 실패해도 가입 신청은 그대로 진행
end;
$$;
revoke execute on function public.notify_new_profile() from public, anon, authenticated;
drop trigger if exists profiles_notify_new on public.profiles;
create trigger profiles_notify_new after insert or update of status, submitted_at on public.profiles
  for each row execute function public.notify_new_profile();

-- 관리자: 알림 메일 시험 보내기 (마스터만)
create or replace function public.admin_test_notify()
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
begin
  return public.mail_masters('[택스차트] 알림 메일 시험',
    '<p style="font-family:sans-serif;font-size:15px">택스차트 새 가입 알림 메일이 잘 설정되었습니다.</p>');
end;
$$;
revoke execute on function public.admin_test_notify() from public, anon;
grant execute on function public.admin_test_notify() to authenticated;

-- ========== 4. 관리자 기능 ==========
-- 6. 회원 가계부 열람 (마스터·관리자, 기록 남김)
create or replace function public.admin_get_ledger(target uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  result jsonb;
begin
  select l.data into result from public.ledgers l where l.user_id = public.ledger_owner_of(target);
  insert into public.admin_logs (admin_email, action, target_email)
    select me, 'view', u.email from auth.users u where u.id = target;
  return coalesce(result, '{}'::jsonb) || coalesce(public.joint_info(target), '{}'::jsonb);
end;
$$;

-- 7. 회원 가계부 편집 저장 (마스터만, 같은 회원 편집 기록은 10분에 한 번)
create or replace function public.admin_save_ledger(target uuid, payload jsonb)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  target_mail text;
begin
  select u.email into target_mail from auth.users u where u.id = target;
  if target_mail is null then
    raise exception '회원을 찾을 수 없습니다';
  end if;
  if (select l.data -> 'depResets' from public.ledgers l where l.user_id = public.ledger_owner_of(target))
     is distinct from (payload -> 'depResets') then
    perform public.clear_dep_requests(target);
  end if;
  insert into public.ledgers (user_id, data, updated_at) values (public.ledger_owner_of(target), payload - '_joint', now())
  on conflict (user_id) do update set data = excluded.data, updated_at = now();
  if not exists (
    select 1 from public.admin_logs g
    where g.admin_email = me and g.action = 'edit' and g.target_email = target_mail
      and g.at > now() - interval '10 minutes'
  ) then
    insert into public.admin_logs (admin_email, action, target_email) values (me, 'edit', target_mail);
  end if;
end;
$$;

-- 8. 회원 탈퇴 처리 (마스터만, 관리자 계정과 본인은 불가)
create or replace function public.admin_delete_member(target uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  target_mail text;
begin
  select lower(u.email) into target_mail from auth.users u where u.id = target;
  if target_mail is null then
    raise exception '회원을 찾을 수 없습니다';
  end if;
  if target = auth.uid() then
    raise exception '본인 계정은 여기서 탈퇴시킬 수 없습니다';
  end if;
  if exists (select 1 from public.admins a where a.email = target_mail) then
    raise exception '관리자 계정입니다. 먼저 관리자에서 해제하세요';
  end if;
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'delete', target_mail);
  perform public.partners_split(target);
  delete from auth.users where id = target;
end;
$$;

-- 9. 관리자 명단 보기·초대·해제 (마스터만)
drop function if exists public.admin_list_admins();
create function public.admin_list_admins()
returns table (email text, role text, invited_by text, created_at timestamptz, signed_up boolean, name text)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('master');
  return query
    select a.email, a.role, a.invited_by, a.created_at,
           exists (select 1 from auth.users u where lower(u.email) = a.email and u.email_confirmed_at is not null),
           a.name
    from public.admins a
    order by a.role, a.created_at;
end;
$$;

create or replace function public.admin_invite(new_email text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  clean text := lower(trim(new_email));
begin
  if clean !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception '이메일 주소를 확인해 주세요';
  end if;
  if exists (select 1 from public.admins a where a.email = clean) then
    raise exception '이미 관리자로 등록된 이메일입니다';
  end if;
  insert into public.admins (email, role, invited_by) values (clean, 'viewer', me);
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'invite', clean);
end;
$$;

create or replace function public.admin_remove(old_email text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  clean text := lower(trim(old_email));
begin
  if exists (select 1 from public.admins a where a.email = clean and a.role = 'master') then
    raise exception '마스터는 해제할 수 없습니다';
  end if;
  delete from public.admins a where a.email = clean;
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'remove', clean);
end;
$$;

-- 10. 관리자 활동 기록 보기 (마스터만, 최근 200건)
drop function if exists public.admin_recent_logs();
create function public.admin_recent_logs()
returns table (admin_email text, action text, target_email text, at timestamptz, admin_name text, target_name text)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('master');
  return query
    select g.admin_email, g.action, g.target_email, g.at, a.name,
           coalesce(nullif(trim(coalesce(p.clinic_name, '') || ' ' || coalesce(p.owner_name || ' 원장', '')), ''), ta.name)
    from public.admin_logs g
    left join public.admins a on a.email = g.admin_email
    left join auth.users tu on lower(tu.email) = lower(g.target_email)
    left join public.profiles p on p.user_id = tu.id
    left join public.admins ta on ta.email = lower(g.target_email)
    order by g.at desc
    limit 200;
end;
$$;

-- 11. 실행 권한: 로그인한 사람만 호출 가능 (실제 허용 여부는 각 함수 안에서 확인)
revoke execute on function public.admin_role() from public, anon;
revoke execute on function public.admin_require(text) from public, anon, authenticated;
revoke execute on function public.admin_get_ledger(uuid) from public, anon;
revoke execute on function public.admin_save_ledger(uuid, jsonb) from public, anon;
revoke execute on function public.admin_delete_member(uuid) from public, anon;
revoke execute on function public.admin_list_admins() from public, anon;
revoke execute on function public.admin_invite(text) from public, anon;
revoke execute on function public.admin_remove(text) from public, anon;
revoke execute on function public.admin_recent_logs() from public, anon;
grant execute on function public.admin_role() to authenticated;
grant execute on function public.admin_get_ledger(uuid) to authenticated;
grant execute on function public.admin_save_ledger(uuid, jsonb) to authenticated;
grant execute on function public.admin_delete_member(uuid) to authenticated;
grant execute on function public.admin_list_admins() to authenticated;
grant execute on function public.admin_invite(text) to authenticated;
grant execute on function public.admin_remove(text) to authenticated;
grant execute on function public.admin_recent_logs() to authenticated;

-- 감가상각 리셋만 저장: 마스터 또는 그 회원의 담당 관리자 (다른 가계부 내용은 건드리지 않음)
create or replace function public.admin_save_dep_resets(target uuid, resets jsonb)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  target_mail text;
begin
  select u.email into target_mail from auth.users u where u.id = target;
  if target_mail is null then
    raise exception '회원을 찾을 수 없습니다';
  end if;
  if public.admin_role() <> 'master' and not exists (
    select 1 from public.member_managers mm where mm.user_id = target and mm.manager_email = me
  ) then
    raise exception '담당 회원의 감가상각만 입력할 수 있습니다' using errcode = '42501';
  end if;
  if resets is null or jsonb_typeof(resets) <> 'object' then
    raise exception '감가상각 리셋 형식이 올바르지 않습니다';
  end if;
  insert into public.ledgers (user_id, data, updated_at)
    values (public.ledger_owner_of(target), jsonb_build_object('depResets', resets), now())
  on conflict (user_id) do update
    set data = jsonb_set(coalesce(public.ledgers.data, '{}'::jsonb), '{depResets}', resets, true),
        updated_at = now();
  perform public.clear_dep_requests(target);
  if not exists (
    select 1 from public.admin_logs g
    where g.admin_email = me and g.action = 'depreset' and g.target_email = target_mail
      and g.at > now() - interval '10 minutes'
  ) then
    insert into public.admin_logs (admin_email, action, target_email) values (me, 'depreset', target_mail);
  end if;
end;
$$;
revoke execute on function public.admin_save_dep_resets(uuid, jsonb) from public, anon;
grant execute on function public.admin_save_dep_resets(uuid, jsonb) to authenticated;

-- 로그인한 관리자 본인 정보 (권한, 이름)
create or replace function public.admin_me()
returns table (email text, role text, name text)
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
begin
  return query select a.email, a.role, a.name from public.admins a where a.email = me;
end;
$$;
revoke execute on function public.admin_me() from public, anon;
grant execute on function public.admin_me() to authenticated;

-- 관리자 본인 이름 입력·수정
create or replace function public.admin_set_my_name(new_name text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  clean text := trim(coalesce(new_name, ''));
begin
  if char_length(clean) < 1 or char_length(clean) > 30 then
    raise exception '이름을 1~30자로 입력해 주세요';
  end if;
  update public.admins a set name = clean where a.email = me;
end;
$$;
revoke execute on function public.admin_set_my_name(text) from public, anon;
grant execute on function public.admin_set_my_name(text) to authenticated;

-- 담당자 선택용 관리자 이메일 목록 (모든 관리자)
drop function if exists public.admin_manager_choices();
create function public.admin_manager_choices()
returns table (email text, role text, name text)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query select a.email, a.role, a.name from public.admins a order by (a.role = 'master') desc, a.name nulls last, a.email;
end;
$$;
revoke execute on function public.admin_manager_choices() from public, anon;
grant execute on function public.admin_manager_choices() to authenticated;

-- 담당 관리자 지정·교체: 모든 관리자가 아무 관리자나 지정할 수 있음 (기록 남김)
create or replace function public.admin_assign(target uuid, manager text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  my_role text := public.admin_role();
  clean text := nullif(lower(trim(coalesce(manager, ''))), '');
  current_manager text;
  target_mail text;
begin
  select u.email into target_mail from auth.users u where u.id = target;
  if target_mail is null then
    raise exception '회원을 찾을 수 없습니다';
  end if;
  select mm.manager_email into current_manager from public.member_managers mm where mm.user_id = target;
  if clean is not null and not exists (select 1 from public.admins a where a.email = clean) then
    raise exception '관리자로 등록된 이메일이 아닙니다';
  end if;
  if clean is null then
    delete from public.member_managers mm where mm.user_id = target;
  else
    insert into public.member_managers (user_id, manager_email, updated_at) values (target, clean, now())
    on conflict (user_id) do update set manager_email = excluded.manager_email, updated_at = now();
  end if;
  insert into public.admin_logs (admin_email, action, target_email)
  values (me, case when clean is null then 'unassign' else 'assign' end, target_mail);
end;
$$;
revoke execute on function public.admin_assign(uuid, text) from public, anon;
grant execute on function public.admin_assign(uuid, text) to authenticated;

-- 개업일 입력·수정 (마스터만, 이미 승인된 회원의 빈 개업일을 채울 때)
create or replace function public.admin_set_opened(target uuid, opened date)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  target_mail text;
begin
  if opened is not null and (opened < date '1950-01-01' or opened > ((now() at time zone 'Asia/Seoul')::date + interval '2 years')::date) then
    raise exception '개업일을 확인해 주세요';
  end if;
  select u.email into target_mail from auth.users u where u.id = target;
  update public.profiles p set opened_on = opened where p.user_id = target;
  if not found then
    raise exception '제출된 사업장 정보가 없습니다';
  end if;
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'opened', target_mail);
end;
$$;
revoke execute on function public.admin_set_opened(uuid, date) from public, anon;
grant execute on function public.admin_set_opened(uuid, date) to authenticated;

-- 회원 정보 수정 (마스터만): 상호·원장 이름·사업자등록번호·전화번호·개업일. 승인 상태와 가계부는 바뀌지 않습니다.
-- 공동명의로 연결된 회원이면 사업자등록번호는 함께 연결된 원장에게도 똑같이 적용합니다. (같은 사업장이므로)
create or replace function public.admin_update_profile(target uuid, clinic text, owner text, bizno text, tel text, opened date)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  digits text := regexp_replace(coalesce(bizno, ''), '[^0-9]', '', 'g');
  tel_digits text := regexp_replace(coalesce(tel, ''), '[^0-9]', '', 'g');
  biz_formatted text;
  tel_formatted text;
  old_phone text;
  old_opened date;
  target_mail text;
begin
  select p.phone, p.opened_on into old_phone, old_opened from public.profiles p where p.user_id = target for update;
  if not found then
    raise exception '제출된 사업장 정보가 없습니다';
  end if;
  if char_length(trim(coalesce(clinic, ''))) = 0 or char_length(trim(clinic)) > 100 then
    raise exception '상호를 확인해 주세요';
  end if;
  if char_length(trim(coalesce(owner, ''))) = 0 or char_length(trim(owner)) > 50 then
    raise exception '원장 이름을 확인해 주세요';
  end if;
  if char_length(digits) <> 10 then
    raise exception '사업자등록번호는 숫자 10자리입니다';
  end if;
  biz_formatted := substr(digits, 1, 3) || '-' || substr(digits, 4, 2) || '-' || substr(digits, 6, 5);
  -- 예전에 가입해 전화번호·개업일이 비어 있는 회원은 빈 채로 둘 수 있습니다
  if tel_digits = '' and old_phone is null then
    tel_formatted := null;
  elsif tel_digits !~ '^0[0-9]{8,10}$' then
    raise exception '전화번호를 확인해 주세요';
  elsif tel_digits like '02%' then
    tel_formatted := '02-' || substr(tel_digits, 3, char_length(tel_digits) - 6) || '-' || right(tel_digits, 4);
  else
    tel_formatted := substr(tel_digits, 1, 3) || '-' || substr(tel_digits, 4, char_length(tel_digits) - 7) || '-' || right(tel_digits, 4);
  end if;
  if opened is null and old_opened is not null then
    raise exception '개업일을 확인해 주세요';
  end if;
  if opened is not null and (opened < date '1950-01-01' or opened > ((now() at time zone 'Asia/Seoul')::date + interval '2 years')::date) then
    raise exception '개업일을 확인해 주세요';
  end if;
  update public.profiles p set
    clinic_name = trim(clinic), owner_name = trim(owner), business_number = biz_formatted,
    phone = tel_formatted, opened_on = opened
  where p.user_id = target;
  update public.profiles p set business_number = biz_formatted
  where p.user_id <> target and p.user_id in (
    select b.user_id from public.partners a join public.partners b on b.ledger_owner = a.ledger_owner where a.user_id = target);
  select lower(u.email) into target_mail from auth.users u where u.id = target;
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'profile', target_mail);
end;
$$;
revoke execute on function public.admin_update_profile(uuid, text, text, text, text, date) from public, anon;
grant execute on function public.admin_update_profile(uuid, text, text, text, text, date) to authenticated;

-- ========== 5. 소득률 분석 ==========
drop function if exists public.admin_all_ledgers();
create function public.admin_all_ledgers()
returns table (user_id uuid, email text, clinic_name text, owner_name text, status text, ledger jsonb, opened_on date)
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
begin
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'summary', '전체 회원');
  return query
    select u.id, u.email::text, p.clinic_name,
           case when pt.user_id is null then p.owner_name
                else p.owner_name || ' · ' || coalesce((select op.owner_name from public.partners o join public.profiles op on op.user_id = o.user_id
                                                     where o.ledger_owner = l.user_id and o.user_id <> l.user_id), '') || ' (공동)' end,
           p.status, l.data || coalesce(public.joint_info(l.user_id), '{}'::jsonb), p.opened_on
    from public.ledgers l
    join auth.users u on u.id = l.user_id
    left join public.profiles p on p.user_id = l.user_id
    left join public.partners pt on pt.user_id = l.user_id
    where not exists (select 1 from public.partners x where x.user_id = l.user_id and x.ledger_owner <> l.user_id);
end;
$$;
revoke execute on function public.admin_all_ledgers() from public, anon;
grant execute on function public.admin_all_ledgers() to authenticated;

-- 사용 현황: 날짜별 (관리자 계정 제외, 한국 시간 기준)
create or replace function public.admin_usage_daily(days integer default 30)
returns table (day date, login_users integer, logins integer, input_users integer, saves integer)
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  today date := (now() at time zone 'Asia/Seoul')::date;
  n integer := least(greatest(coalesce(days, 30), 1), 366);
begin
  return query
    select d::date,
           count(*) filter (where ud.logins > 0)::integer,
           coalesce(sum(ud.logins), 0)::integer,
           count(*) filter (where ud.saves > 0)::integer,
           coalesce(sum(ud.saves), 0)::integer
    from generate_series(today - (n - 1), today, interval '1 day') d
    left join (
      select x.* from public.usage_daily x
      join auth.users u on u.id = x.user_id
      where not exists (select 1 from public.admins a where a.email = lower(u.email))
    ) ud on ud.day = d::date
    group by d
    order by d desc;
end;
$$;
revoke execute on function public.admin_usage_daily(integer) from public, anon;
grant execute on function public.admin_usage_daily(integer) to authenticated;

-- 사용 현황 요약: 승인 회원 중 최근 N일 안에 입력·로그인한 회원 수
create or replace function public.admin_usage_summary()
returns table (approved integer, input7 integer, input30 integer, input90 integer, login7 integer, login30 integer, tracking_since date)
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  today date := (now() at time zone 'Asia/Seoul')::date;
begin
  return query
    with members as (
      select p.user_id from public.profiles p
      join auth.users u on u.id = p.user_id
      where p.status = 'approved' and not exists (select 1 from public.admins a where a.email = lower(u.email))
    ), act as (
      select ud.user_id,
             max(ud.day) filter (where ud.saves > 0) as last_input,
             max(ud.day) filter (where ud.logins > 0) as last_login
      from public.usage_daily ud join members m on m.user_id = ud.user_id
      group by ud.user_id
    )
    select (select count(*) from members)::integer,
           (select count(*) from act where last_input > today - 7)::integer,
           (select count(*) from act where last_input > today - 30)::integer,
           (select count(*) from act where last_input > today - 90)::integer,
           (select count(*) from act where last_login > today - 7)::integer,
           (select count(*) from act where last_login > today - 30)::integer,
           (select min(ud.day) from public.usage_daily ud);
end;
$$;
revoke execute on function public.admin_usage_summary() from public, anon;
grant execute on function public.admin_usage_summary() to authenticated;

-- ========== 6. 회원 탈퇴 ==========
-- 회원 탈퇴: 로그인한 본인 계정만 삭제합니다. 가계부(ledgers)는 계정과 함께 자동 삭제됩니다.
create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  perform public.partners_split(auth.uid());
  delete from auth.users where id = auth.uid();
end;
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- ========== 2단계 인증(구글 OTP) 서버 검사 ==========
-- OTP를 등록한 계정은 OTP까지 통과한 로그인(aal2)이어야 장부·사업장 정보에 접근 가능
create or replace function public.mfa_ok()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
$$;
revoke execute on function public.mfa_ok() from public, anon;
grant execute on function public.mfa_ok() to authenticated;

-- 승인 여부 (가계부 보안 규칙에서 사용) + 2단계 인증 확인
create or replace function public.is_approved()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.mfa_ok() and exists (
    select 1 from public.profiles p
    where p.user_id = auth.uid() and p.status = 'approved'
  )
$$;

-- 사업장 정보도 OTP 확인 후에만 읽기
drop policy if exists "2단계 인증 확인" on public.profiles;
create policy "2단계 인증 확인" on public.profiles
  as restrictive for select to authenticated
  using ((select public.mfa_ok()));

-- 관리자: 2단계 인증(aal2) 필수
create or replace function public.admin_require(need text)
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare
  my_role text := public.admin_role();
  my_email text;
begin
  if my_role is null or (need = 'master' and my_role <> 'master') then
    raise exception '관리자 권한이 없습니다' using errcode = '42501';
  end if;
  if coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2' then
    raise exception '관리자는 2단계 인증(구글 OTP)을 거쳐야 합니다' using errcode = '42501';
  end if;
  if not public.is_current_session() then
    raise exception '다른 기기에서 로그인되어 이 기기의 권한이 끝났습니다' using errcode = '42501';
  end if;
  select lower(u.email) into my_email from auth.users u where u.id = auth.uid();
  return my_email;
end;
$$;

-- 회원 탈퇴도 OTP 확인 후에만, 그리고 최근 10분 안에 비밀번호를 다시 확인한 로그인에서만
create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  if not public.mfa_ok() then
    raise exception '2단계 인증을 먼저 해 주세요';
  end if;
  if not public.is_current_session() then
    raise exception '다른 기기에서 로그인되어 이 기기에서는 탈퇴할 수 없습니다' using errcode = '42501';
  end if;
  -- amr: 이 로그인에서 거친 인증 방법과 시각 (Supabase가 로그인 토큰에 넣음)
  if not exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(auth.jwt() -> 'amr') = 'array' then auth.jwt() -> 'amr' else '[]'::jsonb end) m
    where m ->> 'method' = 'password'
      and to_timestamp((m ->> 'timestamp')::double precision) > now() - interval '10 minutes'
  ) then
    raise exception '화면을 새로고침한 뒤 비밀번호를 다시 확인하고 탈퇴해 주세요' using errcode = '42501';
  end if;
  perform public.partners_split(auth.uid());
  delete from auth.users where id = auth.uid();
end;
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- 마스터: 휴대폰 분실 등으로 OTP를 초기화 (관리 기록에 남김)
create or replace function public.admin_reset_mfa(target_email text)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('master');
  target uuid;
  removed integer;
begin
  select u.id into target from auth.users u where lower(u.email) = lower(trim(target_email));
  if target is null then
    raise exception '해당 이메일로 가입한 계정이 없습니다';
  end if;
  delete from auth.mfa_factors f where f.user_id = target;
  get diagnostics removed = row_count;
  if removed > 0 then
    insert into public.admin_logs (admin_email, action, target_email) values (me, 'mfareset', lower(trim(target_email)));
  end if;
  return removed;
end;
$$;
revoke execute on function public.admin_reset_mfa(text) from public, anon;
grant execute on function public.admin_reset_mfa(text) to authenticated;

-- ========== 보안 점검 후 권한 정리 (2026-12-17) ==========
-- 가계부 표: 외부인(anon)은 아무 권한 없음, 회원은 읽기·만들기·수정만 (지우기·비우기 권한 없음)
revoke all on table public.ledgers from anon, authenticated;
grant select, insert, update on table public.ledgers to authenticated;
-- 사업장 정보 표: 회원은 읽기만 (제출·수정은 submit_profile 함수로만)
revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
-- 내부용 함수는 외부인이 부르지 못하게
revoke execute on function public.html_text(text) from public, anon;
revoke execute on function public.mfa_ok() from public, anon;

-- ========== 약관 동의 기록 (2027-01-06 약관부터) ==========
-- 회원이 새 버전에 동의할 때마다 한 줄씩 쌓입니다. 탈퇴하면 함께 삭제됩니다.
create table if not exists public.member_consents (
  user_id uuid not null references auth.users(id) on delete cascade,
  policy_version text not null,
  agreed_at timestamptz not null default now(),
  primary key (user_id, policy_version)
);
alter table public.member_consents enable row level security;
revoke all on table public.member_consents from anon, authenticated;

-- 절세 상담·안내(광고성 정보 포함) 선택 동의. 켜고 끌 때마다 한 줄씩 쌓이고, 가장 마지막 줄이 지금 상태입니다.
create table if not exists public.member_ad_consents (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  ads boolean not null,
  changed_at timestamptz not null default now()
);
create index if not exists member_ad_consents_user on public.member_ad_consents (user_id, id desc);
alter table public.member_ad_consents enable row level security;
revoke all on table public.member_ad_consents from anon, authenticated;

-- 내 동의 상태: version 동의한 최근 약관, ads 선택 동의 여부(고른 적 없으면 null), ads_at 고른 때
drop function if exists public.my_consent();
create function public.my_consent()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mfa_ok() then
    raise exception '로그인이 필요합니다' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'version', (select max(c.policy_version) from public.member_consents c where c.user_id = auth.uid()),
    'ads', (select a.ads from public.member_ad_consents a where a.user_id = auth.uid() order by a.id desc limit 1),
    'ads_at', (select a.changed_at from public.member_ad_consents a where a.user_id = auth.uid() order by a.id desc limit 1));
end;
$$;
revoke execute on function public.my_consent() from public, anon;
grant execute on function public.my_consent() to authenticated;

-- 선택 동의 켜기·끄기 (상태가 바뀔 때만 기록)
create or replace function public.save_ad_consent(ads boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mfa_ok() or not public.is_current_session() then
    raise exception '로그인과 현재 기기 확인이 필요합니다' using errcode = '42501';
  end if;
  if save_ad_consent.ads is null then
    raise exception '동의 내용을 확인해 주세요';
  end if;
  if save_ad_consent.ads is distinct from
     (select a.ads from public.member_ad_consents a where a.user_id = auth.uid() order by a.id desc limit 1) then
    -- 켜기만 하루 20번으로 제한합니다. 끄기(수신 거부)는 언제나 됩니다.
    if save_ad_consent.ads and (select count(*) from public.member_ad_consents a
         where a.user_id = auth.uid() and a.ads and a.changed_at > now() - interval '1 day') >= 20 then
      raise exception '오늘은 설정을 너무 많이 바꾸셨습니다. 내일 다시 시도해 주세요';
    end if;
    insert into public.member_ad_consents (user_id, ads) values (auth.uid(), save_ad_consent.ads);
  end if;
end;
$$;
revoke execute on function public.save_ad_consent(boolean) from public, anon;
grant execute on function public.save_ad_consent(boolean) to authenticated;

-- 약관 동의와 선택 동의를 함께 기록
drop function if exists public.save_consent(text);
create or replace function public.save_consent(policy_version text, ads boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mfa_ok() or not public.is_current_session() then
    raise exception '로그인과 현재 기기 확인이 필요합니다' using errcode = '42501';
  end if;
  if save_consent.policy_version is distinct from '2027-01-06' then
    raise exception '동의 내용을 확인해 주세요';
  end if;
  perform public.save_ad_consent(save_consent.ads);
  insert into public.member_consents values (auth.uid(), save_consent.policy_version)
  on conflict do nothing;
end;
$$;
revoke execute on function public.save_consent(text, boolean) from public, anon;
grant execute on function public.save_consent(text, boolean) to authenticated;

-- 관리자: 회원별 최근 약관 버전과 선택 동의. ad_agreed가 true인 회원에게만 상담·안내 메시지를 보낼 수 있습니다.
drop function if exists public.admin_consents();
create function public.admin_consents()
returns table (user_id uuid, policy_version text, ad_agreed boolean, ad_changed_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query
    select coalesce(c.uid, a.uid), c.ver, coalesce(a.ads, false), a.at
    from (select mc.user_id as uid, max(mc.policy_version) as ver from public.member_consents mc group by mc.user_id) c
    full join (select distinct on (ma.user_id) ma.user_id as uid, ma.ads, ma.changed_at as at
               from public.member_ad_consents ma order by ma.user_id, ma.id desc) a on a.uid = c.uid
    order by 1;
end;
$$;
revoke execute on function public.admin_consents() from public, anon;
grant execute on function public.admin_consents() to authenticated;

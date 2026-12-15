-- 택스차트 관리자 기능
-- Supabase 대시보드 → SQL Editor 에 통째로 붙여넣고 Run 을 누르세요. (setup.sql 다음에 한 번)
-- 관리자 권한은 모두 이 파일의 함수 안에서 서버가 확인합니다. 화면을 조작해도 권한 없는 사람은 데이터를 받을 수 없습니다.

-- 1. 관리자 명단 (master: 마스터, viewer: 읽기 전용 관리자)
create table if not exists public.admins (
  email text primary key check (email = lower(email)),
  role text not null check (role in ('master','viewer')),
  invited_by text,
  created_at timestamptz not null default now()
);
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
  select lower(u.email) into my_email from auth.users u where u.id = auth.uid();
  return my_email;
end;
$$;

-- 5. 회원 목록 (마스터·관리자)
create or replace function public.admin_list_members()
returns table (user_id uuid, email text, joined_at timestamptz, last_sign_in_at timestamptz,
               confirmed boolean, saved_at timestamptz, admin_role text)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query
    select u.id, u.email::text, u.created_at, u.last_sign_in_at,
           u.email_confirmed_at is not null, l.updated_at, a.role
    from auth.users u
    left join public.ledgers l on l.user_id = u.id
    left join public.admins a on a.email = lower(u.email)
    order by u.created_at desc;
end;
$$;

-- 6. 회원 가계부 열람 (마스터·관리자, 기록 남김)
create or replace function public.admin_get_ledger(target uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
  result jsonb;
begin
  select l.data into result from public.ledgers l where l.user_id = target;
  insert into public.admin_logs (admin_email, action, target_email)
    select me, 'view', u.email from auth.users u where u.id = target;
  return coalesce(result, '{}'::jsonb);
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
  insert into public.ledgers (user_id, data, updated_at) values (target, payload, now())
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
  delete from auth.users where id = target;
end;
$$;

-- 9. 관리자 명단 보기·초대·해제 (마스터만)
create or replace function public.admin_list_admins()
returns table (email text, role text, invited_by text, created_at timestamptz, signed_up boolean)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('master');
  return query
    select a.email, a.role, a.invited_by, a.created_at,
           exists (select 1 from auth.users u where lower(u.email) = a.email and u.email_confirmed_at is not null)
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
create or replace function public.admin_recent_logs()
returns table (admin_email text, action text, target_email text, at timestamptz)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('master');
  return query
    select g.admin_email, g.action, g.target_email, g.at
    from public.admin_logs g
    order by g.at desc
    limit 200;
end;
$$;

-- 11. 실행 권한: 로그인한 사람만 호출 가능 (실제 허용 여부는 각 함수 안에서 확인)
revoke execute on function public.admin_role() from public, anon;
revoke execute on function public.admin_require(text) from public, anon, authenticated;
revoke execute on function public.admin_list_members() from public, anon;
revoke execute on function public.admin_get_ledger(uuid) from public, anon;
revoke execute on function public.admin_save_ledger(uuid, jsonb) from public, anon;
revoke execute on function public.admin_delete_member(uuid) from public, anon;
revoke execute on function public.admin_list_admins() from public, anon;
revoke execute on function public.admin_invite(text) from public, anon;
revoke execute on function public.admin_remove(text) from public, anon;
revoke execute on function public.admin_recent_logs() from public, anon;
grant execute on function public.admin_role() to authenticated;
grant execute on function public.admin_list_members() to authenticated;
grant execute on function public.admin_get_ledger(uuid) to authenticated;
grant execute on function public.admin_save_ledger(uuid, jsonb) to authenticated;
grant execute on function public.admin_delete_member(uuid) to authenticated;
grant execute on function public.admin_list_admins() to authenticated;
grant execute on function public.admin_invite(text) to authenticated;
grant execute on function public.admin_remove(text) to authenticated;
grant execute on function public.admin_recent_logs() to authenticated;

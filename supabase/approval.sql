-- 택스차트 가입 승인제
-- Supabase 대시보드 → SQL Editor 에 통째로 붙여넣고 Run 을 누르세요. (setup.sql, admin.sql 다음에 한 번)
-- 회원은 사업장 정보를 제출하고, 마스터가 승인해야 가계부를 읽고 쓸 수 있습니다. 승인 여부는 서버가 확인합니다.

-- 1. 회원 사업장 정보
create table if not exists public.profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  clinic_name text not null check (char_length(clinic_name) between 1 and 100),
  owner_name text not null check (char_length(owner_name) between 1 and 50),
  business_number text not null check (business_number ~ '^[0-9]{3}-[0-9]{2}-[0-9]{5}$'),
  phone text not null check (phone ~ '^0[0-9]{1,2}-[0-9]{3,4}-[0-9]{4}$'),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  reject_reason text,
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by text
);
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

-- 3. 가계부 보안 규칙: 본인 + 승인된 회원만
drop policy if exists "본인 가계부 읽기" on public.ledgers;
create policy "본인 가계부 읽기" on public.ledgers
  for select to authenticated
  using ((select auth.uid()) = user_id and (select public.is_approved()));

drop policy if exists "본인 가계부 만들기" on public.ledgers;
create policy "본인 가계부 만들기" on public.ledgers
  for insert to authenticated
  with check ((select auth.uid()) = user_id and (select public.is_approved()));

drop policy if exists "본인 가계부 수정" on public.ledgers;
create policy "본인 가계부 수정" on public.ledgers
  for update to authenticated
  using ((select auth.uid()) = user_id and (select public.is_approved()))
  with check ((select auth.uid()) = user_id and (select public.is_approved()));

-- 4. 회원이 사업장 정보 제출 (처음 제출 또는 반려 후 다시 제출)
drop function if exists public.submit_profile(text, text, text);
create or replace function public.submit_profile(clinic text, owner text, bizno text, tel text)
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
  if char_length(trim(coalesce(clinic, ''))) = 0 or char_length(trim(clinic)) > 100 then
    raise exception '한의원 이름을 확인해 주세요';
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
  if tel_digits like '02%' then
    tel_formatted := '02-' || substr(tel_digits, 3, char_length(tel_digits) - 6) || '-' || right(tel_digits, 4);
  else
    tel_formatted := substr(tel_digits, 1, 3) || '-' || substr(tel_digits, 4, char_length(tel_digits) - 7) || '-' || right(tel_digits, 4);
  end if;
  select p.status into current_status from public.profiles p where p.user_id = auth.uid();
  if current_status = 'approved' then
    raise exception '이미 승인된 회원입니다';
  end if;
  insert into public.profiles (user_id, clinic_name, owner_name, business_number, phone, status, reject_reason, submitted_at, reviewed_at, reviewed_by)
  values (auth.uid(), trim(clinic), trim(owner),
          substr(digits, 1, 3) || '-' || substr(digits, 4, 2) || '-' || substr(digits, 6, 5),
          tel_formatted, 'pending', null, now(), null, null)
  on conflict (user_id) do update set
    clinic_name = excluded.clinic_name, owner_name = excluded.owner_name,
    business_number = excluded.business_number, phone = excluded.phone, status = 'pending',
    reject_reason = null, submitted_at = now(), reviewed_at = null, reviewed_by = null;
end;
$$;
revoke execute on function public.submit_profile(text, text, text, text) from public, anon;
grant execute on function public.submit_profile(text, text, text, text) to authenticated;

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

-- 6. 회원 목록에 사업장 정보 추가 (기존 함수를 바꿉니다)
drop function if exists public.admin_list_members();
create function public.admin_list_members()
returns table (user_id uuid, email text, joined_at timestamptz, last_sign_in_at timestamptz,
               confirmed boolean, saved_at timestamptz, admin_role text,
               clinic_name text, owner_name text, business_number text, phone text,
               status text, reject_reason text, submitted_at timestamptz, reviewed_at timestamptz)
language plpgsql security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query
    select u.id, u.email::text, u.created_at, u.last_sign_in_at,
           u.email_confirmed_at is not null, l.updated_at, a.role,
           p.clinic_name, p.owner_name, p.business_number, p.phone,
           p.status, p.reject_reason, p.submitted_at, p.reviewed_at
    from auth.users u
    left join public.ledgers l on l.user_id = u.id
    left join public.admins a on a.email = lower(u.email)
    left join public.profiles p on p.user_id = u.id
    order by (p.status = 'pending') desc nulls last, u.created_at desc;
end;
$$;
revoke execute on function public.admin_list_members() from public, anon;
grant execute on function public.admin_list_members() to authenticated;

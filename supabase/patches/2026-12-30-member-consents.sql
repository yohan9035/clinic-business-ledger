-- 2026-12-30 약관 동의 기록 추가 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 회원 정보와 가계부는 바뀌지 않습니다.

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

-- 내가 동의한 가장 최근 약관 버전
create or replace function public.my_consent()
returns text
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mfa_ok() then
    raise exception '로그인이 필요합니다' using errcode = '42501';
  end if;
  return (select max(c.policy_version) from public.member_consents c where c.user_id = auth.uid());
end;
$$;
revoke execute on function public.my_consent() from public, anon;
grant execute on function public.my_consent() to authenticated;

create or replace function public.save_consent(policy_version text)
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
  insert into public.member_consents values (auth.uid(), save_consent.policy_version)
  on conflict do nothing;
end;
$$;
revoke execute on function public.save_consent(text) from public, anon;
grant execute on function public.save_consent(text) to authenticated;

-- 관리자: 회원별로 동의한 가장 최근 약관 버전
create or replace function public.admin_consents()
returns table (user_id uuid, policy_version text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query select c.user_id, max(c.policy_version) from public.member_consents c group by c.user_id;
end;
$$;
revoke execute on function public.admin_consents() from public, anon;
grant execute on function public.admin_consents() to authenticated;

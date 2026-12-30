-- 2026-12-30 약관·광고 수신 동의 기록 추가 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 회원 정보와 가계부는 바뀌지 않습니다.

-- ========== 약관·광고 수신 동의 기록 (2027-01-06 약관부터) ==========
-- 동의하거나 광고 수신을 바꿀 때마다 한 줄씩 쌓입니다. 가장 최근 줄이 지금 상태입니다. 탈퇴하면 함께 삭제됩니다.
create table if not exists public.member_consents (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  policy_version text not null,
  ads boolean not null,
  agreed_at timestamptz not null default now()
);
create index if not exists member_consents_user on public.member_consents (user_id, id desc);
alter table public.member_consents enable row level security;
revoke all on table public.member_consents from anon, authenticated;

create or replace function public.my_consent()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.mfa_ok() then
    raise exception '로그인이 필요합니다' using errcode = '42501';
  end if;
  return (select jsonb_build_object('version', c.policy_version, 'ads', c.ads)
          from public.member_consents c where c.user_id = auth.uid() order by c.id desc limit 1);
end;
$$;
revoke execute on function public.my_consent() from public, anon;
grant execute on function public.my_consent() to authenticated;

create or replace function public.save_consent(policy_version text, ads boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  last public.member_consents;
begin
  if auth.uid() is null or not public.mfa_ok() or not public.is_current_session() then
    raise exception '로그인과 현재 기기 확인이 필요합니다' using errcode = '42501';
  end if;
  if save_consent.policy_version is distinct from '2027-01-06' or save_consent.ads is null then
    raise exception '동의 내용을 확인해 주세요';
  end if;
  select * into last from public.member_consents c where c.user_id = auth.uid() order by c.id desc limit 1;
  if found and last.policy_version = save_consent.policy_version and last.ads = save_consent.ads then
    return;
  end if;
  insert into public.member_consents (user_id, policy_version, ads)
  values (auth.uid(), save_consent.policy_version, save_consent.ads);
end;
$$;
revoke execute on function public.save_consent(text, boolean) from public, anon;
grant execute on function public.save_consent(text, boolean) to authenticated;

-- 관리자: 회원별 현재 동의 상태. ads_at은 지금의 광고 수신 상태가 된 날입니다.
create or replace function public.admin_consents()
returns table (user_id uuid, policy_version text, ads boolean, ads_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform public.admin_require('viewer');
  return query
    select distinct on (c.user_id) c.user_id, c.policy_version, c.ads,
      (select min(s.agreed_at) from public.member_consents s
        where s.user_id = c.user_id and s.ads = c.ads
          and s.id > coalesce((select max(o.id) from public.member_consents o where o.user_id = c.user_id and o.ads <> c.ads), 0))
    from public.member_consents c
    order by c.user_id, c.id desc;
end;
$$;
revoke execute on function public.admin_consents() from public, anon;
grant execute on function public.admin_consents() to authenticated;

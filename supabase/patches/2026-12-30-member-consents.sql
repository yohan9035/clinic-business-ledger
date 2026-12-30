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

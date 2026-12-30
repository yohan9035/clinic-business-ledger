-- 2026-12-30 보안 보강 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 회원 정보와 가계부는 바뀌지 않습니다.
-- 순서: 새 회원 탈퇴 창이 사이트에 먼저 올라간 뒤에 실행합니다.

-- ========== 1. 가입 신청 알림 메일 횟수 제한 ==========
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

-- ========== 2. 선택 동의 기록이 끝없이 쌓이지 않게 ==========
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

-- ========== 3. 회원 탈퇴는 비밀번호를 다시 확인한 뒤에만 ==========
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

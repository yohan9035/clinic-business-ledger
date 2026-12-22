-- 2026-12-22 가입 알림 메일 정보 줄이기 + 관리 기록 2년 보관 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 회원 정보와 가계부는 바뀌지 않습니다.

-- 1. 가입 신청 알림 메일에서 사업자번호와 개업일을 뺍니다
create or replace function public.notify_new_profile()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  member_mail text;
begin
  if new.status <> 'pending' then return new; end if;
  if tg_op = 'UPDATE' and old.status = 'pending' and old.submitted_at is not distinct from new.submitted_at then return new; end if;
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

-- 2. 2년이 지난 관리 기록 자동 삭제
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

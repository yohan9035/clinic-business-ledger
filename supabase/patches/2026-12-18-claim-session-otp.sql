-- 2026-12-18 로그인 순서 보강 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 데이터는 바뀌지 않고 claim_session 함수 하나만 바뀝니다.
-- OTP를 등록한 계정은 OTP까지 통과해야 '이 기기'로 등록됩니다. OTP 미등록 계정은 그대로입니다.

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

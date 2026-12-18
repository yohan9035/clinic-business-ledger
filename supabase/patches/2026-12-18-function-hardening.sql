-- 2026-12-18 함수 보안 보강 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 데이터는 바뀌지 않고 함수 3개만 최신으로 바뀝니다.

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
  perform public.partners_split(auth.uid());
  delete from auth.users where id = auth.uid();
end;
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

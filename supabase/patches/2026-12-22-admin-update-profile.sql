-- 2026-12-22 관리자(마스터)가 회원 정보를 바로 수정하는 기능 추가 (운영 DB에 한 번 실행)
-- Supabase 대시보드 → SQL Editor → New query 에 이 파일 내용을 통째로 붙여넣고 Run 을 누르세요.
-- 여러 번 실행해도 안전합니다. 실행만으로는 회원 정보와 가계부가 바뀌지 않습니다.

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

-- 새 기능을 바로 쓸 수 있도록 알립니다
notify pgrst, 'reload schema';

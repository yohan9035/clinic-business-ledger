-- 택스차트 소득률 분석 (관리자·마스터)
-- Supabase 대시보드 → SQL Editor 에 통째로 붙여넣고 Run 을 누르세요. (approval.sql 다음에 한 번)
-- 전체 회원의 가계부를 한 번에 불러옵니다. 부를 때마다 관리 기록에 남습니다.

create or replace function public.admin_all_ledgers()
returns table (user_id uuid, email text, clinic_name text, owner_name text, status text, ledger jsonb)
language plpgsql security definer set search_path = ''
as $$
declare
  me text := public.admin_require('viewer');
begin
  insert into public.admin_logs (admin_email, action, target_email) values (me, 'summary', '전체 회원');
  return query
    select u.id, u.email::text, p.clinic_name, p.owner_name, p.status, l.data
    from public.ledgers l
    join auth.users u on u.id = l.user_id
    left join public.profiles p on p.user_id = l.user_id;
end;
$$;
revoke execute on function public.admin_all_ledgers() from public, anon;
grant execute on function public.admin_all_ledgers() to authenticated;

-- 택스차트: 회원별 가계부 저장 테이블
-- Supabase 대시보드 → SQL Editor 에 통째로 붙여넣고 Run 을 누르세요. (한 번만)

create table if not exists public.ledgers (
  user_id uuid primary key references auth.users(id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  -- 한 사람의 데이터가 비정상적으로 커지는 것을 막습니다 (약 1MB).
  constraint ledgers_data_size check (pg_column_size(data) < 1000000)
);

-- 로그인한 사용자에게 표 사용 권한을 줍니다. (어느 줄을 볼 수 있는지는 아래 RLS가 정합니다)
grant usage on schema public to authenticated;
grant select, insert, update on table public.ledgers to authenticated;

-- 보안 규칙(RLS): 로그인한 사람은 자기 가계부만 읽고 쓸 수 있습니다.
alter table public.ledgers enable row level security;

drop policy if exists "본인 가계부 읽기" on public.ledgers;
create policy "본인 가계부 읽기" on public.ledgers
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "본인 가계부 만들기" on public.ledgers;
create policy "본인 가계부 만들기" on public.ledgers
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "본인 가계부 수정" on public.ledgers;
create policy "본인 가계부 수정" on public.ledgers
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- 회원 탈퇴: 로그인한 본인 계정만 삭제합니다. 가계부(ledgers)는 계정과 함께 자동 삭제됩니다.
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
  delete from auth.users where id = auth.uid();
end;
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

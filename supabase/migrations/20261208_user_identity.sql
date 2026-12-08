-- 2026-12-08: 이메일만으로 가입일 · 서버 Day 를 돌려주는 RPC (사번 노출 없음).
-- 배경: 아이폰 홈 화면 앱은 사파리와 localStorage 가 따로라, 쿠키로 복원된 프로필에 가입일/사번이 없었다.
--       사번이 없으면 get_membership_status(email, emp) 가 실패해 서버 Day 를 못 받아 Day 1 에 영영 갇혔다 (Day 1 신고 3건).
--       mainboard 는 이 함수가 없어도 서버 기록의 가장 이른 시각으로 가입일을 대신 채우지만, 이 함수가 있으면 정확한 값을 쓴다.
-- Supabase SQL Editor 에서 실행.
create or replace function get_user_identity(p_email text)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'signup_date', u.signup_date,
    'real_day', u.real_day,
    'day_in_company', u.day_in_company,
    'cohort', u.cohort
  )
  from users u
  where lower(u.email) = lower(trim(p_email))
  limit 1;
$$;
grant execute on function get_user_identity(text) to anon, authenticated;

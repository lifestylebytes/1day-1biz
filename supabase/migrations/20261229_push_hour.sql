-- ============================================================
-- 웹 푸시 받을 시각 (2026-12-29)
--   users.push_hour : 회원이 고른 시각 (한국 시간 0~23). NULL = 기본(저녁 7시).
--   push-send 함수가 매시 정각에 돌면서 그 시각 회원 중 "오늘 아직 일정을 안 끝낸" 회원에게만 진도별 문구를 보낸다.
--
-- 실행: Supabase Dashboard > SQL Editor > 전체 붙여넣기 > RUN
-- 그 뒤 할 일:
--   1) supabase functions deploy push-send --no-verify-jwt
--   2) Cron Jobs 의 daily-evening-push 일정을 "0 10 * * *" 에서 "0 * * * *" (매시 정각)으로 바꾼다.
--      안 바꾸면 저녁 7시로 둔 회원만 받는다 (지금과 같은 시각).
-- ============================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS push_hour INT;

CREATE OR REPLACE FUNCTION set_push_hour(p_email TEXT, p_hour INT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_hour INT;
BEGIN
  IF p_email IS NULL THEN RAISE EXCEPTION 'invalid args'; END IF;
  IF p_hour IS NOT NULL AND (p_hour < 0 OR p_hour > 23) THEN RAISE EXCEPTION 'invalid hour'; END IF;
  UPDATE users SET push_hour = p_hour, updated_at = NOW()
   WHERE lower(email) = lower(p_email)
  RETURNING push_hour INTO v_hour;
  IF NOT FOUND THEN RAISE EXCEPTION 'user not found'; END IF;
  RETURN jsonb_build_object('ok', true, 'hour', v_hour);
END;
$$;
GRANT EXECUTE ON FUNCTION set_push_hour(TEXT, INT) TO anon, authenticated;

CREATE OR REPLACE FUNCTION get_push_hour(p_email TEXT)
RETURNS JSONB
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object('hour', push_hour) FROM users WHERE lower(email) = lower(p_email) LIMIT 1;
$$;
GRANT EXECUTE ON FUNCTION get_push_hour(TEXT) TO anon, authenticated;

-- 확인용: SELECT get_push_hour('본인 이메일');

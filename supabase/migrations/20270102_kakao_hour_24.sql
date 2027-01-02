-- 2027-01-02: 카톡 출근 알림 시각을 0~23시 전부 저장할 수 있게 한다.
--   화면은 9/13 부터 24시간을 다 보여주는데 set_kakao_notify 가 6~22시만 받아서, 밤 11시~새벽 5시를 고르면 "저장에 실패했어요" 가 떴다.
--   해외 번호는 현지 아침이 한국 밤/새벽이라(예: 뉴욕 오전 9시 = 한국 밤 11시) 더 자주 걸린다.
-- 실행: Supabase 대시보드 > SQL Editor 에 통째로 붙여넣고 Run. 여러 번 돌려도 된다.
DO $do$
DECLARE d TEXT;
BEGIN
  SELECT pg_get_functiondef('public.set_kakao_notify(text,text,int)'::regprocedure) INTO d;
  d := replace(d, 'p_hour < 6 OR p_hour > 22', 'p_hour < 0 OR p_hour > 23');
  d := replace(d, 'hour must be 6..22', 'hour must be 0..23');
  EXECUTE d;
END $do$;
-- 결과가 true 면 정상
SELECT position('p_hour < 0 OR p_hour > 23' IN pg_get_functiondef('public.set_kakao_notify(text,text,int)'::regprocedure)) > 0 AS ok;

-- 2026-12-24: 카톡 출근 알림을 해외 번호로도 받을 수 있게 한다.
--   한국 번호는 예전 그대로 "01012345678" 로 저장한다.
--   해외 번호는 "+<국가번호>-<국가번호 뺀 숫자>" 로 저장한다. 예) +81-9012345678
--   (kakao-daily 가 이 꼴을 보고 솔라피에 country 를 따로 넘긴다)
-- 실행: Supabase 대시보드 > SQL Editor 에 통째로 붙여넣고 Run. 여러 번 돌려도 된다.

CREATE OR REPLACE FUNCTION _normalize_phone(p TEXT)
RETURNS TEXT LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v TEXT := btrim(COALESCE(p, ''));
  m TEXT[];
  cc TEXT;
  nat TEXT;
BEGIN
  IF v = '' THEN RETURN NULL; END IF;
  IF left(v, 1) <> '+' THEN
    RETURN _normalize_kr_phone(v);
  END IF;
  m := regexp_match(v, '^\+(\d{1,4})[\s-]+(.+)$');
  IF m IS NULL THEN RETURN NULL; END IF;
  cc := m[1];
  nat := regexp_replace(regexp_replace(m[2], '\D', '', 'g'), '^0+', '');
  IF cc = '82' THEN
    RETURN _normalize_kr_phone('0' || nat);
  END IF;
  IF cc ~ '^[1-9]\d{0,3}$' AND nat ~ '^\d{6,13}$' THEN
    RETURN '+' || cc || '-' || nat;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION set_kakao_notify(p_email TEXT, p_phone TEXT, p_hour INT)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_phone TEXT;
  v_row users;
BEGIN
  IF p_email IS NULL OR p_email = '' THEN
    RAISE EXCEPTION 'invalid email';
  END IF;
  IF p_hour IS NOT NULL AND (p_hour < 6 OR p_hour > 22) THEN
    RAISE EXCEPTION 'hour must be 6..22';
  END IF;

  v_phone := _normalize_phone(p_phone);
  IF p_phone IS NOT NULL AND p_phone <> '' AND v_phone IS NULL THEN
    RAISE EXCEPTION 'invalid phone';
  END IF;
  -- 알림을 켜려면 전화번호가 (기존이든 새로든) 있어야 함
  IF p_hour IS NOT NULL AND v_phone IS NULL THEN
    SELECT phone INTO v_phone FROM users WHERE email = p_email;
    IF v_phone IS NULL THEN
      RAISE EXCEPTION 'phone required';
    END IF;
  END IF;

  UPDATE users SET
    phone = COALESCE(v_phone, phone),
    kakao_notify_hour = p_hour,
    kakao_notify_updated_at = NOW(),
    updated_at = NOW()
  WHERE email = p_email
  RETURNING * INTO v_row;

  IF v_row.email IS NULL THEN
    RAISE EXCEPTION 'user not found';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'phone_masked', CASE WHEN v_row.phone IS NULL THEN NULL
                         ELSE left(v_row.phone, 3) || '****' || right(v_row.phone, 4) END,
    'hour', v_row.kakao_notify_hour
  );
END;
$$;
GRANT EXECUTE ON FUNCTION set_kakao_notify(TEXT, TEXT, INT) TO anon, authenticated;

-- 확인용 (실행 후 따로 돌려보기). 결과가 차례로 01012345678 / +81-9012345678 / 01012345678 / NULL 이면 정상.
-- SELECT _normalize_phone('010-1234-5678'), _normalize_phone('+81-09012345678'), _normalize_phone('+82 10-1234-5678'), _normalize_phone('+81');

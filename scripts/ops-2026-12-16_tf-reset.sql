-- 2026-12-16 다른 TF 로 학습한 Day 를 '건너뛴 Day' 로 되돌리기 (운영자 수동 실행)
-- 전제: supabase/migrations/20261216_tf_reset_carry.sql 실행 완료 + 회원 화면 _TF_SYNC_LIVE = true 라이브 완료.
--       (라이브 전에 실행하면 회원 기기의 옛 TF 값이 서버를 다시 덮는다)
-- 이메일은 파일에 적지 않는다. 실행할 때 <회원A>, <회원B> 자리에 직접 넣는다.

-- 0) 실행 전 확인: 지울 Day 의 단어가 맞는지
select day, word, submitted_at from submissions where email = '<회원A>' and day in (131, 132) order by day;   -- proofread, paper trail 이어야 함
select day, word, submitted_at from submissions where email = '<회원B>' and day between 123 and 128 order by day;   -- 문서 TF 3~8일차 단어여야 함

-- 1) 회원A: 서버 TF 는 이미 협상(nego) · 수료 [meeting]. Day 131·132 (문서 11·12) 를 보관함으로 옮기고 지움
select reset_progress_day('<회원A>', 131, 'docs', 11, '다른 TF(문서)로 학습한 Day, 협상 11일차로 다시 학습', 'jiheun');
select reset_progress_day('<회원A>', 132, 'docs', 12, '다른 TF(문서)로 학습한 Day, 협상 12일차로 다시 학습', 'jiheun');

-- 2) 회원B: 서버 TF 를 피플(people) 로, 수료 [nego] 유지. Day 123~128 (문서 3~8) 을 보관함으로 옮기고 지움
update users set tf_track = 'people' where email = '<회원B>';
select reset_progress_day('<회원B>', d, 'docs', d - 120, '다른 TF(문서)로 학습한 Day, 피플 ' || (d - 120) || '일차로 다시 학습', 'jiheun')
from generate_series(123, 128) d;

-- 3) 실행 후 확인
select email, day, reset_at, old_words from progress_resets order by email, day;
select email, src_day, track, tf_day, word, studied_at from progress_carry order by email, src_day;
select email, tf_track, tf_done from users where email in ('<회원A>', '<회원B>');

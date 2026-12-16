-- 2026-12-16 이월: 보관함(progress_carry)의 학습 기록을 회원이 그 TF 를 고를 때 해당 Day 에 넣는다.
-- 앱(TF 신청서)이 서버 저장에 성공한 직후 apply_tf_carry 를 부른다. 출근 달력은 이월 Day 를 따로 표시한다.
-- 정책 (12/16 결정): 이월 Day 는 EXP · 복지P 없음, 연속 출근은 완주로 인정, 출근 달력에 '이월' 표시.

begin;

-- 1) 이월 실행. p_first_day = 이 TF 의 1일차 Day (91 + 30 × 이미 수료한 TF 수)
create or replace function apply_tf_carry(p_email text, p_track text, p_first_day int)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  c progress_carry; v_email text; d int; v_mark jsonb; out jsonb := '[]'::jsonb;
begin
  if p_email is null or p_track is null or p_first_day is null or p_first_day < 91 then return out; end if;
  select email into v_email from users where lower(email) = lower(p_email) limit 1;
  if v_email is null then return out; end if;
  for c in select * from progress_carry where lower(email) = lower(p_email) and track = p_track and applied_day is null order by tf_day loop
    d := p_first_day + c.tf_day - 1;
    -- 그 Day 를 이미 한 기록이 있으면 넣지 않는다 (회원이 직접 한 학습이 우선)
    if exists (select 1 from _done_days(v_email) x where x.day = d) then continue; end if;
    v_mark := jsonb_build_object('from_day', c.src_day, 'track', c.track, 'tf_day', c.tf_day, 'word', c.word, 'studied_at', c.studied_at, 'carry_id', c.id);
    insert into task_progress(email, day, tasks)
    values (v_email, d, '{"checkin":true,"mission":true,"scenario":true,"wrapup":true}'::jsonb || jsonb_build_object('_carry', v_mark))
    on conflict (email, day) do update set tasks = task_progress.tasks || excluded.tasks, updated_at = now();
    if c.submission is not null and coalesce(c.submission->>'answer_text', '') <> '' then
      insert into submissions(email, day, word, scenario_id, answer_text, mc_choice, mentor_feedback, meta, submitted_at)
      values (v_email, d, c.submission->>'word', c.submission->>'scenario_id', c.submission->>'answer_text', c.submission->>'mc_choice',
              coalesce(c.submission->'mentor_feedback', '{}'::jsonb),
              coalesce(c.submission->'meta', '{}'::jsonb) || jsonb_build_object('_carry', v_mark),
              coalesce(_ts_or_null(c.submission->>'submitted_at'), now()))
      on conflict (email, day) do nothing;
    end if;
    if c.journal is not null and coalesce(c.journal->>'text', '') <> '' then
      insert into journals(email, day, text, saved_at, first_saved_at)
      values (v_email, d, c.journal->>'text', coalesce(_ts_or_null(c.journal->>'saved_at'), now()), coalesce(_ts_or_null(c.journal->>'first_saved_at'), now()))
      on conflict (email, day) do nothing;
    end if;
    if c.notes is not null then
      insert into notes(email, day, text, label, kind)
      select v_email, d, n->>'text', n->>'label', n->>'kind' from jsonb_array_elements(c.notes) n where coalesce(n->>'text', '') <> ''
      on conflict (email, day, text) do nothing;
    end if;
    -- EXP 는 넣지 않는다: 앱이 _carry 표시가 있는 Day 는 EXP · 복지P 를 주지 않는다 (exp_events 에 task:<day> 키가 생기면 출근 날짜 복원이 그 시각을 학습일로 오해한다)
    update progress_carry set applied_day = d, applied_at = now() where id = c.id;
    out := out || jsonb_build_array(jsonb_build_object('day', d, 'tf_day', c.tf_day, 'word', c.word, 'carry', v_mark));
  end loop;
  return out;
end; $$;
grant execute on function apply_tf_carry(text, text, int) to anon, authenticated;

-- 2) 출근 달력: 이월 Day 는 시각 없이(at = null) carry 표시와 함께 보낸다. 나머지는 12/16 운영 DB 정의 그대로
create or replace function public.get_attendance_calendar(p_email text)
returns jsonb language sql stable security definer set search_path to 'public' as $function$
with done as (
  select day from submissions s where lower(s.email) = lower(p_email) and coalesce(s.answer_text, '') <> ''
  union select day from journals j where lower(j.email) = lower(p_email) and coalesce(j.text, '') <> ''
  union select day from task_progress tp where lower(tp.email) = lower(p_email) and _tp_done_count(tp.tasks) >= 4
), dd as (
  select d.day, tp.completed_at, j.first_saved_at, (tp.tasks ? '_carry') as carry, tp.tasks->'_carry' as carry_info,
    (select min(coalesce(s.submitted_at, s.updated_at)) from submissions s where lower(s.email) = lower(p_email) and s.day = d.day and coalesce(s.answer_text, '') <> '') as sub_at
  from done d
  left join task_progress tp on lower(tp.email) = lower(p_email) and tp.day = d.day
  left join journals j on lower(j.email) = lower(p_email) and j.day = d.day and coalesce(j.text, '') <> ''
)
select jsonb_build_object(
  'signup', (select signup_date from users where lower(email) = lower(p_email) limit 1),
  'days', (select coalesce(jsonb_agg(
      case when coalesce(carry, false) then
        jsonb_build_object('day', day, 'at', null, 'src', 'carry', 'carry', true,
                           'from_day', carry_info->'from_day', 'track', carry_info->'track', 'tf_day', carry_info->'tf_day', 'studied_at', carry_info->'studied_at')
      else
        jsonb_build_object('day', day, 'at', coalesce(completed_at, first_saved_at, sub_at),
                           'src', case when completed_at is not null then 'server' when first_saved_at is not null then 'journal' when sub_at is not null then 'submission' end)
      end order by day), '[]'::jsonb) from dd),
  'att', (select coalesce(jsonb_agg(distinct substr(e.key, 5)), '[]'::jsonb) from exp_events e where e.email = lower(p_email) and e.key like 'att:____-__-__'),
  'items', (select coalesce(jsonb_agg(jsonb_build_object('item', item, 'dates', dates, 'used_at', used_at) order by used_at), '[]'::jsonb) from item_uses where lower(email) = lower(p_email)),
  'acts', (select coalesce(jsonb_agg(jsonb_build_object('day', day, 'activity', activity, 'at', at, 'client_at', client_at, 'detail', detail) order by day, at), '[]'::jsonb) from activity_log where lower(email) = lower(p_email))
);
$function$;

commit;

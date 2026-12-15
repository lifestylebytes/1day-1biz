-- 2026-12-16 TF 진도 정리: 보관함(progress_carry) · 삭제 명단(progress_resets) · 서버 막기
--
-- 왜: 기기 2대를 쓰는 회원이 기기마다 다른 TF 로 학습해서, 원래 TF 의 Day 칸에 다른 TF 기록이 들어갔다.
--     그 Day 를 '건너뛴 Day' 로 되돌리고(기록 삭제), 다른 TF 기록은 보관함에 옮겨 나중에 그 TF 를 고를 때 이월한다.
--     서버에서 지워도 회원 기기에 남은 옛 기록이 접속 때 다시 올라오므로, 삭제 명단 기준 시각 이전 기록은 서버가 버린다.
--
-- 실행: Supabase SQL Editor 에서 이 파일 전체를 한 번 실행. 회원 화면 동작은 바뀌지 않는다
--       (삭제 명단이 비어 있으면 아래 막기는 아무 일도 하지 않는다).
-- 되돌리기: 맨 아래 '되돌리기' 주석의 SQL.

begin;

-- 1) 삭제 명단: 누구의 몇 Day 를 언제 지웠는지 + 지운 기록을 알아볼 단서(단어·일지·노트 원문)
create table if not exists progress_resets (
  id          bigserial primary key,
  email       text not null,
  day         int  not null,
  reset_at    timestamptz not null default now(),
  old_words   text[] not null default '{}',
  old_journal text,
  old_notes   text[] not null default '{}',
  reason      text,
  created_by  text
);
create index if not exists idx_progress_resets_email_day on progress_resets (lower(email), day);
alter table progress_resets enable row level security;   -- 정책 없음 = 직접 접근 불가, 아래 함수로만

-- 2) 보관함: 지운 Day 의 원래 기록 전체 + 어느 TF 몇 일차였는지. 나중에 그 TF 를 고르면 applied_* 를 채운다
create table if not exists progress_carry (
  id          bigserial primary key,
  email       text not null,
  src_day     int  not null,
  track       text not null,
  tf_day      int  not null,
  word        text,
  submission  jsonb,
  journal     jsonb,
  task        jsonb,
  notes       jsonb,
  activity    jsonb,
  studied_at  timestamptz,
  created_at  timestamptz not null default now(),
  applied_day int,
  applied_at  timestamptz
);
create index if not exists idx_progress_carry_email on progress_carry (lower(email), track, tf_day);
alter table progress_carry enable row level security;

-- 3) 도우미
create or replace function _reset_of(p_email text, p_day int)
returns progress_resets language sql stable set search_path to 'public' as $$
  select * from progress_resets where lower(email) = lower(p_email) and day = p_day order by reset_at desc limit 1;
$$;
create or replace function _ts_or_null(p text)
returns timestamptz language plpgsql immutable as $$
begin return p::timestamptz; exception when others then return null; end;
$$;

-- 4) 앱이 접속 때 읽는 삭제 명단 (기기 정리용)
create or replace function get_progress_resets(p_email text)
returns table (day int, reset_at timestamptz, old_words text[])
language sql stable security definer set search_path to 'public' as $$
  select r.day, max(r.reset_at), array_agg(distinct w) filter (where w is not null)
  from progress_resets r left join lateral unnest(r.old_words) w on true
  where lower(r.email) = lower(p_email)
  group by r.day;
$$;
grant execute on function get_progress_resets(text) to anon, authenticated;

-- 5) 서버 막기: 기존 저장 함수 5개에 '옛 기록이면 버림' 만 앞에 추가. 나머지 본문은 12/16 운영 DB 정의 그대로
create or replace function public.save_task_progress(p_email text, p_day integer, p_tasks jsonb, p_done_at timestamp with time zone default null::timestamp with time zone)
returns task_progress language plpgsql security definer set search_path to 'public' as $function$
declare r task_progress; was_done boolean := false; rs progress_resets;
begin
  if p_email is null or p_day is null then raise exception 'invalid input'; end if;
  -- ★ 2026-12-16 삭제 명단: 지운 Day 를 '옛 완주 시각' 으로 다시 완주시키려는 저장은 버린다 (새로 한 학습은 시각이 기준 이후라 통과)
  rs := _reset_of(p_email, p_day);
  if rs.id is not null and _tp_done_count(p_tasks) >= 4 and (p_done_at is null or p_done_at < rs.reset_at) then
    select * into r from task_progress tp where tp.email = p_email and tp.day = p_day;
    return r;
  end if;
  select _tp_done_count(tp.tasks) >= 4 into was_done from task_progress tp where tp.email = p_email and tp.day = p_day;
  was_done := coalesce(was_done, false);
  insert into task_progress(email, day, tasks) values (p_email, p_day, coalesce(p_tasks, '{}'::jsonb))
  on conflict (email, day) do update set tasks = task_progress.tasks || excluded.tasks, updated_at = now()
  returning * into r;
  if not was_done and r.completed_at is null and _tp_done_count(r.tasks) >= 4 then
    update task_progress set completed_at = case
      when p_done_at is null then now()
      when p_done_at < now() - interval '48 hours' then null
      when p_done_at <= now() + interval '5 minutes' then least(p_done_at, now())
      else now() end
    where email = p_email and day = p_day returning * into r;
  elsif r.completed_at is not null and _tp_done_count(r.tasks) < 4 then
    update task_progress set completed_at = null where email = p_email and day = p_day returning * into r;
  end if;
  return r;
end; $function$;

create or replace function public.save_journal(p_email text, p_day integer, p_text text)
returns journals language plpgsql security definer set search_path to 'public' as $function$
declare r journals; rs progress_resets;
begin
  if p_email is null or p_day is null or coalesce(p_text,'') = '' then raise exception 'invalid input'; end if;
  -- ★ 2026-12-16 삭제 명단: 지운 일지와 같은 글이 다시 오면 버린다
  rs := _reset_of(p_email, p_day);
  if rs.id is not null and rs.old_journal is not null and trim(p_text) = trim(rs.old_journal) then
    select * into r from journals j where j.email = p_email and j.day = p_day;
    return r;
  end if;
  insert into journals(email, day, text) values (p_email, p_day, p_text)
  on conflict (email, day) do update set text = excluded.text, saved_at = now()
  returning * into r;
  return r;
end; $function$;

create or replace function public.save_submission(p_email text, p_day integer, p_payload jsonb)
returns submissions language plpgsql security definer set search_path to 'public' as $function$
declare r submissions; rs progress_resets;
begin
  if p_email is null or p_day is null or coalesce(p_payload->>'answer_text','') = '' then
    raise exception 'invalid input: email, day, answer_text required';
  end if;
  -- ★ 2026-12-16 삭제 명단: 지운 단어(proofread 등)의 문장이거나 기준 시각 이전에 쓴 문장이면 버린다
  rs := _reset_of(p_email, p_day);
  if rs.id is not null and (
       lower(trim(coalesce(p_payload->>'word',''))) = any(rs.old_words)
       or _ts_or_null(p_payload->'meta'->>'submittedAt') < rs.reset_at) then
    select * into r from submissions s where s.email = p_email and s.day = p_day;
    return r;
  end if;
  insert into submissions_history(email, day, answer_text, payload) values (p_email, p_day, p_payload->>'answer_text', p_payload);
  insert into submissions(email, day, word, scenario_id, answer_text, mc_choice, mentor_feedback, meta)
  values (p_email, p_day, p_payload->>'word', p_payload->>'scenario_id', p_payload->>'answer_text', p_payload->>'mc_choice',
          coalesce(p_payload->'mentor_feedback', '{}'::jsonb), coalesce(p_payload->'meta', '{}'::jsonb))
  on conflict (email, day) do update set word = excluded.word, scenario_id = excluded.scenario_id, answer_text = excluded.answer_text,
    mc_choice = excluded.mc_choice, mentor_feedback = excluded.mentor_feedback, meta = excluded.meta, updated_at = now()
  returning * into r;
  return r;
end; $function$;

create or replace function public.log_activity(p_email text, p_day integer, p_activity text, p_at timestamp with time zone default null::timestamp with time zone, p_detail jsonb default null::jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare rs progress_resets;
begin
  if p_email is null or p_day is null or p_day < 1 or p_day > 400
     or p_activity not in ('checkin', 'scenario', 'slot3', 'wrapup', 'review_quiz', 'pre_write') then
    return jsonb_build_object('ok', false);
  end if;
  -- ★ 2026-12-16 삭제 명단: 기준 시각 이전 활동 기록이 다시 오면 버린다
  rs := _reset_of(p_email, p_day);
  if rs.id is not null and p_at is not null and p_at < rs.reset_at then
    return jsonb_build_object('ok', true, 'skipped', 'reset');
  end if;
  insert into activity_log(email, day, activity, at, client_at, detail)
  values (lower(p_email), p_day, p_activity,
          case when p_at is not null and p_at <= now() + interval '5 minutes' and p_at >= now() - interval '48 hours' then least(p_at, now()) else now() end,
          p_at, p_detail)
  on conflict do nothing;
  return jsonb_build_object('ok', true);
end; $function$;

create or replace function public.save_note(p_email text, p_day integer, p_text text, p_label text, p_kind text)
returns notes language plpgsql security definer set search_path to 'public' as $function$
declare r notes; rs progress_resets;
begin
  if p_email is null or p_day is null or coalesce(p_text,'') = '' then raise exception 'invalid input'; end if;
  -- ★ 2026-12-16 삭제 명단: 지운 노트와 같은 글이 다시 오면 버린다
  rs := _reset_of(p_email, p_day);
  if rs.id is not null and p_text = any(rs.old_notes) then
    select * into r from notes n where n.email = p_email and n.day = p_day and n.text = p_text;
    return r;
  end if;
  insert into notes(email, day, text, label, kind) values (p_email, p_day, p_text, p_label, p_kind)
  on conflict (email, day, text) do update set label = excluded.label, kind = excluded.kind
  returning * into r;
  return r;
end; $function$;

-- 6) 운영자용: 한 Day 를 보관함으로 옮기고 삭제 명단에 올린 뒤 지운다 (SQL Editor 에서만 실행)
--    p_track / p_tf_day = 그 Day 에 실제로 학습한 TF 와 일차 (예: 'docs', 11)
create or replace function reset_progress_day(p_email text, p_day int, p_track text, p_tf_day int, p_reason text, p_by text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  v_at timestamptz := now();
  s submissions; j journals; t task_progress;
  v_notes jsonb; v_note_texts text[]; v_act jsonb; v_word text; v_carry bigint;
  n_s int; n_j int; n_t int; n_n int; n_a int;
begin
  select * into s from submissions where lower(email) = lower(p_email) and day = p_day;
  select * into j from journals where lower(email) = lower(p_email) and day = p_day;
  select * into t from task_progress where lower(email) = lower(p_email) and day = p_day;
  select jsonb_agg(to_jsonb(n)), array_agg(n.text) into v_notes, v_note_texts from notes n where lower(n.email) = lower(p_email) and n.day = p_day;
  select jsonb_agg(to_jsonb(a) order by a.at) into v_act from activity_log a where lower(a.email) = lower(p_email) and a.day = p_day;
  v_word := nullif(lower(trim(coalesce(s.word, ''))), '');

  insert into progress_carry(email, src_day, track, tf_day, word, submission, journal, task, notes, activity, studied_at)
  values (lower(p_email), p_day, p_track, p_tf_day, v_word,
          case when s.email is null then null else to_jsonb(s) end,
          case when j.email is null then null else to_jsonb(j) end,
          case when t.email is null then null else to_jsonb(t) end,
          v_notes, v_act, coalesce(s.submitted_at, j.first_saved_at, j.saved_at, t.completed_at, t.updated_at))
  returning id into v_carry;

  insert into progress_resets(email, day, reset_at, old_words, old_journal, old_notes, reason, created_by)
  values (lower(p_email), p_day, v_at, case when v_word is null then '{}' else array[v_word] end,
          j.text, coalesce(v_note_texts, '{}'), p_reason, p_by);

  delete from submissions where lower(email) = lower(p_email) and day = p_day;   get diagnostics n_s = row_count;
  delete from journals where lower(email) = lower(p_email) and day = p_day;      get diagnostics n_j = row_count;
  delete from task_progress where lower(email) = lower(p_email) and day = p_day; get diagnostics n_t = row_count;
  delete from notes where lower(email) = lower(p_email) and day = p_day;         get diagnostics n_n = row_count;
  delete from activity_log where lower(email) = lower(p_email) and day = p_day;  get diagnostics n_a = row_count;

  return jsonb_build_object('carry_id', v_carry, 'day', p_day, 'word', v_word, 'reset_at', v_at,
    'deleted', jsonb_build_object('submissions', n_s, 'journals', n_j, 'task_progress', n_t, 'notes', n_n, 'activity_log', n_a));
end; $$;
revoke all on function reset_progress_day(text, int, text, int, text, text) from public, anon, authenticated;

commit;

-- 되돌리기 (필요할 때만): 삭제 명단만 지우면 막기는 바로 꺼진다. 지운 기록은 progress_carry 의 jsonb 에서 복원.
-- delete from progress_resets where email = '<email>' and day = <day>;

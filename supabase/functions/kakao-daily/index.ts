// ============================================================
// 1일1비, 카카오 알림톡 "오늘의 출근 알림" 발송 (솔라피)
// 매시간 정각 Supabase Cron 으로 실행. 지금 KST 시각을 알림 시각으로
// 고른 회원에게만, 그 회원의 오늘 게이트 Day 표현/씬/진도 문장을 채워 보낸다.
//
// 템플릿 (솔라피에 등록한 것과 변수명이 정확히 같아야 함). 두 가지 중 승인된 걸 씀:
//   SOLAPI_TEMPLATE_STYLE=safe (기본) : 고정 문구 + 값만 바뀌는 심사 안전판
//     오늘 상황: #{상황} / 오늘 표현: #{표현} / 열린 Day: Day #{day}
//     더 학습할 수 있는 날: #{밀린}일 / 연속 출근: #{연속}일
//   SOLAPI_TEMPLATE_STYLE=story : 회사 세계관 톤 (#{이름} #{상황} #{표현} #{진도안내})
//   SOLAPI_TEMPLATE_STYLE=plain : 변수 없음 (매일 같은 문구, 첫 승인용)
//   버튼: 출근하기 (웹링크, 템플릿에 고정)
//
// 배포:
//   supabase functions deploy kakao-daily --no-verify-jwt
//
// Secret 등록 (supabase secrets set ...):
//   SOLAPI_API_KEY, SOLAPI_API_SECRET   (솔라피 > 개발/연동 > API Key)
//   SOLAPI_PFID                          (솔라피 > 카카오 > 채널 목록의 발신프로필 ID)
//   SOLAPI_TEMPLATE_ID                   (심사 승인된 템플릿 ID)
//   SOLAPI_FROM                          (선택. 대체문자 발신번호. 없으면 문자 대체발송 안 함)
//   SOLAPI_TEMPLATE_STYLE                (safe | story | plain, 승인된 템플릿에 맞춰. 기본 safe)
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (자동 주입)
//
// Cron 등록 (Dashboard > Database > Cron Jobs):
//   schedule: 0 * * * *   (매시간 정각 UTC = KST 정각)
//   HTTP POST: https://<PROJECT_REF>.supabase.co/functions/v1/kakao-daily
//   Authorization: Bearer <ANON_KEY>
//   x-cron-secret: <CRON_SECRET>   (2026-09-07 부터 필수. 없으면 403)
//
// 테스트 (실제 발송 없이 대상·문구만 보기):
//   ?dry=1              대상자와 채워진 변수만 반환
//   ?hour=9             KST 9시 대상으로 강제 (지금 시각 무시)
//   ?email=a@b.com      그 회원만 (hour 무시)
//   ?force=1            오늘 이미 보냈어도 다시 (테스트용)
// ============================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { SCENARIOS, scenarioFor as _scnFor } from "./scenarios.ts";
import { cronGate } from "../_shared/gate.ts";

const SUPABASE_URL  = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const API_KEY       = Deno.env.get("SOLAPI_API_KEY") || "";
const API_SECRET    = Deno.env.get("SOLAPI_API_SECRET") || "";
const PFID          = Deno.env.get("SOLAPI_PFID") || "";
const TEMPLATE_ID   = Deno.env.get("SOLAPI_TEMPLATE_ID") || "";
const FROM          = Deno.env.get("SOLAPI_FROM") || "";
const STYLE         = (Deno.env.get("SOLAPI_TEMPLATE_STYLE") || "safe").toLowerCase();
const TEMPLATE_ID_ABSENT = Deno.env.get("SOLAPI_TEMPLATE_ID_ABSENT") || "";   // 결근 방지 알림 (별도 템플릿, 검수 후 설정)

const sb = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });

// ── KST 유틸 (mainboard.html 게이트 계산과 같은 기준) ──
const KST_MS = 9 * 60 * 60 * 1000;
function kstDateStr(d: Date): string {
  return new Date(d.getTime() + KST_MS).toISOString().slice(0, 10);
}
function kstHour(d: Date): number {
  return new Date(d.getTime() + KST_MS).getUTCHours();
}
function daysBetweenKST(a: string | Date, b: Date): number {
  const da = Date.parse(kstDateStr(new Date(a)));
  const db = Date.parse(kstDateStr(b));
  return Math.floor((db - da) / 86400000);
}

// ── 게이트: mainboard.html _computeGatedDay 의 서버판 ──
//   열리는 day = floor 에서 시작해 완주한 날은 지나가고, 완주 못 한 첫 날에서 멈춤.
//   완주 = 그날 일지 제출 OR 일정 4개 전부 체크.
//   floor = 게이트 도입(2026-08-16) 전 가입자는 당시 day_in_company, 아니면 1.
const GATE_EPOCH = "2026-08-16";
type Gate = { gated: number; autoDay: number; backlog: number; streak: number };
function computeGate(u: any, doneSet: Set<number>, now: Date): Gate {
  const daysSince = Math.max(0, daysBetweenKST(u.signup_date, now));
  const autoDay = Math.max(1, Math.min(365, daysSince + 1));   // 2026-12-15: 과장~임원 시즌 라이브로 상한 240 -> 365 (앱과 동일)
  const signupKst = kstDateStr(new Date(u.signup_date));
  const floor = signupKst < GATE_EPOCH ? Math.max(1, Number(u.day_in_company) || 1) : 1;
  let d = Math.max(1, Math.min(floor, autoDay));
  while (d < autoDay && doneSet.has(d)) d++;
  // 연속 완주 (열린 day 바로 앞에서부터 거꾸로)
  let streak = 0;
  while (doneSet.has(d - 1 - streak)) streak++;
  return { gated: d, autoDay, backlog: Math.max(0, autoDay - d), streak };
}

// ── 진도 안내 문장 (압박 대신 기회 프레임, 회사 세계관) ──
function progressLine(g: Gate, idleDays: number): string {
  if (idleDays >= 7) return `Day ${g.gated} 책상이 그대로 있어요. 오늘 다시 앉으면 돼요.`;
  if (g.backlog >= 1) return `책상 위에 ${g.backlog}일치 서류가 쌓여 있어요. 오늘 하나만 치워도 돼요.`;
  if (g.streak >= 1) return `${g.streak}일째 개근 중. 오늘 찍으면 ${g.streak + 1}일 연속이에요.`;
  return `Day ${g.gated}. 오늘 출근 도장 찍고 시작해요.`;
}

function scenarioFor(day: number, signupDate?: string, tfTrack?: string | null, tfDone?: unknown) {
  // Day 91+ 는 회원이 고른 TF 트랙(nego|people|docs|meeting)과 완주한 트랙 수로 표현이 정해진다.
  //   트랙 시작 day = 91 + 30 * 완주한 트랙 수.  앱(mainboard.html)의 _tfAnchor 와 같은 식.
  //   ★ 2026-09-13 이전에는 이 구간을 90일 순환으로 "근사"해서 Day 91 -> Day 1, Day 92 -> Day 2 처럼
  //     엉뚱한 단어를 보냈다. 이제는 특정 못 하면 null 을 돌려 보내지 않는다.
  // 첫 주 개정판: 가입일(KST) >= CONTENT_CUTOVER 인 회원은 Day 1~4 가 다른 단어 (scenarios.ts 의 SCENARIOS_V2)
  const signupKst = signupDate ? kstDateStr(new Date(signupDate)) : undefined;
  return _scnFor(day, signupKst, tfTrack, tfDone);
}

// ── 솔라피 HMAC-SHA256 인증 헤더 ──
async function solapiAuth(): Promise<string> {
  const date = new Date().toISOString();
  const salt = crypto.randomUUID().replace(/-/g, "");
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(API_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(date + salt));
  const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
  return `HMAC-SHA256 apiKey=${API_KEY}, date=${date}, salt=${salt}, signature=${hex}`;
}

// 해외 번호 (2026-12-24): users.phone 이 "+81-9012345678" 꼴이면 국가번호를 country 로 따로 보낸다.
//   솔라피 규칙: to 는 "+" 와 국가번호를 뺀 숫자만, country 는 국가번호 (기본 82).
//   해외는 대체문자(LMS)가 안 되므로 disableSms 를 켠다. 카카오톡에 인증된 번호여야 도착한다.
function splitPhone(p: string): { to: string; country?: string } {
  const m = /^\+(\d{1,4})-(\d{6,13})$/.exec(String(p || "").trim());
  if (!m) return { to: String(p || "").replace(/\D/g, "") };
  if (m[1] === "82") return { to: "0" + m[2].replace(/^0+/, "") };
  return { to: m[2], country: m[1] };
}
async function sendAlimtalk(toRaw: string, variables: Record<string, string>, templateId?: string) {
  const { to, country } = splitPhone(toRaw);
  const msg: any = {
    to,
    type: "ATA",
    kakaoOptions: { pfId: PFID, templateId: templateId || TEMPLATE_ID, variables, disableSms: !FROM || !!country },
  };
  if (country) msg.country = country;
  if (FROM) msg.from = FROM;
  const res = await fetch("https://api.solapi.com/messages/v4/send-many/detail", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: await solapiAuth() },
    body: JSON.stringify({ messages: [msg] }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`solapi ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

Deno.serve(async (req) => {
  { const _g = cronGate(req); if (_g) return _g; }  // 크론 비밀키 없으면 거부 (YB-SEC-002)
  try {
    const url = new URL(req.url);
    const dry = url.searchParams.get("dry") === "1";
    const force = url.searchParams.get("force") === "1";
    const onlyEmail = url.searchParams.get("email");
    const now = new Date();
    const hour = url.searchParams.has("hour") ? Number(url.searchParams.get("hour")) : kstHour(now);
    const today = kstDateStr(now);

    if (!dry && (!API_KEY || !API_SECRET || !PFID || !TEMPLATE_ID)) {
      return json({ ok: false, error: "SOLAPI_* secrets missing" }, 500);
    }
    // ★ 결근 방지 모드 (2026-09-14): ?mode=absent  → 그 시각(kakao_absent_hour)에 알림을 신청했고, 오늘 아직 출근 도장이 없는 회원에게만.
    //   별도 템플릿(SOLAPI_TEMPLATE_ID_ABSENT), 별도 로그(kakao_absent_log, 하루 1회). 크론은 같은 함수에 ?mode=absent 로 하나 더.
    if ((url.searchParams.get("mode") || "daily") === "absent") {
      if (!dry && !TEMPLATE_ID_ABSENT) return json({ ok: false, error: "SOLAPI_TEMPLATE_ID_ABSENT missing" }, 500);
      let qa = sb.from("users")
        .select("email, name, phone, signup_date, last_active, day_in_company, kakao_absent_hour, membership_ends_at, withdrawn_at, tf_track, tf_done")
        .not("phone", "is", null).is("withdrawn_at", null);
      qa = onlyEmail ? qa.eq("email", onlyEmail) : qa.eq("kakao_absent_hour", hour);
      const { data: ausers, error: aerr } = await qa;
      if (aerr) throw aerr;
      const aactive = (ausers || []).filter(u => !u.membership_ends_at || new Date(u.membership_ends_at).getTime() > now.getTime());
      if (!aactive.length) return json({ ok: true, mode: "absent", hour, sent: 0, note: "no targets" });
      const aemails = aactive.map(u => u.email);
      const kstStart = new Date(Date.parse(today + "T00:00:00+09:00")).toISOString();
      const [{ data: tp }, { data: alog }, { data: aj }, { data: at }] = await Promise.all([
        sb.from("task_progress").select("email, tasks, updated_at").in("email", aemails).gte("updated_at", kstStart),
        sb.from("kakao_absent_log").select("email").in("email", aemails).eq("sent_date", today),
        sb.from("journals").select("email, day").in("email", aemails),
        sb.from("task_progress").select("email, day, tasks").in("email", aemails),
      ]);
      const checkedIn = new Set((tp || []).filter((t: any) => t.tasks && t.tasks.checkin === true).map((t: any) => t.email));
      const asent = new Set((alog || []).map((l: any) => l.email));
      const adone = new Map<string, Set<number>>();
      const aadd = (e: string, d: number) => { if (!adone.has(e)) adone.set(e, new Set()); adone.get(e)!.add(d); };
      (aj || []).forEach((j: any) => aadd(j.email, Number(j.day)));
      (at || []).forEach((t: any) => { const n = Object.entries(t.tasks || {}).filter(([k, v]) => v && !String(k).startsWith('_')).length; if (n >= 4) aadd(t.email, Number(t.day)); });
      const aresults: any[] = [];
      for (const u of aactive) {
        if (checkedIn.has(u.email)) { aresults.push({ email: u.email, skipped: "already checked in today" }); continue; }
        if (asent.has(u.email) && !force) { aresults.push({ email: u.email, skipped: "already sent today" }); continue; }
        const g = computeGate(u, adone.get(u.email) || new Set(), now);
        const s = scenarioFor(g.gated, u.signup_date, u.tf_track, u.tf_done);
        if (!s) { aresults.push({ email: u.email, day: g.gated, skipped: "no scenario" }); continue; }
        const variables: Record<string, string> = { "#{이름}": u.name || "사원", "#{표현}": s.word, "#{day}": String(g.gated), "#{연속}": String(g.streak) };
        const row = { email: u.email, day: g.gated, word: s.word, variables, streak: g.streak };
        if (dry) { aresults.push({ ...row, status: "dry" }); continue; }
        try {
          const r = await sendAlimtalk(u.phone, variables, TEMPLATE_ID_ABSENT);
          await sb.from("kakao_absent_log").upsert({ email: u.email, sent_date: today, day: g.gated, word: s.word, status: "sent", detail: { groupId: r?.groupInfo?._id || null } }, { onConflict: "email,sent_date" });
          aresults.push({ ...row, status: "sent" });
        } catch (e) {
          await sb.from("kakao_absent_log").upsert({ email: u.email, sent_date: today, day: g.gated, word: s.word, status: "failed", detail: { error: String(e).slice(0, 300) } }, { onConflict: "email,sent_date" });
          aresults.push({ ...row, status: "failed", error: String(e).slice(0, 200) });
        }
      }
      return json({ ok: true, mode: "absent", hour, today, dry, sent: aresults.filter(r => r.status === "sent").length, results: aresults });
    }

    // 1. 대상 회원
    let q = sb.from("users")
      .select("email, name, phone, signup_date, last_active, day_in_company, kakao_notify_hour, membership_ends_at, withdrawn_at, tf_track, tf_done")
      .not("phone", "is", null)
      .is("withdrawn_at", null);
    q = onlyEmail ? q.eq("email", onlyEmail) : q.eq("kakao_notify_hour", hour);
    const { data: users, error } = await q;
    if (error) throw error;
    const active = (users || []).filter(u =>
      !u.membership_ends_at || new Date(u.membership_ends_at).getTime() > now.getTime());
    if (!active.length) return json({ ok: true, hour, sent: 0, note: "no targets" });

    const emails = active.map(u => u.email);

    // 2. 완주 기록 (일지 + 일정 4/4)
    const [{ data: journals }, { data: tasks }, { data: logs }] = await Promise.all([
      sb.from("journals").select("email, day").in("email", emails),
      sb.from("task_progress").select("email, day, tasks").in("email", emails),
      sb.from("kakao_send_log").select("email").in("email", emails).eq("sent_date", today),
    ]);
    const done = new Map<string, Set<number>>();
    const add = (e: string, d: number) => { if (!done.has(e)) done.set(e, new Set()); done.get(e)!.add(d); };
    (journals || []).forEach((j: any) => add(j.email, Number(j.day)));
    (tasks || []).forEach((t: any) => {
      const n = Object.entries(t.tasks || {}).filter(([k, v]) => v && !String(k).startsWith('_')).length;  // _known 같은 메타 키 제외
      if (n >= 4) add(t.email, Number(t.day));
    });
    const already = new Set((logs || []).map((l: any) => l.email));

    // 3. 회원별 변수 채우고 발송
    const results: any[] = [];
    for (const u of active) {
      if (already.has(u.email) && !force) { results.push({ email: u.email, skipped: "already sent today" }); continue; }
      const g = computeGate(u, done.get(u.email) || new Set(), now);
      const idle = daysBetweenKST(u.last_active || u.signup_date, now);
      const s = scenarioFor(g.gated, u.signup_date, u.tf_track, u.tf_done);
      // Day 91+ 인데 TF 트랙을 아직 안 골랐거나 트랙 30일을 다 쓴 경우 = 오늘 표현을 특정할 수 없음.
      // 예전엔 여기서 SCENARIOS 를 되감아 Day 1~ 단어를 잘못 보냈다. 이제는 보내지 않는다.
      if (!s) {
        results.push({ email: u.email, day: g.gated, skipped: "no scenario (TF track missing or finished)", tfTrack: u.tf_track || null });
        continue;
      }
      // #{상황}: 뜻만 짧게 (2026-09-07 운영자 결정: 장면·훅은 길어서 뺀다). 예) 산출물, 납품물
      //   뜻이 없으면 장면 한 줄로 대체. 라벨("오늘 상황:")은 템플릿에 고정이라 내용만 바꾼다.
      //   + 뉘앙스 한 줄(hint, 60자 안쪽). 예) 산출물, 납품물. deliverable은 '결과물' 보다 무거운 단어.
      const meaningKo = (s.meaning || "").trim();
      const hint = ((s as any).hint || "").trim();
      const scene = meaningKo
        ? (hint ? `${meaningKo}. (${hint})` : meaningKo)
        : (s.scene || s.quoteKo || "오늘 회의에서 이 말이 나와요.");
      const variables: Record<string, string> = STYLE === "plain"
        ? {}
        : STYLE === "story"
        ? {
            "#{이름}": u.name || "사원",
            "#{상황}": scene,
            "#{표현}": s.word,
            "#{진도안내}": progressLine(g, idle),
          }
        : {
            "#{이름}": u.name || "사원",
            "#{상황}": scene,
            "#{표현}": s.word,
            "#{day}": String(g.gated),
            "#{밀린}": String(g.backlog),
            "#{연속}": String(g.streak),
          };
      const row = { email: u.email, day: g.gated, word: s.word, variables, backlog: g.backlog, streak: g.streak, idle };
      if (dry) { results.push({ ...row, status: "dry" }); continue; }
      try {
        const r = await sendAlimtalk(u.phone, variables);
        await sb.from("kakao_send_log").upsert(
          { email: u.email, sent_date: today, day: g.gated, word: s.word, status: "sent", detail: { groupId: r?.groupInfo?._id || null } },
          { onConflict: "email,sent_date" });
        results.push({ ...row, status: "sent" });
      } catch (e) {
        await sb.from("kakao_send_log").upsert(
          { email: u.email, sent_date: today, day: g.gated, word: s.word, status: "failed", detail: { error: String(e).slice(0, 300) } },
          { onConflict: "email,sent_date" });
        results.push({ ...row, status: "failed", error: String(e).slice(0, 200) });
      }
    }
    return json({ ok: true, hour, today, dry, sent: results.filter(r => r.status === "sent").length, results });
  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } });
}

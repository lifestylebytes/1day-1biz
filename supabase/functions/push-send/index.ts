// 웹 푸시 발송 (PWA 알림)
// push_subscriptions 테이블의 구독들에게 Web Push를 보낸다.
//
// 두 가지로 쓴다.
//   1) 수동: body 에 { title?, body?, url?, email? } 를 주면 그 문구 그대로. email 을 주면 그 사람에게만, 없으면 전체.
//   2) 자동(크론, body 없음): 2026-12-29 부터 회원 진도에 맞춘 문구를 고른다.
//      - 오늘 일정을 이미 끝낸 회원에게는 보내지 않는다.
//      - 회원이 고른 시각(users.push_hour, 한국 시간 0~23)에만 보낸다. 안 고른 회원은 저녁 7시(19).
//        그래서 크론은 매시 정각(0 * * * *)으로 돌린다. 하루 1번(0 10 * * *)으로 두면 19시로 둔 회원만 받는다.
//      - 문구는 연속 출근 / 어제 빠짐 / 며칠 비움 / 오랜만 / 첫 출근 / 진급 평가 전날과 당일 / 출근 도장만 찍음 으로 나뉜다.
//        압박이나 죄책감 대신 회사 세계관 농담으로. 같은 회원에게 같은 문구가 이어지지 않게 날짜로 돌려 쓴다.
//   자동 모드 확인용: ?dry=1 (보내지 않고 누구에게 무슨 문구가 갈지 반환), ?hour=19 (그 시각인 것처럼),
//                    ?email=a@b.c (그 회원만, 시각과 오늘 완료 여부를 무시), ?force=1 (시각과 오늘 완료 여부를 무시)
//
// 필요한 Secret:
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT(mailto:...)
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (자동 주입됨)
//
// 배포: supabase functions deploy push-send --no-verify-jwt
// 호출: 헤더 x-cron-secret: <CRON_SECRET> 필수 (2026-09-07). 크론 잡 헤더에 추가.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";
import { cronGate } from "../_shared/gate.ts";
import { scenarioFor as _scnFor } from "../kakao-daily/scenarios.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "content-type": "application/json" } });

// em-dash 안전: 본문에 들어갈 수 있는 대시 정리
const clean = (s: string) => String(s || "").replace(/[\u2014\u2013]/g, ", ").trim();

// ── KST 유틸 (kakao-daily 와 같은 기준) ──
const KST_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 86400000;
const kstDateStr = (d: Date) => new Date(d.getTime() + KST_MS).toISOString().slice(0, 10);
const kstHour = (d: Date) => new Date(d.getTime() + KST_MS).getUTCHours();
const dayDiff = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
const addDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * DAY_MS).toISOString().slice(0, 10);
const DEFAULT_HOUR = 19;

// 열린 Day (kakao-daily computeGate 와 같은 식): 완주한 날은 지나가고, 완주 못 한 첫 날에서 멈춘다.
const GATE_EPOCH = "2026-08-16";
function gatedDay(u: any, doneSet: Set<number>, today: string): number {
  const signupKst = kstDateStr(new Date(u.signup_date));
  const autoDay = Math.max(1, Math.min(365, dayDiff(signupKst, today) + 1));
  const floor = signupKst < GATE_EPOCH ? Math.max(1, Number(u.day_in_company) || 1) : 1;
  let d = Math.max(1, Math.min(floor, autoDay));
  while (d < autoDay && doneSet.has(d)) d++;
  return d;
}

type Ctx = { name: string; day: number; word: string; streak: number; idle: number | null; never: boolean; checkedIn: boolean; seed: number };
type Msg = { kind: string; title: string; body: string };
const pick = <T,>(arr: T[], seed: number): T => arr[Math.abs(seed) % arr.length];
// 말투 (2026-12-29 버디님 요청): 외국계 회사의 호들갑스러운 동료가 보내는 느낌. 영어 감탄사를 조금 섞고 느낌표는 넉넉하게.
//   죄책감을 주는 말("실망했어요" 류)은 쓰지 않는다.
const STREAK_LINES: Record<number, string> = {
  3: "OMG 3일이면 이제 진짜 우리 팀이에요!! 자리에 이름표 붙여요!",
  7: "일주일 개근 실화예요?! 팀장님이 벌써 눈여겨보고 있어요!!",
  14: "2주라니, so proud!! 이제 탕비실 간식 위치까지 아는 사람이에요.",
  30: "No way, 30일!! 이 정도면 회사가 사원님한테 출근하는 거예요!!",
  60: "두 달 개근, are you serious?! 자리에 화분 하나 놔도 되겠어요!",
  100: "100일이에요!!! 사내 전설 되기 직전이에요, let's gooo!",
};
function progressMessage(c: Ctx): Msg {
  const tail = c.word ? `\n오늘 표현: ${c.word}` : "";
  const who = c.name ? c.name + "님, " : "";
  if (c.checkedIn) return { kind: "checkedin", title: "☕ 출근 도장 찍은 거 봤어요!", body: "남은 일정만 끝내면 퇴근이에요. Almost there, 3분이면 돼요!" };
  if (c.day === 30 || c.day === 90) return { kind: "eval", title: "📋 오늘 진급 평가 날이에요!!", body: `Day ${c.day} 일정 끝내면 면담이 열려요. You got this!` + tail };
  if (c.day === 29 || c.day === 89) return { kind: "eval-eve", title: "📋 내일 진급 평가예요, 떨려요?!", body: "오늘 표현이 시험에 나올지도 몰라요... 저만 아는 건데, shhh!" + tail };
  if (c.never) return { kind: "first", title: "👋 첫 출근 날이에요, welcome!!", body: who + "오늘은 표현 하나만 받아가면 바로 퇴근이에요. Easy!" + tail };
  if (c.idle != null && c.idle >= 8) return pick<Msg>([
    { kind: "long", title: "🪴 " + who + "오랜만이에요!!", body: "I missed you!! 자리는 그대로고 화분만 엄청 자랐어요." + tail },
    { kind: "long", title: "🪑 의자가 식었어요, come back!", body: `Day ${c.day} 책상 그대로 뒀어요. 오늘 앉기만 하면 돼요, that's it!` },
  ], c.seed);
  if (c.idle != null && c.idle >= 4) return pick<Msg>([
    { kind: "gap", title: "📚 책상에 표현이 쌓였어요!!", body: "근데 no worries, 하나만 치워도 완전 티 나요!" + tail },
    { kind: "gap", title: "📮 자리에 포스트잇 붙여놨어요!", body: "\"천천히 와요, 표현은 안 도망가요!\" from 사수 💛" },
  ], c.seed);
  if (c.idle != null && c.idle >= 2) return pick<Msg>([
    { kind: "missed", title: "☕ 어제 자리가 비어 있었어요!", body: "커피 두 잔 샀는데 제가 다 마셨잖아요... 오늘은 같이 마셔요, okay?" + tail },
    { kind: "missed", title: "👀 어제 어디 갔었어요?!", body: "별일 없었죠? I missed you! 오늘 표현 하나만 보고 가요." + tail },
  ], c.seed);
  if (c.streak >= 1) {
    const next = c.streak + 1;
    if (STREAK_LINES[next]) return { kind: "streak-" + next, title: `🔥 오늘 찍으면 ${next}일 연속이에요!!`, body: STREAK_LINES[next] + tail };
    return pick<Msg>([
      { kind: "streak", title: `🔥 Wait, ${c.streak}일 연속이에요?!`, body: `오늘 찍으면 ${next}일이에요!! 퇴근 전에 도장만 콕 찍고 가요, please!` + tail },
      { kind: "streak", title: `🔥 ${c.streak}일 연속 출근 중!!`, body: "이 기록 너무 아깝잖아요... 3분만요, literally 3분!" + tail },
      { kind: "streak", title: `📌 ${next}일째 도장이 비어 있어요!`, body: "사수가 자리 보고 \"어디 갔지?\" 했대요. 얼른 와요!!" + tail },
    ], c.seed);
  }
  return pick<Msg>([
    { kind: "plain", title: "📋 책상에 표현 올려놨어요!", body: "오늘 거 진짜 자주 쓰는 표현이에요. 3분만 출근해요, please!" + tail },
    { kind: "plain", title: "🌙 아직 출근 전이죠?!", body: "자기 전에 3분이면 충분해요. Quick one!" + tail },
    { kind: "plain", title: "☕ 퇴근 전에 3분만요!", body: "오늘의 표현 하나만 챙겨가요. That's all!" + tail },
  ], c.seed);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  { const _g = cronGate(req); if (_g) return _g; }  // 크론/운영자 비밀키 없으면 거부 (YB-SEC-002)

  try {
    const b = await req.json().catch(() => ({}));
    const url = new URL(req.url);
    const manual = !!(b && (b.title || b.body));
    const linkUrl = String(b?.url || "./index.html");
    const targetEmail = (b?.email || url.searchParams.get("email")) ? String(b?.email || url.searchParams.get("email")).toLowerCase().trim() : null;
    const dry = url.searchParams.get("dry") === "1" || b?.dry === true;
    const force = url.searchParams.get("force") === "1" || b?.force === true;

    const VAPID_PUBLIC = Deno.env.get("VAPID_PUBLIC_KEY") || "";
    const VAPID_PRIVATE = Deno.env.get("VAPID_PRIVATE_KEY") || "";
    const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") || "mailto:youbuddy.co@gmail.com";
    if (!dry && (!VAPID_PUBLIC || !VAPID_PRIVATE)) return json({ ok: false, error: "VAPID 키가 설정되지 않았어요 (Secret 확인)." }, 500);
    if (VAPID_PUBLIC && VAPID_PRIVATE) webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);

    const supa = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    let q = supa.from("push_subscriptions").select("endpoint, subscription, email");
    if (targetEmail) q = q.ilike("email", targetEmail);
    const { data: subs, error } = await q;
    if (error) throw error;

    let sent = 0, removed = 0;
    const errors: string[] = [];
    const sendTo = async (row: any, payload: string) => {
      try { await webpush.sendNotification(row.subscription, payload); sent++; }
      catch (e: any) {
        const code = e?.statusCode;
        // 410 Gone / 404 = 만료되거나 삭제된 구독, 정리
        if (code === 410 || code === 404) { await supa.from("push_subscriptions").delete().eq("endpoint", row.endpoint); removed++; }
        else errors.push(String(code || "") + " " + String(e?.message || e));
      }
    };

    // ── 1) 수동: 문구 그대로 ──
    if (manual) {
      const payload = JSON.stringify({ title: clean(b?.title || "1일1비"), body: clean(b?.body || "오늘의 단어가 도착했어요!"), url: linkUrl });
      if (!dry) for (const row of subs || []) await sendTo(row, payload);
      return json({ ok: true, mode: "manual", dry, sent, removed, total: (subs || []).length, errors: errors.slice(0, 5) });
    }

    // ── 2) 자동: 진도별 문구, 오늘 안 한 회원에게만, 회원이 고른 시각에 ──
    const now = new Date();
    const today = kstDateStr(now);
    const hour = url.searchParams.has("hour") ? Number(url.searchParams.get("hour")) : kstHour(now);
    const byEmail = new Map<string, any[]>();
    (subs || []).forEach((r: any) => { const e = String(r.email || "").toLowerCase().trim(); if (!e) return; if (!byEmail.has(e)) byEmail.set(e, []); byEmail.get(e)!.push(r); });
    const emails = Array.from(byEmail.keys());
    if (!emails.length) return json({ ok: true, mode: "auto", hour, sent: 0, note: "no subscriptions" });

    const baseCols = "email, name, signup_date, day_in_company, membership_ends_at, withdrawn_at, tf_track, tf_done";
    let ures: any = await supa.from("users").select(baseCols + ", push_hour").in("email", emails);
    // push_hour 칸이 아직 없으면(SQL 실행 전) 전원 기본 시각으로 본다
    if (ures.error) ures = await supa.from("users").select(baseCols).in("email", emails);
    if (ures.error) throw ures.error;
    const users = (ures.data || []).filter((u: any) => !u.withdrawn_at && u.signup_date && (!u.membership_ends_at || new Date(u.membership_ends_at).getTime() > now.getTime()));
    const bypass = force || !!targetEmail;
    const targets = users.filter((u: any) => bypass || (u.push_hour == null ? DEFAULT_HOUR : Number(u.push_hour)) === hour);
    if (!targets.length) return json({ ok: true, mode: "auto", hour, sent: 0, note: "no targets this hour", subscribers: emails.length });

    const temails = targets.map((u: any) => u.email);
    const [{ data: journals }, { data: tasks }] = await Promise.all([
      supa.from("journals").select("email, day").in("email", temails),
      supa.from("task_progress").select("email, day, tasks, updated_at, completed_at").in("email", temails),
    ]);
    const done = new Map<string, Set<number>>();      // 완주한 Day
    const dates = new Map<string, Set<string>>();     // 완주한 날짜 (한국 시간)
    const checked = new Set<string>();                // 오늘 출근 도장만 찍은 회원
    const lc = (e: string) => String(e || "").toLowerCase();
    const addDone = (e: string, d: number) => { if (!done.has(e)) done.set(e, new Set()); done.get(e)!.add(d); };
    (journals || []).forEach((j: any) => addDone(lc(j.email), Number(j.day)));
    (tasks || []).forEach((t: any) => {
      const e = lc(t.email);
      const n = Object.entries(t.tasks || {}).filter(([k, v]) => v === true && !String(k).startsWith("_")).length;
      const at = t.completed_at || t.updated_at;
      const d = at ? kstDateStr(new Date(at)) : "";
      if (n >= 4) { addDone(e, Number(t.day)); if (d) { if (!dates.has(e)) dates.set(e, new Set()); dates.get(e)!.add(d); } }
      else if (d === today && t.tasks && t.tasks.checkin === true) checked.add(e);
    });

    const doy = Math.floor(Date.parse(today) / DAY_MS);
    const results: any[] = [];
    for (const u of targets) {
      const e = lc(u.email);
      const ds = dates.get(e) || new Set<string>();
      const dset = done.get(e) || new Set<number>();
      if (ds.has(today) && !bypass) { results.push({ kind: "skip-done-today" }); continue; }
      let last = ""; ds.forEach(d => { if (d > last) last = d; });
      let streak = 0; let cur = addDays(today, -1);
      while (ds.has(cur) && streak < 400) { streak++; cur = addDays(cur, -1); }
      const day = gatedDay(u, dset, today);
      let word = "";
      try { const s: any = _scnFor(day, kstDateStr(new Date(u.signup_date)), u.tf_track, u.tf_done); word = (s && s.word) || ""; } catch (_e) { word = ""; }
      let hash = 0; for (let i = 0; i < e.length; i++) hash = (hash * 31 + e.charCodeAt(i)) % 9973;
      const msg = progressMessage({ name: String(u.name || "").trim().slice(0, 8), day, word, streak, idle: last ? dayDiff(last, today) : null, never: dset.size === 0, checkedIn: checked.has(e), seed: doy + hash });
      const row = { kind: msg.kind, day, streak, title: clean(msg.title), body: clean(msg.body) };
      results.push(dry ? { ...row, email: e.replace(/^(.).*(@.*)$/, "$1***$2") } : { kind: row.kind });
      if (dry) continue;
      const payload = JSON.stringify({ title: row.title, body: row.body, url: linkUrl });
      for (const sub of byEmail.get(e) || []) await sendTo(sub, payload);
    }
    const kinds: Record<string, number> = {};
    results.forEach(r => { kinds[r.kind] = (kinds[r.kind] || 0) + 1; });
    return json({ ok: true, mode: "auto", hour, today, dry, sent, removed, targets: targets.length, kinds, results: dry ? results : undefined, errors: errors.slice(0, 5) });
  } catch (e: any) {
    return json({ ok: false, error: String(e?.message || e) }, 500);
  }
});

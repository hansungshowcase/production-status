import { cors } from './_lib/cors.js';
import { enforceSameOriginWrite } from './_lib/accessPolicy.js';
import { rateLimitCheck } from './_lib/rateLimit.js';
import { entryStatus, collapseReplacements, fetchSolapiDay, hasSolapiCredentials } from './_lib/solapiMessageLog.js';
import { fetchSolapiGroupsDay } from './_lib/solapiGroupLog.js';
import { customerNotifyChannel } from './_lib/notify.js';
import { matchReviewCampaign } from './_lib/customerReviewCampaigns.js';
import * as defaultGuard from './_lib/smsConsoleGuard.js';
import { KAKAO_IMAGE_MAX_BYTES, TEMPLATE_ID_RE, TEMPLATE_LIMITS, validateTemplateInput } from '../shared/smsConsole.js';
import { getSendProvider } from './_lib/sendProvider.js';
import { classify, normalizeChannel } from '../shared/smsTemplateKinds.js';
import { getDb } from './_lib/db.js';
import { listScheduledSends, runKakaoSend, runSend, runSendCancel, sendOptions, staffDirectory } from './_lib/smsManualSend.js';
import { deleteTextTemplate, getTextTemplate, listTextTemplates, saveTextTemplate, setAutoCopyTo } from './_lib/smsTextTemplates.js';
import { STEPS } from './_lib/steps.js';
import { cafe24Connected } from './_lib/cafe24.js';
import { authEnabled } from './_lib/auth.js';
import { autoMarkSent, autoStatus, autoStatusBatch, autoTest, sendCostOf, autoToggle, optoutAdd, optoutDelete, optoutList } from './_lib/smsAutoSend.js';
import { catchupPreview } from './_lib/smsEventSend.js';
import { readSolapiHealth } from './_lib/solapiHealth.js';

const RESOURCES = new Set(['overview', 'templates', 'usage', 'categories', 'scope', 'sent', 'usage_sent', 'send', 'text_templates', 'text_template', 'auto_status', 'auto_status_batch', 'auto_meta', 'optouts', 'catchup_preview']);
const ACTIONS = new Set(['create', 'update', 'rename', 'inspect', 'cancel_inspect', 'delete', 'send', 'text_template_save', 'text_template_delete', 'auto_copy_set', 'send_cancel', 'kakao_image_upload', 'auto_toggle', 'auto_test', 'optout_add', 'optout_delete', 'auto_mark_sent']);
const USAGE_DAYS = 7;
const USAGE_TTL_MS = 60 * 1000;
const DAY_MS = 86400000;
const STATUS_KEYS = ['APPROVED', 'INSPECTING', 'PENDING', 'REJECTED'];
// 이 프로그램이 고객 알림톡에 쓰는 템플릿 ID 환경값(api/_lib/notify.js TEMPLATE_ENV 와 같아야 함 — 시험이 확인).
// 며칠 안 쓰였어도 지우면 주문 접수·제작 시작·포장·출고·일정 변경 알림이 멈추므로 삭제를 막는다.
export const config = { maxDuration: 90 }; // vercel.json 과 같은 값 — 시험 발송의 통 사이 기다림(설계 22-4)
export const PROGRAM_TEMPLATE_ENVS =Object.freeze(['SOLAPI_TPL_ORDERED', 'SOLAPI_TPL_STARTED', 'SOLAPI_TPL_PACKED', 'SOLAPI_TPL_SHIPPED', 'SOLAPI_TPL_RESCHEDULED']);
export function programTemplateIds(env = process.env) {
  const ids = new Set(PROGRAM_TEMPLATE_ENVS.map(name => String(env[name] || '').trim()).filter(Boolean));
  for (const id of String(env.SMS_CONSOLE_PROTECTED_TEMPLATE_IDS || '').split(',')) if (id.trim()) ids.add(id.trim());
  return ids;
}
// 삭제 보호 목록은 발송 설정과 별개다. 실제 고객 알림 경로에서 선택될 수 있는 ID만 켜짐으로 표시한다.
function markProgramUse(items, env) {
  const ids = programTemplateIds(env);
  const active = new Set();
  if (customerNotifyChannel(env) === 'alimtalk' && env.KAKAO_PF_ID && env.POSTGRES_URL) {
    for (const key of PROGRAM_TEMPLATE_ENVS) {
      if (key === 'SOLAPI_TPL_SHIPPED' || (key === 'SOLAPI_TPL_STARTED' && env.NOTIFY_STARTED !== '1')) continue;
      if (env[key]) active.add(String(env[key]).trim());
    }
  }
  return (items || []).map(item => ids.has(item?.id) ? { ...item, program_use: true, program_active: active.has(item.id) } : item);
}

let usageCache = null; // { at, value }
let usageInFlight = null;
export function _resetConsoleCacheForTest() { usageCache = null; usageInFlight = null; }

const queryValue = v => (Array.isArray(v) ? v[0] : v);
const fail = (res, status, message) => res.status(status).json({ error: { message, status } });
const oneLine = text => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
const isKakaoError = e => Boolean(e) && (e.name === 'SolapiKakaoError' || (typeof e.publicMessage === 'string' && Number.isFinite(e.status)));

function kstDates(nowMs, days) {
  const out = [];
  for (let i = 0; i < days; i += 1) out.push(new Date(nowMs + 9 * 3600000 - i * DAY_MS).toISOString().slice(0, 10));
  return out;
}

// 발송 묶음(종류별 보기용): 같은 7일 훑기에서 문구 묶음을 함께 센다. 본문·이름·전화번호는 남기지 않는다.
function addSent(sent, entry, status) {
  const { orig, final } = entry;
  const review = matchReviewCampaign(orig) || matchReviewCampaign(final);
  const text = [orig.text, final.text].filter((t, i, a) => t != null && a.indexOf(t) === i).join('\n');
  const result = classify({
    type: orig.type, templateId: orig.kakaoOptions?.templateId || final.kakaoOptions?.templateId || '',
    subject: orig.subject ?? final.subject, text, reviewId: review?.id, customFields: orig.customFields,
  });
  const group = sent.get(result.key) || { key: result.key, kind: result.kind, sender: result.sender, channels: {}, ad: false, count7: 0, success7: 0, pending7: 0, fail7: 0, replaced7: 0, last_ms: 0, audience: result.audience };
  const channel = normalizeChannel(orig.type);
  group.channels[channel] = (group.channels[channel] || 0) + 1;
  if (result.ad) group.ad = true;
  group.count7 += 1;
  if (entry.replaced || final.replacement) group.replaced7 += 1;
  if (status === 'success') group.success7 += 1;
  else if (status === 'failed') group.fail7 += 1;
  else group.pending7 += 1;
  const at = Date.parse(orig.dateCreated || '');
  if (status === 'success' && Number.isFinite(at) && at > group.last_ms) group.last_ms = at;
  sent.set(result.key, group);
}

function sentGroupList(sent) {
  return [...(sent?.values() || [])].filter(group => !(group.kind === '미분류' && Object.keys(group.channels).some(c => c === 'ATA' || c.startsWith('BMS')))).map(group => {
    const channel = Object.entries(group.channels).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
    return {
      key: group.key, kind: group.kind, sender: group.sender, channel, ad: group.ad, count7: group.count7,
      success7: group.success7, pending7: group.pending7, fail7: group.fail7, replaced7: group.replaced7, last_sent: group.last_ms ? new Date(group.last_ms).toISOString() : null, audience: group.audience,
    };
  }).sort((a, b) => b.count7 - a.count7 || a.key.localeCompare(b.key));
}

function addTemplateResult(byTemplate, { orig, final, replaced }, status) {
  const id = orig.kakaoOptions?.templateId || final.kakaoOptions?.templateId;
  if (!id || !TEMPLATE_ID_RE.test(id) || Object.hasOwn(Object.prototype, id)) return;
  const row = byTemplate[id] ??= {
    count: 0, success: 0, failed: 0, pending: 0, replaced: 0, replaced_success: 0, last_at: null, last_success_at: null,
  };
  row.count += 1; // 사용 여부와 삭제 보호에는 성공 외의 시도도 포함한다.
  row[status] += 1;
  if (replaced || final.replacement) {
    row.replaced += 1;
    if (status === 'success') row.replaced_success += 1;
  }
  const at = Date.parse(orig.dateCreated || '');
  if (!Number.isFinite(at)) return;
  if (!row.last_at || at > Date.parse(row.last_at)) row.last_at = new Date(at).toISOString();
  if (status === 'success' && (!row.last_success_at || at > Date.parse(row.last_success_at))) row.last_success_at = new Date(at).toISOString();
}

async function computeUsage({ fetchDay, fetchGroups }, nowMs, { fresh = false } = {}) {
  const dates = kstDates(nowMs, USAGE_DAYS);
  const today = dates[0];
  if (!fresh && usageCache?.date === today && nowMs - usageCache.at >= 0 && nowMs - usageCache.at < USAGE_TTL_MS) return usageCache.value;
  if (!fresh && usageInFlight?.date === today) return usageInFlight.work;
  const work = (async () => {
    const byTemplate = {};
    const sent = new Map();
    let partial = false;
    let dayFailed = false;
    let checkedMs = nowMs;
    const readDay = async date => {
      try {
        let day;
        try { day = await fetchDay(date, { nowMs, fresh }); } catch { day = await fetchDay(date, { nowMs, fresh }); } // 하루 조회 실패는 1번 더 시도한다
        if (!Array.isArray(day?.messages)) throw new Error('발송 내역 조회 실패');
        if (day.partial || day.messages.some(message => !message?.messageId)) partial = true;
        if (date === today && Number.isFinite(Date.parse(day.checked_at))) checkedMs = Date.parse(day.checked_at);
        const entries = collapseReplacements(day.messages);
        // 발송 기록처럼 결과가 미정인 그룹은 등록 실패 여부도 확인한다.
        const pendingGroups = new Set(entries.filter(e => entryStatus(e, nowMs).status === 'pending').map(e => e.final.groupId || e.orig.groupId).filter(Boolean));
        const failedGroupIds = new Set();
        if (fetchGroups && pendingGroups.size) {
          const groups = await fetchGroups(date, { nowMs }).catch(() => null);
          for (const group of groups?.groups || []) {
            pendingGroups.delete(group.groupId);
            if (String(group.status).toUpperCase() === 'FAILED' && group.count?.sentTotal === 0) failedGroupIds.add(group.groupId);
          }
          if (pendingGroups.size) partial = true;
        }
        for (const entry of entries) {
          const { status } = entryStatus(entry, nowMs, failedGroupIds);
          addTemplateResult(byTemplate, entry, status);
          try { addSent(sent, entry, status); } catch { partial = true; }
        }
      } catch { partial = true; dayFailed = true; }
    };
    for (let i = 0; i < dates.length; i += 2) await Promise.all(dates.slice(i, i + 2).map(readDay));
    if (!fresh && dayFailed && usageCache?.date === today) { // 재시도 뒤에도 실패한 날이 있으면 직전 성공 값을 쓰고 오래된 값이라고 표시한다(캐시는 덮지 않는다)
      const old = usageCache.value;
      const stale = { ...old, stale: true };
      if (old.sent) Object.defineProperty(stale, 'sent', { value: old.sent, enumerable: false });
      return stale;
    }
    const value = { days: USAGE_DAYS, partial, by_template: byTemplate, checked_at: new Date(checkedMs).toISOString() };
    // 'sent' 는 usage 응답 모양을 바꾸지 않도록 열거되지 않는 칸으로만 붙인다(resource=sent 가 같은 훑기 결과를 재사용).
    Object.defineProperty(value, 'sent', { value: sent, enumerable: false });
    if (!fresh && (!usageCache || checkedMs >= usageCache.at)) usageCache = { date: today, at: checkedMs, value };
    return value;
  })();
  if (!fresh) usageInFlight = { date: today, work };
  try {
    return await work;
  } finally {
    if (usageInFlight?.work === work) usageInFlight = null;
  }
}

function envIds() {
  return String(process.env.SMS_CONSOLE_KAKAO_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
}

const emptyCounts = () => ({ total: 0, APPROVED: 0, INSPECTING: 0, PENDING: 0, REJECTED: 0 });

async function handleGet(req, res, ctx) {
  const { deps, kakao, guard, nowMs, opts } = ctx;
  const resource = String(queryValue(req.query?.resource) || '');
  if (!RESOURCES.has(resource)) return fail(res, 400, '올바른 조회가 아닙니다.');
  if (resource === 'send') {
    const write = await guard.writeStatus({ db: deps.db, nowMs });
    const options = sendOptions(deps.env || process.env, deps.staff, write.enabled);
    // 아직 안 나간 예약이 있을 때만 'scheduled' 칸을 더한다(없으면 응답은 예전과 같다). 조회 실패는 화면을 막지 않는다.
    try {
      const scheduled = await listScheduledSends(deps.db || getDb(), nowMs);
      if (scheduled.length) options.scheduled = scheduled;
    } catch { /* 예약 목록은 덤이다 */ }
    return res.status(200).json(options);
  }
  if (resource === 'text_templates') {
    try {
      const out = await listTextTemplates(deps.db || getDb());
      try { // 카드마다 건당 비용(종류 표기용). 못 구해도 목록은 그대로 낸다
        const vendor = getSendProvider();
        const env = deps.env || process.env;
        if (vendor && Array.isArray(out.body?.items)) out.body.items = out.body.items.map(item => ({ ...item, send_cost: sendCostOf(item, vendor, env) }));
      } catch { /* 비용은 덤이다 */ }
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '문구를 불러오지 못했습니다.'); }
  }
  if (resource === 'text_template') {
    try {
      const out = await getTextTemplate(deps.db || getDb(), { id: queryValue(req.query?.id) });
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '문구를 불러오지 못했습니다.'); }
  }
  if (resource === 'auto_status') {
    try {
      const out = await autoStatus(deps.db || getDb(), { id: queryValue(req.query?.id), nowMs, env: deps.env || process.env });
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '자동 발송 현황을 불러오지 못했습니다.'); }
  }
  if (resource === 'auto_status_batch') {
    try {
      const ids = String(queryValue(req.query?.ids) || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
      const out = await autoStatusBatch(deps.db || getDb(), { ids, nowMs, env: deps.env || process.env });
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '자동 발송 현황을 불러오지 못했습니다.'); }
  }
  if (resource === 'catchup_preview') { // 이미 출고된 주문 1회 발송 미리보기(읽기만): 출고일 범위별 건수·예상 비용·잔액. 번호는 돌려주지 않는다
    try {
      const out = await catchupPreview(deps.db || getDb(), { from: String(queryValue(req.query?.from) || ''), templateId: queryValue(req.query?.id) || null, days: Number(queryValue(req.query?.days)) || 0, nowMs, env: deps.env || process.env, provider: deps.sendProvider, kakao, kakaoOpts: opts, bms: queryValue(req.query?.bms) === '1', dailyCap: Number(queryValue(req.query?.daily)) || 0, ad: queryValue(req.query?.ad) === '1' });
      return res.status(200).json(out);
    } catch { return fail(res, 500, '미리보기를 불러오지 못했습니다.'); }
  }
  if (resource === 'auto_meta') { // 번호 없이 공정 이름·직원 이름만
    let connected = false; // 카페24 연결 여부(환경 변수가 없으면 DB 를 보지 않고 false)
    try { connected = await cafe24Connected(deps.db || getDb(), deps.env || process.env); } catch { connected = false; }
    let leadConnected = false; // 가입·문의 정보 연결 여부(모듈이 없거나 실패하면 false)
    try { const leads = await import('./_lib/smsLeads.js'); leadConnected = Boolean(await leads.leadSourcesConnected(deps.db || getDb(), deps.env || process.env)); } catch { leadConnected = false; }
    let ataTemplates = []; // 승인된 한성 채널 알림톡 템플릿(기존 목록 캐시 사용, 실패하면 빈 배열)
    try {
      if ((deps.hasCredentials || hasSolapiCredentials)()) {
        const listed = await kakao.listTemplates(opts);
        ataTemplates = (listed.items || []).filter(item => item.status === 'APPROVED' && item.id).map(item => ({
          id: item.id,
          name: item.name,
          ...(Array.isArray(item.buttons) && item.buttons.length ? { buttons: item.buttons } : {}),
        }));
      }
    } catch { ataTemplates = []; }
    return res.status(200).json({ steps: [...STEPS], staff: (deps.staff || staffDirectory()).map(item => ({ id: item.id, name: item.name })), cafe24_connected: connected, lead_connected: leadConnected, ata_templates: ataTemplates });
  }
  if (resource === 'optouts') {
    try {
      const out = await optoutList(deps.db || getDb());
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '수신거부 번호를 불러오지 못했습니다.'); }
  }
  const configured = (deps.hasCredentials || hasSolapiCredentials)();
  const checked_at = new Date(nowMs).toISOString();
  try {
    if (resource === 'usage') {
      if (!configured) return res.status(200).json({ configured: false, days: USAGE_DAYS, partial: false, by_template: {}, checked_at });
      return res.status(200).json({ configured: true, ...(await computeUsage(ctx, nowMs)) });
    }
    if (resource === 'sent') {
      if (!configured) return res.status(200).json({ configured: false, days: USAGE_DAYS, partial: false, groups: [], checked_at });
      const usage = await computeUsage(ctx, nowMs);
      return res.status(200).json({ configured: true, days: USAGE_DAYS, partial: usage.partial, ...(usage.stale ? { stale: true } : {}), groups: sentGroupList(usage.sent), checked_at: usage.checked_at });
    }
    if (resource === 'usage_sent') {
      if (!configured) return res.status(200).json({ configured: false, days: USAGE_DAYS, partial: false, by_template: {}, groups: [], checked_at });
      const usage = await computeUsage(ctx, nowMs);
      return res.status(200).json({
        configured: true, days: USAGE_DAYS, partial: usage.partial,
        ...(usage.stale ? { stale: true } : {}),
        by_template: usage.by_template, groups: sentGroupList(usage.sent), checked_at: usage.checked_at,
      });
    }
    if (resource === 'categories') {
      if (!configured) return res.status(200).json({ configured: false, items: [] });
      return res.status(200).json({ configured: true, items: await kakao.listCategories(opts) });
    }
    if (resource === 'overview') {
      const lite = String(queryValue(req.query?.lite) || '') === '1';
      // 쏠라피 연동 점검 결과(DB 에 저장된 마지막 상태만. 없거나 못 읽으면 키 자체를 빼서 화면에 띠가 안 뜬다)
      const healthPromise = Promise.resolve().then(() => readSolapiHealth(deps.db || getDb(), { nowMs })).catch(() => null);
      if (!configured) {
        const [write, solapiHealth] = await Promise.all([guard.writeStatus({ db: deps.db, nowMs }), healthPromise]);
        const healthPart = solapiHealth ? { solapi_health: solapiHealth } : {};
        return res.status(200).json({ configured: false, balance: null, template_counts: null, write, checked_at, ...healthPart });
      }
      const [write, solapiHealth, balance, listed] = await Promise.all([
        guard.writeStatus({ db: deps.db, nowMs }),
        healthPromise,
        kakao.getBalance(opts),
        lite ? Promise.resolve(null) : kakao.listTemplates(opts),
      ]);
      const healthPart = solapiHealth ? { solapi_health: solapiHealth } : {};
      return res.status(200).json({ configured: true, balance: Number.isFinite(balance) ? balance : null,
        template_counts: lite ? null : (listed?.counts || emptyCounts()), write, checked_at, ...healthPart });
    }
    if (resource === 'templates') {
      if (!configured) {
        const write = await guard.writeStatus({ db: deps.db, nowMs });
        return res.status(200).json({ configured: false, write, targets: [], items: [], counts: emptyCounts(), unresolved_groups: 0, checked_at });
      }
      const [write, listed] = await Promise.all([
        guard.writeStatus({ db: deps.db, nowMs }),
        kakao.listTemplates({ ...opts, fresh: String(queryValue(req.query?.fresh) || '') === '1' }),
      ]);
      let ataUnit = null;
      try { ataUnit = getSendProvider()?.estimateKakao?.({ count: 1 }, deps.env || process.env)?.unit ?? null; } catch { ataUnit = null; }
      return res.status(200).json({ configured: true, write, ata_unit: ataUnit, targets: listed.targets || [], items: markProgramUse(listed.items, deps.env || process.env),
        counts: listed.counts || emptyCounts(), unresolved_groups: listed.unresolved_groups || 0, checked_at });
    }
    // scope: 진단용(이름·내용 없음)
    if (!configured) return res.status(200).json({ configured: false, channels: [], groups: [], pattern: '^한성', env_ids: envIds().length });
    const ids = envIds();
    const [directory, listed] = await Promise.all([kakao.listDirectory(opts), kakao.listTemplates(opts)]);
    const counts = {};
    for (const item of listed.items || []) if (item?.target?.kind === 'group') counts[item.target.id] = (counts[item.target.id] || 0) + 1;
    return res.status(200).json({
      configured: true,
      channels: (directory.channels || []).map(c => ({ id: c.id, allowed: Boolean(kakao.scopeOf({ channelId: c.id }, directory, ids)?.allowed) })),
      groups: (directory.groups || []).map(g => ({ id: g.id, allowed: Boolean(kakao.scopeOf({ channelGroupId: g.id }, directory, ids)?.allowed), template_count: counts[g.id] || 0 })),
      pattern: '^한성', env_ids: ids.length,
    });
  } catch (error) {
    if (isKakaoError(error) && (error.status === 401 || error.status === 403)) {
      return fail(res, 502, '쏠라피에서 불러오지 못했습니다 — 쏠라피 API 키의 카카오 템플릿 권한·허용 IP 를 확인하세요');
    }
    return fail(res, 502, '쏠라피에서 불러오지 못했습니다');
  }
}

function parseBody(body) {
  let value = body;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return null; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

async function handlePost(req, res, ctx) {
  const { deps, kakao, guard, nowMs, opts } = ctx;
  if (!enforceSameOriginWrite(req, res)) return;
  const body = parseBody(req.body);
  // 보내기는 템플릿 작업과 요청 수 제한 통을 나눈다.
  const isSend = body?.action === 'send' || body?.action === 'send_cancel';
  const sendBucket = isSend || body?.action === 'auto_test'; // 시험 발송은 보내기와 같은 요청 수 제한 통
  const toggleBucket = body?.action === 'auto_toggle';
  const limitMax = toggleBucket ? 30 : (sendBucket ? 10 : 5);
  const limitSuffix = toggleBucket ? 'TOGGLE' : (sendBucket ? 'SEND' : 'POST');
  if (!(deps.rateLimitCheck || rateLimitCheck)(req, res, { windowMs: 60000, max: limitMax, keySuffix: limitSuffix })) return;
  if (!body || !ACTIONS.has(body.action)) return fail(res, 400, '올바른 요청이 아닙니다.');
  const action = body.action;
  if (action === 'send_cancel') return doSendCancel(body, res, ctx);
  if (isSend) return doSend(body, res, ctx);

  const write = await guard.writeStatus({ db: deps.db, nowMs });
  // 관리자 비밀번호 잠금은 두지 않는다(2026-11-11 사장님 "비밀번호 필요없으니까 빼버려 내가 관리하는데").
  // 실수 방지(같은 출처·분당 5회·한성 채널만·사용 중/프로그램 템플릿 삭제 막음·삭제 때 이름 입력)는 그대로.
  if (!write.enabled) return fail(res, 503, '등록·삭제가 꺼져 있습니다.');
  if (action === 'text_template_save' || action === 'text_template_delete') {
    try {
      const db = deps.db || getDb();
      const out = action === 'text_template_save' ? await saveTextTemplate(db, body, { staff: deps.staff, provider: deps.sendProvider, fetchImpl: opts.fetchImpl }) : await deleteTextTemplate(db, body);
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '문구를 저장하지 못했습니다.'); }
  }
  if (action === 'auto_copy_set') { // 자동 문구의 관리자 확인 번호 한 칸만 바꾼다(자동 발송 켜짐·설정은 건드리지 않는다)
    try {
      const out = await setAutoCopyTo(deps.db || getDb(), body);
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '확인 번호를 저장하지 못했습니다.'); }
  }
  if (action === 'auto_mark_sent') { // Make 전환용 '이미 보냄' 기록(실제 발송 없음). 관리자 로그인이 켜져 있으면 관리자만, 같은 출처·쓰기 잠금은 위에서 이미 확인했다.
    if ((authEnabled() || req.auth) && req.auth?.role !== 'admin') return fail(res, 403, '관리자만 쓸 수 있습니다.');
    try {
      const out = await autoMarkSent(body, { db: deps.db || getDb() });
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '처리하지 못했습니다.'); }
  }
  if (action === 'auto_toggle' || action === 'auto_test' || action === 'optout_add' || action === 'optout_delete') {
    try {
      const db = deps.db || getDb();
      const env = deps.env || process.env;
      const out = action === 'auto_toggle' ? await autoToggle(body, { db, provider: deps.sendProvider, env, nowMs, kakao, kakaoOpts: opts })
        : action === 'auto_test' ? await autoTest(body, { db, provider: deps.sendProvider, env, nowMs, fetchImpl: opts.fetchImpl, writeEnabled: write.enabled, kakao, kakaoOpts: opts })
        : action === 'optout_add' ? await optoutAdd(body, { db }) : await optoutDelete(body, { db });
      return res.status(out.status).json(out.body);
    } catch { return fail(res, 500, '처리하지 못했습니다.'); }
  }
  if (!(deps.hasCredentials || hasSolapiCredentials)()) return fail(res, 503, '쏠라피 연결이 설정되지 않았습니다.');

  try {
    if (action === 'create') return await doCreate(body, res, ctx);
    if (action === 'kakao_image_upload') return await doKakaoImageUpload(body, res, ctx);
    const id = String(body.id || '');
    if (!TEMPLATE_ID_RE.test(id)) return fail(res, 400, '올바른 템플릿이 아닙니다.');
    const found = await kakao.getTemplateFresh(id, opts);
    if (!found) return fail(res, 404, '템플릿을 찾을 수 없습니다.');
    if (!found.scope?.allowed) return fail(res, 403, '이 템플릿은 관리할 수 없는 채널의 템플릿입니다.');
    const template = found.template || {};
    const status = template.status;

    if (action === 'delete') {
      if (typeof body.confirmName !== 'string' || body.confirmName !== template.name) return fail(res, 400, '템플릿 이름을 정확히 입력해 주세요.');
      if (programTemplateIds().has(id)) return fail(res, 409, '이 프로그램의 고객 알림(주문 접수·제작 시작·포장·출고·일정 변경)에 쓰는 템플릿이라 지울 수 없습니다.');
      const usage = await computeUsage(ctx, nowMs, { fresh: true });
      const count = usage.by_template[id]?.count || 0;
      if (count > 0) return fail(res, 409, `최근 7일 동안 ${count}건 발송된 템플릿입니다. 이 템플릿을 쓰는 자동 발송(쏠라피 자동화·프로그램 알림)을 먼저 끄세요.`);
      if (usage.partial) return fail(res, 409, '발송 사용 여부를 확인하지 못해 삭제할 수 없습니다. 잠시 후 다시 시도하세요.');
      await kakao.deleteTemplate(id, opts);
      kakao.clearTemplateCache();
      console.info('[sms-console]', action, id);
      return res.status(200).json({ deleted: true, id });
    }
    if (action === 'rename') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > TEMPLATE_LIMITS.name) return fail(res, 400, `템플릿 이름은 1~${TEMPLATE_LIMITS.name}자로 입력해 주세요.`);
      await kakao.renameTemplate(id, name, opts);
    } else if (action === 'inspect' || action === 'update') {
      if (status !== 'PENDING' && status !== 'REJECTED') return fail(res, 409, '검수 전 또는 반려된 템플릿만 가능합니다.');
      if (action === 'inspect') {
        const comment = body.comment == null ? '' : body.comment;
        if (typeof comment !== 'string' || comment.length > TEMPLATE_LIMITS.comment) return fail(res, 400, `검수 의견은 ${TEMPLATE_LIMITS.comment}자 이하로 입력해 주세요.`);
        await kakao.requestInspection(id, comment, opts);
      } else {
        if (template.supported === false) return fail(res, 409, '이 유형의 템플릿은 쏠라피에서 수정해 주세요.');
        const checked = validateTemplateInput(body.template, { requireTarget: false });
        if (!checked.ok) return res.status(400).json({ error: { message: '입력값을 확인해 주세요.', status: 400, fields: checked.errors } });
        await kakao.updateTemplate(id, checked.value, opts);
      }
    } else if (action === 'cancel_inspect') {
      if (status !== 'INSPECTING') return fail(res, 409, '검수 중인 템플릿만 취소할 수 있습니다.');
      await kakao.cancelInspection(id, opts);
    }
    kakao.clearTemplateCache();
    console.info('[sms-console]', action, id);
    const fresh = await kakao.getTemplateFresh(id, opts).catch(() => null);
    return res.status(200).json({ item: fresh?.template || { id } });
  } catch (error) {
    return writeError(res, error);
  }
}

// 문자 직접 보내기: 등록·삭제 스위치(SMS_CONSOLE_WRITE)와 별개로 SMS_SEND 스위치·발송 비밀번호로 막는다.
async function doSend(body, res, ctx) {
  const { deps, opts, guard } = ctx;
  try {
    const write = await guard.writeStatus({ db: deps.db, nowMs: ctx.nowMs });
    if (body.kakao !== undefined) {
      // 승인된 알림톡 템플릿으로 보내기(문자 발송 경로와 별도 함수)
      const kakaoOut = await runKakaoSend(body, { writeEnabled: write.enabled, env: deps.env || process.env, db: deps.db || getDb(), provider: deps.sendProvider, fetchImpl: opts.fetchImpl, nowMs: ctx.nowMs, staff: deps.staff, kakao: ctx.kakao, kakaoOpts: opts });
      return res.status(kakaoOut.status).json(kakaoOut.body);
    }
    const out = await runSend(body, { writeEnabled: write.enabled, env: deps.env || process.env, db: deps.db || getDb(), provider: deps.sendProvider, fetchImpl: opts.fetchImpl, nowMs: ctx.nowMs, staff: deps.staff });
    return res.status(out.status).json(out.body);
  } catch {
    return fail(res, 500, '문자를 보내지 못했습니다.');
  }
}

// 아직 안 나간 예약 취소(문자 보내기 화면의 예약 목록)
async function doSendCancel(body, res, ctx) {
  const { deps, opts, guard } = ctx;
  try {
    const write = await guard.writeStatus({ db: deps.db, nowMs: ctx.nowMs });
    const out = await runSendCancel(body, { writeEnabled: write.enabled, env: deps.env || process.env, db: deps.db || getDb(), provider: deps.sendProvider, fetchImpl: opts.fetchImpl, nowMs: ctx.nowMs });
    return res.status(out.status).json(out.body);
  } catch {
    return fail(res, 500, '예약을 취소하지 못했습니다.');
  }
}

function writeError(res, error) {
  if (isKakaoError(error)) {
    if (error.status >= 400 && error.status < 500) return fail(res, 409, oneLine(error.publicMessage) || '쏠라피에서 거절했습니다.');
  }
  return fail(res, 502, '쏠라피에서 처리하지 못했습니다');
}

// JPG(SOF)·PNG(IHDR) 머리에서 가로·세로를 읽는다. 못 읽으면 null(그때는 크기 검사를 서버에서 하지 않는다).
export function imageSize(buffer) {
  if (buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), type: 'png' };
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2;
    while (at + 9 < buffer.length) {
      if (buffer[at] !== 0xff) { at += 1; continue; }
      const marker = buffer[at + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { at += marker === 0xff ? 1 : 2; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5), type: 'jpg' };
      }
      at += 2 + buffer.readUInt16BE(at + 2);
    }
    return { width: 0, height: 0, type: 'jpg' };
  }
  return null;
}

// 알림톡 이미지형 템플릿에 쓸 이미지를 쏠라피 저장소(type ATA — 쏠라피 문서, KAKAO 로 올리면 검수가 '알림톡 템플릿용 이미지가 아닙니다'로 거절)에 올리고 imageId 를 돌려준다. 템플릿은 건드리지 않는다.
async function doKakaoImageUpload(body, res, ctx) {
  const { deps, opts } = ctx;
  const raw = body.image && typeof body.image === 'object' && !Array.isArray(body.image) ? body.image.data : '';
  const base64 = typeof raw === 'string' ? raw.replace(/^data:image\/(?:jpe?g|png);base64,/i, '').replace(/\s+/g, '') : '';
  const maxBase64 = Math.ceil(KAKAO_IMAGE_MAX_BYTES / 3) * 4 + 8;
  if (!base64 || base64.length > maxBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return fail(res, 400, '이미지가 너무 크거나 올바르지 않습니다(JPG·PNG 500KB 이하).');
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length > KAKAO_IMAGE_MAX_BYTES) return fail(res, 400, '이미지가 너무 큽니다(500KB 이하).');
  const size = imageSize(buffer);
  if (!size) return fail(res, 400, '이미지는 JPG 또는 PNG 형식만 쓸 수 있습니다.');
  if (size.width < 500 || size.height <= 0 || Math.abs(size.width / size.height - 2) > 0.04) return fail(res, 400, '이미지는 가로가 500px 이상이고 가로:세로가 2:1 이어야 합니다.');
  const provider = deps.sendProvider || getSendProvider();
  if (!provider || typeof provider.uploadImage !== 'function') return fail(res, 503, '이미지를 올릴 수 없습니다.');
  try {
    const up = await provider.uploadImage({ base64, name: size.type === 'png' ? 'template.png' : 'template.jpg', type: 'ATA' }, { fetchImpl: opts.fetchImpl });
    console.info('[sms-console]', 'kakao_image_upload');
    return res.status(200).json({ imageId: up.fileId });
  } catch (error) {
    return writeError(res, error);
  }
}

async function doCreate(body, res, ctx) {
  const { kakao, opts } = ctx;
  const checked = validateTemplateInput(body.template);
  if (!checked.ok) return res.status(400).json({ error: { message: '입력값을 확인해 주세요.', status: 400, fields: checked.errors } });
  const wantInspection = body.requestInspection === true;
  const comment = body.comment == null ? '' : body.comment;
  if (typeof comment !== 'string' || comment.length > TEMPLATE_LIMITS.comment) return fail(res, 400, `검수 의견은 ${TEMPLATE_LIMITS.comment}자 이하로 입력해 주세요.`);
  try {
    const listed = await kakao.listTemplates(opts);
    const target = checked.value.target;
    const allowed = (listed.targets || []).some(t => t.kind === target.kind && t.id === target.id);
    if (!allowed) return fail(res, 403, '이 채널에는 템플릿을 등록할 수 없습니다.');
    const raw = await kakao.createTemplate(checked.value, opts);
    const id = raw?.templateId || raw?.id || null;
    let inspected = false;
    let warning;
    if (wantInspection && id) {
      try { await kakao.requestInspection(id, comment, opts); inspected = true; } catch (error) {
        warning = `템플릿은 등록됐지만 검수 요청은 실패했습니다. ${isKakaoError(error) ? oneLine(error.publicMessage) : ''}`.trim();
      }
    } else if (wantInspection) {
      warning = '템플릿은 등록됐지만 검수 요청은 하지 못했습니다.';
    }
    kakao.clearTemplateCache();
    console.info('[sms-console]', 'create', id);
    const fresh = id ? await kakao.getTemplateFresh(id, opts).catch(() => null) : null;
    const payload = { item: fresh?.template || { id, name: checked.value.name }, inspected };
    if (warning) payload.warning = warning;
    return res.status(201).json(payload);
  } catch (error) {
    kakao.clearTemplateCache();
    return writeError(res, error);
  }
}

export async function handleSmsConsole(req, res, deps = {}) {
  for (const h of ['Cache-Control', 'CDN-Cache-Control', 'Vercel-CDN-Cache-Control']) res.setHeader(h, 'no-store');
  if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  const nowMs = Number.isFinite(deps.nowMs) ? deps.nowMs : Date.now();
  const guard = deps.guard || defaultGuard;
  let kakao = deps.kakao;
  if (req.method === 'GET') {
    if (!(deps.rateLimitCheck || rateLimitCheck)(req, res, { windowMs: 60000, max: 90, keySuffix: 'GET' })) return;
  }
  if (!kakao) kakao = await import('./_lib/kakaoTemplates.js');
  const ctx = { deps, kakao, guard, nowMs, opts: { fetchImpl: deps.fetchImpl, nowMs },
    fetchGroups: deps.fetchSolapiGroupsDay || (deps.fetchSolapiDay ? null : (date, o) => fetchSolapiGroupsDay(date, { fetchImpl: deps.fetchImpl, ...o })),
    fetchDay: deps.fetchSolapiDay || ((date, o) => fetchSolapiDay(date, { fetchImpl: deps.fetchImpl, ...o })) };
  return req.method === 'GET' ? handleGet(req, res, ctx) : handlePost(req, res, ctx);
}

export default cors((req, res) => handleSmsConsole(req, res));

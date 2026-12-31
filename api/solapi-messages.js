import { cors } from './_lib/cors.js';
import { getDb } from './_lib/db.js';
import { validKstDate } from './_lib/customerNotificationHistory.js';
import { rateLimitCheck } from './_lib/rateLimit.js';
import {
  PAGE_SIZES, buildGroups, buildItems, countCatalogDeliveries, countItems, countSenders, countTypes, fetchSolapiDay, hasSolapiCredentials, paginate,
  typeMatches,
} from './_lib/solapiMessageLog.js';
import { kindOfType } from '../shared/smsConsole.js';
import { buildGroupRows, fetchSolapiGroupsDay, groupSource } from './_lib/solapiGroupLog.js';
import { authHeader } from './_lib/customerReviewDelivery.js';

const AUDIENCES = new Set(['all', 'customer', 'staff', 'other']);
const STATUSES = new Set(['all', 'success', 'pending', 'failed']);
const VIEWS = new Set(['messages', 'groups']);
const GROUP_STATUSES = new Set(['all', 'COMPLETE', 'SENDING', 'PENDING', 'SCHEDULED', 'FAILED']);

const CHANNELS = new Set(['all', 'sms', 'kakao']);
const AUTO_ATTEMPT_STATES = new Set(['sent', 'failed', 'claimed', 'uncertain']);

function buildMatrix(items) {
  const blank = () => ({ total: 0, success: 0, pending: 0, failed: 0, replaced: 0 });
  const row = () => ({ sms: blank(), kakao: blank(), other: blank() });
  const matrix = { customer: row(), staff: row(), other: row() };
  for (const item of items) {
    const line = matrix[item.audience === 'customer' || item.audience === 'staff' ? item.audience : 'other'];
    const cell = line[kindOfType(item.type)];
    cell.total += 1;
    if (cell[item.status] !== undefined) cell[item.status] += 1;
    if (item.replacement) cell.replaced += 1;
  }
  return matrix;
}

function buildHourly(items) {
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, total: 0, failed: 0 }));
  for (const item of items) {
    const ms = Date.parse(item.created_at || '');
    if (!Number.isFinite(ms)) continue;
    const slot = hourly[new Date(ms + 9 * 3600000).getUTCHours()];
    slot.total += 1;
    if (item.status === 'failed') slot.failed += 1;
  }
  return hourly;
}

// 같은 한국시간 날짜의 전체 건별 내역에서 실제 템플릿 ID 별 합계를 구한다.
// 대체 문자는 원래 템플릿에 연결된 최종 결과 한 건으로 집계한다.
function countTemplates(items) {
  const byId = new Map();
  for (const item of items) {
    const id = item.template_id;
    if (!id || !/^[\w-]{1,64}$/.test(id) || Object.hasOwn(Object.prototype, id)) continue;
    if (!byId.has(id)) {
      byId.set(id, {
        ...emptyCounts(), customer_success: 0, staff_success: 0, other_success: 0,
        replaced_success: 0, last_success_at: null,
      });
    }
    const counts = byId.get(id);
    counts.total += 1;
    counts[item.status] += 1;
    if (item.replacement) counts.replaced += 1;
    if (item.status === 'success') {
      counts[`${item.audience}_success`] += 1;
      if (item.replacement) counts.replaced_success += 1;
      if (!counts.last_success_at || Date.parse(item.created_at) > Date.parse(counts.last_success_at)) {
        counts.last_success_at = item.created_at;
      }
    }
  }
  return Object.fromEntries(byId);
}

// 한 발송 그룹은 같은 자동 문구의 여러 대상 행 및 여러 통에 걸쳐 저장될 수 있다.
// 그룹 ID로만 연결하고, 서로 다른 문구 ID가 같은 그룹을 가리키면 귀속을 확정하지 않는다.
function indexAutoGroups(rows, date) {
  if (!Array.isArray(rows)) return null;
  const programGroupIds = new Set();
  const ownersByGroup = new Map();
  const expectedGroups = new Set();
  const partialIds = new Set();
  for (const row of rows) {
    const id = String(row.template_id ?? '');
    const validId = /^[1-9]\d{0,18}$/.test(id);
    const todayAttempt = validId && row.kst_date === date && AUTO_ATTEMPT_STATES.has(row.status);
    let groups;
    try { groups = JSON.parse(row.group_ids || '[]'); } catch { groups = null; }
    if (!Array.isArray(groups)) groups = [];
    const validGroups = groups.filter(gid => typeof gid === 'string' && /^[\w-]{1,64}$/.test(gid));
    if (todayAttempt && (validGroups.length === 0 || validGroups.length !== groups.length)) partialIds.add(id);
    for (const gid of validGroups) {
      programGroupIds.add(gid);
      if (!validId) continue;
      if (!ownersByGroup.has(gid)) ownersByGroup.set(gid, new Set());
      ownersByGroup.get(gid).add(id);
      if (todayAttempt) expectedGroups.add(gid);
    }
  }
  return { programGroupIds, ownersByGroup, expectedGroups, partialIds };
}

function countAutoTemplates(items, links, groups, partial) {
  if (!links) return null;
  const byId = new Map();
  const groupMap = new Map(groups.map(group => [group.group_id, group]));
  const observedGroups = new Set();
  const rowFor = id => {
    if (!byId.has(id)) byId.set(id, emptyCounts());
    return byId.get(id);
  };
  for (const item of items) {
    const owners = links.ownersByGroup.get(item.group_id);
    if (!owners) continue;
    observedGroups.add(item.group_id);
    if (owners.size !== 1) {
      for (const id of owners) rowFor(id).partial = true;
      continue;
    }
    const [id] = owners;
    const row = rowFor(id);
    row.total += 1;
    row[item.status] += 1;
    if (item.replacement) row.replaced += 1;
    const group = groupMap.get(item.group_id);
    if (partial || !group?.final_counts || (group.inferred && item.status === 'pending')) row.partial = true;
  }
  for (const gid of links.expectedGroups) {
    if (!observedGroups.has(gid)) {
      for (const id of links.ownersByGroup.get(gid)) rowFor(id).partial = true;
    }
  }
  for (const id of links.partialIds) rowFor(id).partial = true;
  return Object.fromEntries(byId);
}

// 요청 통계에는 대체 전 실패와 대체 시도가 모두 들어간다.
// 원시 접수 건수는 검색·상세에 남기고, 최종 결과는 같은 날짜의 건별 메시지를 확인할 수 있을 때만 표시한다.
function attachGroupResults(groups, everything, visible, partial, cancelledGroupIds) {
  const byId = new Map();
  const incompleteGroups = new Set();
  for (const item of everything) {
    if (!item.group_id) continue;
    if (!byId.has(item.group_id)) byId.set(item.group_id, []);
    byId.get(item.group_id).push(item);
  }
  const scope = visible === everything ? null : new Set(visible);
  for (const group of groups) {
    const items = byId.get(group.group_id) || [];
    const attempts = items.length + items.filter(item => item.original_message_id).length;
    const complete = !partial && items.length > 0 && (group.inferred || attempts === group.total);
    group.final_counts = complete ? countItems(items).all : null;
    if (scope && complete) group.scoped_final_counts = countItems(items.filter(item => scope.has(item))).all;
    if (group.inferred || (items.length > 0 && attempts === group.total)) continue;
    const status = String(group.status || '').toUpperCase();
    const lastLog = group.last_log?.message || '';
    const cancelled = cancelledGroupIds.has(group.group_id) || ['CANCELED', 'CANCELLED'].includes(status)
      || (!/실패|거절|오류|fail|error|reject/i.test(lastLog)
        && /예약.{0,12}취소|취소.{0,12}예약|(?:cancel\w*.*(?:schedule|reservation)|(?:schedule|reservation).*cancel\w*)/i.test(lastLog));
    const unsent = !group.sent_at && !group.success && !group.replacement && !items.some(item => item.status === 'success');
    // 발송 전 예약·취소 또는 비어 있는 요청은 실제 발송 결과의 누락 근거가 아니다.
    if (unsent && (cancelled || status === 'SCHEDULED' || status === 'PENDING')) continue;
    if (items.length > 0 || group.sent_total > 0 || group.success > 0 || group.failed > 0 || group.pending > 0 || group.replacement > 0) {
      incompleteGroups.add(group.group_id);
    }
  }
  return incompleteGroups;
}

const queryValue = value => (Array.isArray(value) ? value[0] : value);
const emptyCounts = () => ({ total: 0, success: 0, pending: 0, failed: 0, replaced: 0 });
const bad = (res, error) => res.status(400).json({ error });

function kstToday(nowMs) {
  return new Date(nowMs + 9 * 3600000).toISOString().slice(0, 10);
}

// 빈 값은 "필터 없음", 있으면 정규식 검사. 틀리면 null(=400).
function optional(q, name, pattern) {
  const value = String(queryValue(q[name]) ?? '').trim();
  if (!value) return { value: '' };
  return pattern.test(value) ? { value } : null;
}
function optionalCount(q, name) {
  const raw = String(queryValue(q[name]) ?? '').trim();
  if (!raw) return { value: 0 };
  if (!/^\d{1,6}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 100000 ? { value: n } : null;
}

export async function handleSolapiMessages(req, res, { db, fetchImpl, rateLimitCheck: limiter, nowMs } = {}) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  // 칩·탭·쪽 이동마다 1요청. 쏠라피 호출은 날짜별 60초 캐시라 40회여도 외부 호출은 늘지 않는다
  if (!(limiter || rateLimitCheck)(req, res, { windowMs: 60000, max: 40 })) return;

  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const q = req.query || {};
  // 사진 1장의 주소: 발송 내역 상세에서 메시지에 붙은 사진을 보여 준다(쏠라피 보관함의 파일 정보에서 주소만 꺼낸다)
  if (String(queryValue(q.view) || '') === 'image') {
    const imageId = String(queryValue(q.image_id) || '').trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(imageId)) return bad(res, '올바른 사진 ID 가 아닙니다.');
    if (!hasSolapiCredentials()) return res.json({ url: null });
    try {
      const response = await (fetchImpl || fetch)(`https://api.solapi.com/storage/v1/files/${imageId}`, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(8000) });
      const payload = await response.json().catch(() => ({}));
      const url = [payload?.url, payload?.fileUrl, payload?.link, payload?.originalUrl].find(value => typeof value === 'string' && /^https:\/\//.test(value)) || null;
      return res.json({ url, status: response.status, fields: Object.keys(payload || {}).slice(0, 20) });
    } catch {
      return res.status(502).json({ error: '사진을 불러오지 못했습니다' });
    }
  }
  const date = String(queryValue(q.date) || kstToday(now)).trim();
  const audience = String(queryValue(q.audience) || 'all');
  const status = String(queryValue(q.status) || 'all');
  const type = String(queryValue(q.type) || 'all');
  const view = String(queryValue(q.view) || 'groups');
  const groupStatus = String(queryValue(q.group_status) || 'all');
  const channel = String(queryValue(q.channel) || 'all');
  if (!validKstDate(date)) return bad(res, '올바른 조회 날짜가 아닙니다.');
  if (!AUDIENCES.has(audience)) return bad(res, '올바른 구분이 아닙니다.');
  if (!STATUSES.has(status)) return bad(res, '올바른 상태가 아닙니다.');
  if (!VIEWS.has(view)) return bad(res, '올바른 보기가 아닙니다.');
  if (!GROUP_STATUSES.has(groupStatus)) return bad(res, '올바른 그룹 상태가 아닙니다.');
  if (!CHANNELS.has(channel)) return bad(res, '올바른 종류가 아닙니다.');
  // BMS_CAROUSEL_FEED 같은 긴 쏠라피 타입명도 받는다(화면 '메시지종류' 칩이 원래 이름을 보냄)
  if (type !== 'all' && !/^[A-Za-z_]{2,30}$/.test(type)) return bad(res, '올바른 타입이 아닙니다.');
  const pageSizeRaw = String(queryValue(q.page_size) ?? '').trim();
  const pageSize = pageSizeRaw ? Number(pageSizeRaw) : 50;
  if (!PAGE_SIZES.includes(pageSize)) return bad(res, '올바른 쪽 크기가 아닙니다.');
  const to4 = optional(q, 'to4', /^\d{4}$/);
  const from = optional(q, 'from', /^[0-9*-]{4,20}$/);
  const messageId = optional(q, 'message_id', /^[\w-]{1,64}$/);
  const groupId = optional(q, 'group_id', /^[A-Za-z0-9]{10,40}$/);
  const templateId = optional(q, 'template_id', /^[\w-]{1,64}$/);
  const minTotal = optionalCount(q, 'min_total');
  const minSent = optionalCount(q, 'min_sent');
  if (!to4 || !from || !messageId || !groupId || !templateId || !minTotal || !minSent) return bad(res, '올바른 검색 조건이 아닙니다.');
  const requestedPage = Number.parseInt(queryValue(q.page), 10);
  const page = Number.isFinite(requestedPage) ? requestedPage : 1;

  const base = { date, configured: true, partial: false, groups_partial: false, delivery_incomplete: false, checked_at: new Date(now).toISOString() };
  if (!hasSolapiCredentials()) {
    return res.json({
      ...base, configured: false, channel, matrix: buildMatrix([]), hourly: buildHourly([]),
      counts: { all: emptyCounts(), customer: emptyCounts(), staff: emptyCounts(), other: emptyCounts() },
      template_counts: {}, auto_template_counts: null, catalog_counts: null,
      filtered_counts: view === 'messages' ? emptyCounts() : null,
      group_counts: { all: 0, customer: 0, staff: 0, other: 0 },
      types: [], senders: [], pagination: { page: 1, page_size: pageSize, total_items: 0, total_pages: 0 },
      items: [], groups: [], group_map: {},
    });
  }

  const database = db || getDb();
  let solapi;
  let rows;
  let groupResult = null;
  let manualRes = null;
  let autoRes = null;
  const previousDate = new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  try {
    [solapi, { rows }, groupResult, manualRes, autoRes] = await Promise.all([
      fetchSolapiDay(date, { fetchImpl, nowMs: now }).catch(error => { throw Object.assign(new Error('Solapi lookup failed'), { cause: error }); }),
      database.execute({
        sql: `SELECT milestone, recipient_name, order_id, message_subject, provider_msgid, to_phone, status,
                     (status = 'skipped' AND error = 'no_phone') AS missing_phone
                FROM notification_log
               WHERE (created_at AT TIME ZONE 'Asia/Seoul')::date = ?::date`,
        args: [date],
      }),
      // 그룹 조회가 실패해도 메시지만으로 계속한다.
      fetchSolapiGroupsDay(date, { fetchImpl, nowMs: now }).catch(() => null),
      // '보내기' 화면 발송·제작현황 자동 발송 그룹 ID 도 함께 병렬 조회(표가 없거나 실패해도 내역은 그대로 나온다)
      database.execute({
        sql: `SELECT group_id, status FROM sms_manual_sends
               WHERE group_id IS NOT NULL AND (sent_at AT TIME ZONE 'Asia/Seoul')::date = ?::date`,
        args: [date],
      }).catch(() => null),
      database.execute({
        sql: `SELECT template_id, kst_date, status, group_ids FROM sms_auto_sends
               WHERE kst_date IN (?, ?) AND COALESCE(reason, '') <> 'make_migrated'
              UNION ALL SELECT template_id, kst_date, status, group_ids FROM sms_event_sends
               WHERE kst_date IN (?, ?) AND COALESCE(reason, '') <> 'make_migrated'`,
        args: [date, previousDate, date, previousDate],
      }).catch(() => null),
    ]);
  } catch (error) {
    if (/Solapi/i.test(String(error?.message))) {
      return res.status(502).json({ error: '쏠라피 발송내역을 불러오지 못했습니다' });
    }
    throw error;
  }

  const slimGroups = groupResult?.groups || null;
  const groupSources = new Map((slimGroups || []).filter(g => g.groupId).map(g => [g.groupId, groupSource(g.appId)]));
  const manualGroupIds = manualRes ? new Set((manualRes.rows || []).map(row => String(row.group_id))) : null;
  const cancelledGroupIds = new Set((manualRes?.rows || []).filter(row => row.status === 'cancelled').map(row => String(row.group_id)));
  const autoLinks = indexAutoGroups(autoRes?.rows, date);
  const programGroupIds = autoLinks?.programGroupIds || null;
  const failedGroupIds = new Set((slimGroups || []).filter(g => g.groupId && String(g.status).toUpperCase() === 'FAILED' && g.count?.sentTotal === 0).map(g => g.groupId)); // 그룹이 FAILED 이고 나간 건수가 0이면 그 그룹 메시지는 실패로 센다
  const everything = buildItems(solapi.messages, rows || [], { nowMs: now, groupSources, manualGroupIds, programGroupIds, failedGroupIds });
  const matrix = buildMatrix(everything);
  const hourly = buildHourly(everything);
  const all = channel === 'all' ? everything : everything.filter(item => kindOfType(item.type) === channel);
  const counts = countItems(all);
  const byAudience = audience === 'all' ? all : all.filter(item => item.audience === audience);
  const types = countTypes(byAudience);
  const senders = countSenders(byAudience);
  const providerGroups = slimGroups ? buildGroupRows(slimGroups, everything) : [];
  const providerIds = new Set(providerGroups.map(group => group.group_id));
  const inferredGroups = buildGroups(everything.filter(item => !providerIds.has(item.group_id)));
  let allGroups = [...providerGroups, ...inferredGroups]
    .sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
  const incompleteGroups = attachGroupResults(allGroups, everything, byAudience, solapi.partial, cancelledGroupIds);
  const autoTemplateCounts = countAutoTemplates(everything, autoLinks, allGroups, solapi.partial);
  const templateCounts = countTemplates(everything);
  const catalogCounts = countCatalogDeliveries(everything, rows || []);
  for (const item of everything) {
    if (!incompleteGroups.has(item.group_id)) continue;
    if (Object.hasOwn(templateCounts, item.template_id)) templateCounts[item.template_id].partial = true;
    if (Object.hasOwn(catalogCounts, item.catalog_key)) catalogCounts[item.catalog_key].partial = true;
  }
  const scopedAudiences = new Map();
  if (channel !== 'all') {
    for (const item of all) {
      if (!item.group_id) continue;
      if (!scopedAudiences.has(item.group_id)) scopedAudiences.set(item.group_id, new Set());
      scopedAudiences.get(item.group_id).add(item.audience);
    }
    allGroups = allGroups.filter(group => scopedAudiences.has(group.group_id));
  }
  const matchesAudience = (group, wanted) => wanted === 'all' || (channel === 'all'
    ? group.audiences.includes(wanted) : scopedAudiences.get(group.group_id)?.has(wanted));
  const group_counts = { all: allGroups.length, customer: 0, staff: 0, other: 0 };
  for (const group of allGroups) {
    for (const wanted of ['customer', 'staff', 'other']) {
      if (matchesAudience(group, wanted)) group_counts[wanted] += 1;
    }
  }

  let pageRows;
  let pagination;
  let filteredCounts = null;
  let groupMap = {};
  if (view === 'groups') {
    const filteredGroups = allGroups.filter(group => matchesAudience(group, audience)
      && (groupStatus === 'all' || String(group.status || '').toUpperCase() === groupStatus)
      && (!groupId.value || group.group_id === groupId.value)
      && group.total >= minTotal.value && group.sent_total >= minSent.value);
    ({ rows: pageRows, pagination } = paginate(filteredGroups, page, pageSize));
  } else {
    const filtered = byAudience.filter(item => (status === 'all' || item.status === status) && typeMatches(item, type)
      && (!to4.value || item.to.endsWith(to4.value))
      && (!from.value || item.from === from.value)
      && (!messageId.value || item.message_id === messageId.value || item.original_message_id === messageId.value)
      && (!groupId.value || item.group_id === groupId.value)
      && (!templateId.value || item.template_id === templateId.value));
    filteredCounts = countItems(filtered).all;
    ({ rows: pageRows, pagination } = paginate(filtered, page, pageSize));
    const wanted = new Set(pageRows.map(item => item.group_id).filter(Boolean));
    for (const group of allGroups) if (group.group_id && wanted.has(group.group_id)) groupMap[group.group_id] = group;
  }

  return res.json({
    ...base, checked_at: solapi.checked_at || base.checked_at,
    partial: solapi.partial, groups_partial: !slimGroups || groupResult.partial === true || inferredGroups.length > 0,
    groups_lookup_partial: !slimGroups || groupResult.partial === true,
    delivery_incomplete: incompleteGroups.size > 0,
    channel, matrix, hourly,
    counts, template_counts: templateCounts, auto_template_counts: autoTemplateCounts,
    catalog_counts: catalogCounts, filtered_counts: filteredCounts,
    group_counts, types, senders, pagination,
    items: view === 'groups' ? [] : pageRows,
    groups: view === 'groups' ? pageRows : [],
    group_map: groupMap,
  });
}

export default cors((req, res) => handleSolapiMessages(req, res));

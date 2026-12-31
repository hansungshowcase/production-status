import { maskCustomerPhone } from './customerNotificationHistory.js';
import { authHeader, safeText } from './customerReviewDelivery.js';
import { matchReviewCampaign } from './customerReviewCampaigns.js';
import { INTERNAL_ALERT_CONTACTS, assemblyWorkerPhone } from './internalProductionAlerts.js';
import { ALERT_ROUTES, canonicalAlertRecipientName } from './alertRoutes.js';
import { DELIVERY_ALERT_ADMIN_PHONE } from './solapiDeliveryMonitor.js';
import { CATALOG_KINDS, classify, externalByKey, SENDERS, UNCLASSIFIED } from '../../shared/smsTemplateKinds.js';

const SOLAPI_URL = 'https://api.solapi.com/messages/v4/list';
const DAY_MS = 86400000;
const CACHE_TTL_MS = 60000;
const CACHE_MAX_DATES = 8;
const PENDING_REPLACEMENT_GRACE_MS = 600000;
const ASSEMBLY_WORKER_NAMES = ['카우사르', '나타왓', '마카라', '백승정', '까지'];
const CACHE = new Map();
const IN_FLIGHT = new Map();

const digitsOf = value => String(value || '').replace(/\D/g, '');

export function clearSolapiMessageCache() { CACHE.clear(); IN_FLIGHT.clear(); }

// ---------- 직원 번호 목록 (번호는 기존 모듈에서만 가져온다) ----------
let staffDirectory = null;
function directory() {
  if (staffDirectory) return staffDirectory;
  const staff = new Map();
  const sales = new Set();
  const add = (phone, name, isSales = false) => {
    const digits = digitsOf(phone);
    if (!digits) return;
    if (!staff.has(digits)) staff.set(digits, name);
    if (isSales) sales.add(digits);
  };
  for (const contact of Object.values(INTERNAL_ALERT_CONTACTS)) add(contact.phone, contact.name);
  for (const worker of ASSEMBLY_WORKER_NAMES) add(assemblyWorkerPhone(worker), worker);
  for (const [name, phone] of Object.entries(ALERT_ROUTES)) add(phone, canonicalAlertRecipientName(name) || name, true);
  add(DELIVERY_ALERT_ADMIN_PHONE, '관리자');
  staffDirectory = { staff, sales };
  return staffDirectory;
}

// ---------- 타입·상태 ----------
export function typeLabel(type) {
  const raw = String(type || '').toUpperCase();
  if (!raw) return '';
  return raw.replace(/_/g, ' ');
}
const isKakaoType = type => /^(ATA|BMS)/i.test(String(type || ''));
const codeOf = message => {
  const code = String(message?.statusCode || '').trim();
  return /^\d{4}$/.test(code) ? code : null;
};

// 같은 원본·대체 묶음에는 발송 기록과 7일 집계에서 동일한 최종 판정을 적용한다.
export function entryStatus({ orig, final, replaced }, nowMs, failedGroupIds) {
  const groupId = final.groupId || orig.groupId;
  return classifyStatus(final, {
    nowMs, replacementPossible: !replaced && isKakaoType(orig.type) && orig.kakaoOptions?.disableSms !== true,
    groupFailed: Boolean(groupId && failedGroupIds?.has(groupId)),
  });
}

export function classifyStatus(message, { nowMs = Date.now(), replacementPossible = false, groupFailed = false } = {}) {
  const code = codeOf(message);
  // 그룹이 FAILED 이고 나간 건수(sentTotal)가 0이면 메시지 코드가 비었거나 대기·발송중이어도 실패로 본다(2026-11-18). 성공(4000)은 그대로.
  if (groupFailed && code !== '4000') { // 대기·발송중(2000·3000)이나 코드 없음은 코드를 남기지 않는다(발송불가가 아니라 발송실패로 보이게)
    const kept = code && code !== '2000' && code !== '3000' ? code : null;
    return { status: 'failed', status_code: kept, status_label: kept ? `접수 실패 (그룹 실패 ${kept})` : '접수 실패 (그룹 실패)' };
  }
  if (code === '4000') return { status: 'success', status_code: code, status_label: '발송 성공' };
  if (code === '2000') return { status: 'pending', status_code: code, status_label: '발송대기' };
  if (code === '3000') return { status: 'pending', status_code: code, status_label: '발송중' };
  if (code && /^[123]\d{3}$/.test(code)) {
    const age = nowMs - Date.parse(message.dateReported || message.dateCreated || '');
    if (code[0] === '3' && replacementPossible && (!Number.isFinite(age) || age < PENDING_REPLACEMENT_GRACE_MS)) {
      return { status: 'pending', status_code: code, status_label: `대체 발송 대기 (${code})` };
    }
    const word = code[0] === '1' ? '접수 실패' : code[0] === '2' ? '검토 실패' : '발송 실패';
    return { status: 'failed', status_code: code, status_label: `${word} (${code})` };
  }
  return { status: 'pending', status_code: code, status_label: '상태 확인 중' };
}

// ---------- 쏠라피 메시지 → 필요한 필드만 ----------
function slimButtons(buttons) {
  return (Array.isArray(buttons) ? buttons : []).map(button => ({
    linkMo: button?.linkMo, linkPc: button?.linkPc, linkMobile: button?.linkMobile,
  }));
}
function slimLog(log) {
  return (Array.isArray(log) ? log : []).slice(-20).map(entry => ({
    createAt: entry?.createAt || null, message: entry?.message == null ? null : String(entry.message).slice(0, 300),
  }));
}
const FIELD_KEYS = ['hookId', 'hook_id', 'storeId', 'store_id', 'productOrderId'];
export function slimMessage(message = {}) {
  const options = message.kakaoOptions || {};
  const fields = {};
  for (const key of FIELD_KEYS) if (message.customFields?.[key] != null) fields[key] = true;
  return {
    messageId: message.messageId || null, groupId: message.groupId || null,
    to: message.to || '', from: message.from || '', type: message.type || '',
    statusCode: message.statusCode || '', reason: message.reason || message.statusMessage || null,
    dateCreated: message.dateCreated || null, dateReported: message.dateReported || null,
    dateReceived: message.dateReceived || null,
    subject: message.subject ?? null, text: message.text ?? null,
    replacement: message.replacement === true, imageId: message.imageId || null,
    customFields: fields,
    networkName: message.networkName || null, country: message.country || null,
    autoTypeDetect: typeof message.autoTypeDetect === 'boolean' ? message.autoTypeDetect : null,
    dateUpdated: message.dateUpdated || null, dateProcessed: message.dateProcessed || null,
    log: slimLog(message.log),
    kakaoOptions: {
      templateId: options.templateId || null,
      pfId: options.pfId, imageId: options.imageId, disableSms: options.disableSms,
      buttons: slimButtons(options.buttons),
      bms: { imageId: options.bms?.imageId, buttons: slimButtons(options.bms?.buttons) },
    },
  };
}

// ---------- 대체 발송 묶기 ----------
export function collapseReplacements(messages = []) {
  const byKey = new Map();
  const seen = new Set();
  for (const message of messages) {
    if (!message?.messageId || seen.has(message.messageId)) continue;
    seen.add(message.messageId);
    const key = `${digitsOf(message.to) || `x:${message.messageId}`}|${message.groupId || message.messageId}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(message);
  }
  const entries = [];
  for (const list of byKey.values()) {
    list.sort((a, b) => Date.parse(a.dateCreated || '') - Date.parse(b.dateCreated || '') || Number(Boolean(a.replacement)) - Number(Boolean(b.replacement)));
    const local = [];
    for (const message of list) {
      if (message.replacement) {
        // 같은 번호가 두 번 요청된 경우에도 대체 문자는 원본 한 건에 한 번만 연결한다.
        // 먼저 접수된 미연결 원본부터 확인하고 이미 성공한 건이나 다른 승인 문구를 덮어쓰지 않는다.
        const templateId = message.kakaoOptions?.templateId;
        const target = local.find(({ orig, replaced }) => !replaced && !orig.replacement
          && codeOf(orig) !== '4000' && orig.kakaoOptions?.disableSms !== true
          && (isKakaoType(orig.type) || orig.kakaoOptions?.templateId)
          && (!templateId || !orig.kakaoOptions?.templateId || templateId === orig.kakaoOptions.templateId));
        if (target) {
          target.final = message;
          target.replaced = true;
          continue;
        }
      }
      local.push({ orig: message, final: message, replaced: false });
    }
    entries.push(...local);
  }
  return entries;
}

// ---------- DB 대조 ----------
const MILESTONE_LABELS = [
  [/^ordered$/, '주문 접수'], [/^started$/, '제작 시작'], [/^packed$/, '포장 완료'], [/^shipped$/, '출고 완료'],
  [/^rescheduled/, '일정 변경'], [/^review:blog$/, '리뷰 이벤트(블로그)'], [/^review:sns$/, '리뷰 이벤트(SNS)'],
  [/^internal_assembly_daily$/, '조립 팀원 알림'], [/^internal_overdue_/, '지연 알림'],
  [/^internal_ship_day$/, '출고일 알림'], [/^sms_delivery_/, '수신 이상 경고'], [/^solapi_health_/, '연동 이상 경고'], [/^internal_/, '생산 알림'],
];
function milestoneCategory(milestone) {
  for (const [pattern, label] of MILESTONE_LABELS) if (pattern.test(milestone)) return label;
  return milestone || '고객 문자';
}

export function buildDbIndex(rows = []) {
  const index = new Map();
  for (const row of rows) {
    const id = String(row?.provider_msgid || '').trim();
    if (!id) continue;
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(row);
  }
  return index;
}

export function findDbRow(index, message) {
  const direct = index.get(message.messageId);
  if (direct?.length) return direct[0];
  const rows = message.groupId ? index.get(message.groupId) : null;
  if (!rows?.length) return null;
  const mask = maskCustomerPhone(message.to);
  const matched = rows.filter(row => {
    const stored = maskCustomerPhone(row.to_phone);
    return stored && mask && stored === mask;
  });
  if (matched.length) return matched[0];
  const unknownPhone = rows.filter(row => !maskCustomerPhone(row.to_phone));
  return unknownPhone.length === 1 && rows.length === 1 ? unknownPhone[0] : null;
}

// ---------- 구분·종류 ----------
export function classifyAudience(entry, dbRow, source = null, { originLabel = '' } = {}) {
  const { staff, sales } = directory();
  const phone = digitsOf(entry.final.to);
  const staffName = staff.get(phone) || null;
  const review = matchReviewCampaign(entry.orig) || matchReviewCampaign(entry.final);
  const reviewCategory = review ? `리뷰 이벤트(${review.id === 'blog' ? '블로그' : 'SNS'})` : null;
  if (dbRow) {
    const milestone = String(dbRow.milestone || '');
    let audience = 'customer';
    let category = milestoneCategory(milestone);
    if (milestone === 'chonbe_alert') {
      audience = sales.has(phone) ? 'staff' : 'other';
      category = audience === 'staff' ? '분체 알림(영업)' : '분체 알림(기타 수신)';
    } else if (milestone.startsWith('internal_') || milestone.startsWith('sms_delivery_') || milestone.startsWith('solapi_health_')) audience = 'staff';
    return { audience, category, name: dbRow.recipient_name || staffName || null, matched: true };
  }
  if (reviewCategory) return { audience: staffName ? 'staff' : 'customer', category: reviewCategory, name: staffName, matched: false };
  if (staffName) return { audience: 'staff', category: '직원 문자(기록 없음)', name: staffName, matched: false };
  return { audience: 'customer', category: externalCategory(entry, source, { originLabel }), name: null, matched: false, external: true };
}

// 우리 기록에 없는 고객 문자: 본문 첫머리로 종류, 쏠라피 연동 표시(customFields 키)로 발송처를 붙인다.
const EXTERNAL_TOPICS = [
  [/주문이 정상|주문(이)? 접수|주문 확인/, '주문 안내'],
  [/출고일|출고 안내|출고되었|출고 예정/, '출고 안내'],
  [/무료 지원 이벤트/, '무료 지원 이벤트'],
  [/유튜브 인터뷰/, '유튜브 인터뷰'],
  [/주의사항 안내/, '주의사항 안내'],
  [/리뷰|후기/, '리뷰 안내'],
];
export const SOURCE_NAMES = { AUTO: '쏠라피 자동화', COMM: '스마트스토어 연동', API: '다른 API 프로그램', APP: '쏠라피 앱' };
// 우리 기록에 없는 발송의 보낸 곳: 문구 표(메이크 등)에서 찾은 이름. 못 찾으면 null.
function externalClassification(entry, source = null) {
  const { orig, final } = entry;
  const review = matchReviewCampaign(orig) || matchReviewCampaign(final);
  return classify({
    type: orig.type, templateId: orig.kakaoOptions?.templateId || final.kakaoOptions?.templateId,
    subject: orig.subject ?? final.subject, text: orig.text ?? final.text,
    reviewId: review ? review.id : undefined, source, customFields: orig.customFields,
  });
}

function externalSender(entry, source = null, found = externalClassification(entry, source)) {
  // 제작현황 문구 판정은 여기서 쓰지 않는다(우리 기록과 맞은 것만 제작현황). 외부 문구 표에서 찾은 것만 이름으로 쓴다.
  return String(found.key || '').startsWith(`${UNCLASSIFIED}/`) || found.sender === SENDERS.program ? null : (found.sender || null);
}
export function externalCategory(entry, source = null, { originLabel = '' } = {}) {
  const text = [entry.orig.subject, entry.orig.text, entry.final.subject, entry.final.text].filter(Boolean).join(' ').slice(0, 300);
  const found = EXTERNAL_TOPICS.find(([pattern]) => pattern.test(text));
  const topic = found ? found[1] : /\(광고\)/.test(text) ? '광고 문자' : '기타 고객 문자';
  const fields = entry.orig.customFields || {};
  const sourceName = originLabel || externalSender(entry, source) || SOURCE_NAMES[source] || ((fields.storeId || fields.store_id || fields.productOrderId) ? '스마트스토어 연동'
    : (fields.hookId || fields.hook_id) ? '쏠라피 자동발송' : '외부 발송');
  return `${topic}(${sourceName})`;
}

// ---------- item / group ----------
const TYPE_NAMES = { SMS: '단문문자', LMS: '장문문자', MMS: '사진문자', ATA: '알림톡', CTA: '친구톡', CTI: '친구톡', NSA: '네이버톡' };
export function typeName(type) {
  const raw = String(type || '').toUpperCase();
  if (!raw) return '';
  if (raw.startsWith('BMS')) return '브랜드메시지';
  if (raw.startsWith('RCS')) return 'RCS';
  return TYPE_NAMES[raw] || raw;
}
export function textBytes(text) {
  let bytes = 0;
  for (const ch of String(text ?? '')) bytes += ch.codePointAt(0) >= 0x80 ? 2 : 1;
  return bytes;
}
function statusText(state, code, replaced = false) {
  if (state.status === 'success') return replaced ? '문자대체 발송' : '발송완료';
  if (state.status === 'failed') return code && /^[12]/.test(code) ? '발송불가' : '발송실패';
  if (/^대체 발송 대기/.test(state.status_label)) return '대체발송대기';
  if (code === '2000') return '발송대기';
  if (code === '3000') return '발송중';
  return '상태확인중';
}
function sourceOf(groupSources, groupId) {
  if (!groupSources || !groupId) return null;
  const value = groupSources instanceof Map ? groupSources.get(groupId) : groupSources[groupId];
  return value || null;
}
const nullable = value => (value == null || value === '' ? null : String(value));

// 기본 알림은 쏠라피 ID로 대조한 기록만 인정한다. 문구가 비슷한 직접·자동 발송은 합산하지 않는다.
function catalogKey(milestone) {
  if (!milestone) return null;
  if (/^rescheduled:/.test(milestone)) return 'customer_rescheduled';
  if (['internal_assembly_daily', 'internal_packing_due'].includes(milestone)) return 'internal_overdue_packing';
  if (milestone === 'sms_delivery_final_failure_admin_alert') return 'sms_delivery_block_admin_alert';
  if (Object.hasOwn(CATALOG_KINDS, 'customer_' + milestone)) return 'customer_' + milestone;
  return Object.hasOwn(CATALOG_KINDS, milestone) ? milestone : null;
}

export function countCatalogDeliveries(items, rows) {
  const result = new Map();
  const matched = new Set();
  const countsFor = key => {
    if (!result.has(key)) result.set(key, blankCount());
    return result.get(key);
  };
  for (const item of items) {
    if (!item.catalog_key) continue;
    const counts = countsFor(item.catalog_key);
    if (item.catalog_unverified) { counts.partial = true; continue; }
    counts.total += 1;
    counts[item.status] += 1;
    if (item.replacement) counts.replaced += 1;
    for (const id of [item.message_id, item.original_message_id]) {
      if (id) matched.add(item.catalog_key + '/' + id);
    }
    if (item.group_id) {
      // 여러 수신자가 공유하는 요청 ID만으로 다른 수신자까지 일치했다고 판단하지 않는다.
      const key = item.catalog_key + '/' + item.group_id + '/';
      matched.add(key + item.to);
      matched.add(key);
    }
  }
  for (const row of rows) {
    const key = catalogKey(row.milestone);
    // 주문에 수신번호가 없어 요청 전 제외된 경우만 안내하고 실제 발송 합계에는 넣지 않는다.
    if (key && row.status === 'skipped' && row.missing_phone === true) countsFor(key).missing_phone = true;
    if (!key || !['success', 'failed', 'uncertain'].includes(row.status)) continue;
    const id = key + '/' + String(row.provider_msgid || '').trim();
    if (!matched.has(id) && !matched.has(id + '/' + maskCustomerPhone(row.to_phone))) countsFor(key).partial = true;
  }
  return Object.fromEntries(result);
}

export function buildItems(messages, dbRows = [], { nowMs = Date.now(), groupSources = null, manualGroupIds = null, programGroupIds = null, failedGroupIds = null } = {}) {
  const index = buildDbIndex(dbRows);
  const items = collapseReplacements(messages).map(entry => {
    const { orig, final, replaced } = entry;
    const dbRow = findDbRow(index, final) || (replaced ? findDbRow(index, orig) : null);
    const source = sourceOf(groupSources, final.groupId || orig.groupId);
    const groupId = final.groupId || orig.groupId;
    const isManual = Boolean(groupId && manualGroupIds?.has(groupId));
    const isProgram = Boolean(dbRow || (groupId && programGroupIds?.has(groupId)));
    const originLabel = isManual ? '보내기 화면' : (isProgram ? SENDERS.program : '');
    const kind = classifyAudience(entry, dbRow, source, { originLabel });
    const state = entryStatus(entry, nowMs, failedGroupIds);
    const external = !isManual && !isProgram ? externalClassification(entry, source) : null;
    const catalog = externalByKey(external?.key);
    const key = catalogKey(dbRow?.milestone) || catalog?.key;
    const fields = orig.customFields || {};
    const commerce = source === 'COMM' || fields.storeId || fields.store_id || fields.productOrderId;
    const unverified = catalog && !catalog.match.templateId
      && (!manualGroupIds || !programGroupIds || (catalog.sender === SENDERS.commerce && !commerce));
    const senderLabel = isManual ? '보내기 화면'
      : isProgram ? SENDERS.program : (externalSender(entry, source, external) || SOURCE_NAMES[source] || SENDERS.unknown);
    const replacedReason = replaced ? (safeText(orig.reason || null) || (codeOf(orig) ? classifyStatus(orig).status_label : null)) : null;
    let subject = safeText(final.subject ?? dbRow?.message_subject ?? null);
    let text = safeText(final.text);
    // 2026-11-16 사장님 "누르면 어떤 메시지인지 정확히 보여야 해 어떤 이미지인지도": 외부 발송도 본문을 자르지 않는다(링크·전화번호 가림은 그대로)
    const disableSms = orig.kakaoOptions?.disableSms;
    const logs = (final.log?.length ? final.log : orig.log) || [];
    return {
      message_id: final.messageId, original_message_id: replaced ? orig.messageId : null, group_id: groupId || null, created_at: orig.dateCreated || null,
      audience: kind.audience, category: kind.category, ...(key ? { catalog_key: key } : {}),
      ...(unverified ? { catalog_unverified: true } : {}),
      recipient_name: kind.name ? safeText(kind.name) : null,
      to: maskCustomerPhone(final.to) || '', from: maskCustomerPhone(final.from) || '',
      type: final.type, type_label: replaced ? `${typeLabel(orig.type)} → ${typeLabel(final.type)}` : typeLabel(final.type),
      replaced_from: replaced ? orig.type : null,
      ...state,
      source,
      status_text: statusText(state, state.status_code, replaced || final.replacement === true),
      sender_label: senderLabel, replaced_reason: replacedReason,
      reason: safeText(final.reason || null),
      network_name: nullable(final.networkName), country: nullable(final.country),
      auto_type_detect: typeof final.autoTypeDetect === 'boolean' ? final.autoTypeDetect : null,
      replacement: replaced || final.replacement === true,
      disable_sms: typeof disableSms === 'boolean' ? disableSms : null,
      template_id: nullable(orig.kakaoOptions?.templateId || final.kakaoOptions?.templateId),
      bytes: textBytes(final.text), type_name: typeName(replaced ? orig.type : final.type),
      updated_at: final.dateUpdated || null, processed_at: final.dateProcessed || null,
      log: logs.slice(-20).map(entry => ({ at: entry.createAt || null, message: safeText(entry.message) })),
      reported_at: final.dateReported || null, received_at: state.status === 'success' ? final.dateReceived || null : null,
      subject, text,
      image_id: nullable(final.imageId || orig.imageId || orig.kakaoOptions?.imageId || final.kakaoOptions?.imageId || orig.kakaoOptions?.bms?.imageId || final.kakaoOptions?.bms?.imageId),
    };
  });
  return items.sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
}

const blankCount = () => ({ total: 0, success: 0, pending: 0, failed: 0, replaced: 0 });
export function countItems(items) {
  const counts = { all: blankCount(), customer: blankCount(), staff: blankCount(), other: blankCount() };
  for (const item of items) {
    for (const key of ['all', item.audience]) {
      counts[key].total += 1;
      counts[key][item.status] += 1;
      if (item.replacement) counts[key].replaced += 1;
    }
  }
  return counts;
}

export function countTypes(items) {
  const map = new Map();
  for (const item of items) {
    for (const type of new Set([item.type, item.replaced_from].filter(Boolean))) {
      map.set(type, (map.get(type) || 0) + 1);
    }
  }
  return [...map.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

export function typeMatches(item, type) {
  if (!type || type === 'all') return true;
  const wanted = String(type).toUpperCase();
  const names = [item.type, item.replaced_from].filter(Boolean).map(value => String(value).toUpperCase());
  return names.some(name => name === wanted || (wanted === 'BMS' && name.startsWith('BMS')));
}

export function buildGroups(items) {
  const map = new Map();
  for (const item of [...items].reverse()) {
    const key = item.group_id || item.message_id;
    if (!map.has(key)) {
      map.set(key, {
        group_id: item.group_id, created_at: item.created_at, audience: item.audience, audiences: [], category: item.category,
        type_label: item.type_label, total: 0, success: 0, pending: 0, failed: 0, recipients_preview: [],
        updated_at: item.updated_at || item.created_at, sent_at: null, completed_at: null, status: null, status_label: null,
        source: item.source || null, types: [], sent_total: null, registered_failed: null, replacement: 0, refund: null,
        is_refunded: false, last_log: null, inferred: true,
      });
    }
    const group = map.get(key);
    group.total += 1;
    group[item.status] += 1;
    if (item.replacement) group.replacement += 1;
    if (item.audience && !group.audiences.includes(item.audience)) group.audiences.push(item.audience);
    group.audience = group.audiences.length > 1 ? 'mixed' : group.audiences[0] || null;
    for (const type of [item.replaced_from, item.type]) {
      const typeKeyName = String(type || '').toUpperCase().startsWith('BMS') ? 'BMS' : type;
      if (typeKeyName && !group.types.includes(typeKeyName)) group.types.push(typeKeyName);
    }
    const label = item.recipient_name || item.to;
    if (label && group.recipients_preview.length < 3 && !group.recipients_preview.includes(label)) group.recipients_preview.push(label);
  }
  return [...map.values()].sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));
}

export const PAGE_SIZES = [20, 50, 100];
export function paginate(list, page, pageSize = 50) {
  const size = PAGE_SIZES.includes(pageSize) ? pageSize : 50;
  const totalPages = Math.ceil(list.length / size);
  const effective = totalPages > 0 ? Math.min(Math.max(1, page), totalPages) : 1;
  return {
    rows: list.slice((effective - 1) * size, effective * size),
    pagination: { page: effective, page_size: size, total_items: list.length, total_pages: totalPages },
  };
}

export function countSenders(items) {
  const map = new Map();
  for (const item of items) if (item.from) map.set(item.from, (map.get(item.from) || 0) + 1);
  return [...map.entries()].map(([from, count]) => ({ from, count })).sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));
}

export function hasSolapiCredentials() {
  return Boolean(process.env.SOLAPI_API_KEY && process.env.SOLAPI_API_SECRET);
}

// ---------- 쏠라피 조회 (그날 KST, 최대 3쪽) ----------
export async function fetchSolapiDay(date, { fetchImpl = fetch, nowMs = Date.now(), fresh = false } = {}) {
  const hit = CACHE.get(date);
  if (!fresh && hit && nowMs - hit.at >= 0 && nowMs - hit.at < CACHE_TTL_MS) return hit.value;
  if (!fresh && fetchImpl === fetch && IN_FLIGHT.has(date)) return IN_FLIGHT.get(date);
  const work = (async () => {
    const start = Date.parse(`${date}T00:00:00+09:00`);
    const messages = [];
    let startKey = null;
    let partial = false;
    for (let page = 0; page < 3; page += 1) {
      const url = new URL(SOLAPI_URL);
      url.searchParams.set('startDate', new Date(start).toISOString());
      url.searchParams.set('endDate', new Date(start + DAY_MS).toISOString());
      url.searchParams.set('limit', '500');
      if (startKey) url.searchParams.set('startKey', startKey);
      const response = await fetchImpl(url, { headers: { Authorization: authHeader() }, signal: AbortSignal.timeout(8000) });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.messageList || typeof payload.messageList !== 'object') {
        throw new Error(`Solapi message lookup failed: HTTP ${response.status}`);
      }
      for (const [key, message] of Object.entries(payload.messageList)) {
        const at = Date.parse(message?.dateCreated || '');
        const messageId = message?.messageId || (!Array.isArray(payload.messageList) && key);
        if (!messageId || !Number.isFinite(at)) { partial = true; continue; }
        if (at >= start && at < start + DAY_MS) messages.push(slimMessage({ ...message, messageId }));
      }
      startKey = payload.nextKey || null;
      if (!startKey) break;
      if (page === 2) partial = true;
    }
    const value = { messages, partial, checked_at: new Date(nowMs).toISOString() };
    if (!CACHE.has(date) || nowMs >= CACHE.get(date).at) CACHE.set(date, { at: nowMs, value });
    while (CACHE.size > CACHE_MAX_DATES) CACHE.delete(CACHE.keys().next().value);
    return value;
  })();
  if (fetchImpl === fetch) IN_FLIGHT.set(date, work);
  try {
    return await work;
  } finally {
    if (IN_FLIGHT.get(date) === work) IN_FLIGHT.delete(date);
  }
}

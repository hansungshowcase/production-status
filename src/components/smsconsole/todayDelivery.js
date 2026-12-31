import { externalByKey, SENDERS } from '../../../shared/smsTemplateKinds.js';
import { getKstToday } from '../../utils/dateUtils.js';

// 세 가지 ID는 서로 대체할 수 없다. 조회가 온전한 경우에만 누락된 키가 발송 없음이다.
export function todayDelivery({ log, templateId, autoId, catalogKey, autoStatus, audience }, now = new Date()) {
  const external = catalogKey && externalByKey(catalogKey);
  if (external?.sender === SENDERS.cafe24) return { tone: 'idle', text: '카페24에서 확인' };
  const unavailable = { tone: 'unknown', text: '오늘 발송 결과 확인 불가' };
  const today = getKstToday(now);
  const miss = autoId && autoStatus?.effective && autoStatus.region_miss;
  const review = autoId && autoStatus?.effective && autoStatus.region_review?.date === today ? autoStatus.region_review : null;
  const issues = [];
  if (review?.unknown) issues.push('배송지에 시·군·구 또는 우편번호가 필요한 주문이 있습니다.');
  if (review?.missing_phone) issues.push('휴대폰 번호 확인이 필요한 서울·경기 주문이 있습니다.');
  if (issues.length) unavailable.note = issues.join(' ');
  else if (miss?.date === today && /^\d{4}-\d{2}-\d{2}$/.test(miss.basis)) {
    unavailable.note = `${miss.basis.slice(5).replace('-', '/')} 기준 주문 중 서울·경기로 확인된 배송지가 없습니다.`;
  }
  if (log === undefined) return { tone: 'idle', text: '오늘 발송 확인 중…' };
  if (!log?.configured || log.partial || log.stale || log.date !== today) return unavailable;
  const [map, id] = audience ? [log.counts, audience]
    : templateId ? [log.template_counts, templateId]
    : autoId ? [log.auto_template_counts, autoId] : [log.catalog_counts, catalogKey];
  if (!id || !map || typeof map !== 'object' || Array.isArray(map)) return unavailable;
  const incomplete = log.delivery_incomplete || (log.groups_lookup_partial ?? log.groups_partial);
  const idle = { ...unavailable, tone: 'idle', text: '오늘 발송 없음' };
  if (review?.already_invited && !issues.length) idle.note = '다른 공정에서 동일한 유튜브 안내를 이미 발송 요청했습니다.';
  if (!Object.hasOwn(map, id)) return audience || incomplete ? unavailable : idle;
  const row = map[id];
  if (!row || row.partial || (log.groups_partial && row.pending)) return unavailable;
  const { total, success, failed, pending } = row;
  if (![total, success, failed, pending].every(n => Number.isInteger(n) && n >= 0)
    || total !== success + failed + pending) return unavailable;
  if (!total) {
    if (incomplete) return unavailable;
    return row.missing_phone ? { tone: 'pending', text: '오늘 발송 없음 · 수신번호 누락' } : idle;
  }
  const tone = failed ? 'failed' : pending ? 'pending' : 'success';
  const text = success === total
    ? `오늘 ${total}건 발송 성공`
    : '오늘 ' + [success && `성공 ${success}건`, failed && `실패 ${failed}건`, pending && `대기 ${pending}건`].filter(Boolean).join(' · ');
  const notes = [...issues];
  if (templateId && (row.staff_success || row.other_success)) {
    if (row.customer_success) notes.push(`고객 ${row.customer_success}건`);
    if (row.staff_success) notes.push(`직원 ${row.staff_success}건`);
    if (row.other_success) notes.push(`기타 ${row.other_success}건`);
  }
  if (row.missing_phone) notes.push('수신번호가 없어 제외된 주문이 있습니다.');
  if (!audience && row.replaced) notes.push(`문자 대체 ${row.replaced}건 포함`);
  return { tone, text: log.delivery_incomplete ? text + ' · 일부 확인' : text, note: notes.join(' · ') };
}

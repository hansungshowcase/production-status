import { externalByKey, SENDERS } from '../../../shared/smsTemplateKinds.js';
import { getKstToday } from '../../utils/dateUtils.js';

// 세 가지 ID는 서로 대체할 수 없다. 조회가 온전한 경우에만 누락된 키가 발송 없음이다.
export function todayDelivery({ log, templateId, autoId, catalogKey }, now = new Date()) {
  const external = catalogKey && externalByKey(catalogKey);
  if (external?.sender === SENDERS.cafe24) return { tone: 'idle', text: '카페24에서 확인' };
  const unavailable = { tone: 'unknown', text: '오늘 발송 결과 확인 불가' };
  if (log === undefined) return { tone: 'idle', text: '오늘 발송 확인 중…' };
  if (!log?.configured || log.partial || log.stale || log.date !== getKstToday(now)) return unavailable;
  const [map, id] = templateId ? [log.template_counts, templateId]
    : autoId ? [log.auto_template_counts, autoId] : [log.catalog_counts, catalogKey];
  if (!id || !map || typeof map !== 'object' || Array.isArray(map)) return unavailable;
  const idle = { tone: 'idle', text: '오늘 발송 없음' };
  if (!Object.hasOwn(map, id)) return idle;
  const row = map[id];
  if (!row || row.partial || (log.groups_partial && row.pending)) return unavailable;
  const { total, success, failed, pending } = row;
  if (![total, success, failed, pending].every(n => Number.isInteger(n) && n >= 0)
    || total !== success + failed + pending) return unavailable;
  if (!total) return idle;
  const tone = failed ? 'failed' : pending ? 'pending' : 'success';
  const text = success === total
    ? `오늘 ${total}건 발송 성공`
    : '오늘 ' + [success && `성공 ${success}건`, failed && `실패 ${failed}건`, pending && `대기 ${pending}건`].filter(Boolean).join(' · ');
  const notes = [];
  if (templateId && (row.staff_success || row.other_success)) {
    if (row.customer_success) notes.push(`고객 ${row.customer_success}건`);
    if (row.staff_success) notes.push(`직원 ${row.staff_success}건`);
    if (row.other_success) notes.push(`기타 ${row.other_success}건`);
  }
  if (row.replaced) notes.push(`문자 대체 ${row.replaced}건 포함`);
  return { tone, text, note: notes.join(' · ') };
}

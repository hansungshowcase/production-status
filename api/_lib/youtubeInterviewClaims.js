import { parseAutoChain, storedImages } from './smsTextTemplates.js';

const INTERVIEW_STEPS = new Map([[34, '조립작업'], [35, '용접작업']]);
const isInterviewText = value => /유튜브\s*인터뷰/.test(String(value || ''));
const protectedHistory = `(status <> 'failed' OR reason IN ('080 수신거부', '수신번호 거절'))`;

export function isInterviewRule(template) {
  const step = INTERVIEW_STEPS.get(Number(template?.id));
  const chain = parseAutoChain(template?.auto_chain);
  return Boolean(step && template.auto_step === step
    && template.auto_kind === 'process_completed_plus_days'
    && Number(template.auto_days) === 1 && Number(template.auto_repeat) === 1
    && template.auto_audience === 'customer' && template.auto_msg_type === 'ad'
    && !template.auto_ata_template && chain?.plain === true && chain.region === 'seoul_gyeonggi'
    && !chain.after && chain.from && isInterviewText(template.name) && isInterviewText(template.body));
}

// 실제 발송 내용과 사진 순서가 같은 문구끼리만 하나의 캠페인으로 취급한다.
function sameMessage(first, second) {
  const a = parseAutoChain(first.auto_chain);
  const b = parseAutoChain(second.auto_chain);
  const firstImages = Array.isArray(first.images) ? first.images : storedImages(first);
  const secondImages = Array.isArray(second.images) ? second.images : storedImages(second);
  return String(first.body || '').trim() === String(second.body || '').trim()
    && a.subject === b.subject && a.from === b.from
    && firstImages.length === secondImages.length
    && firstImages.every((image, index) => image === secondImages[index]);
}

// 현재 설정을 비교한 뒤 선점 전에 설정이 바뀌었는지도 확인한다. 큰 사진 원문을 쿼리 파라미터로 다시 보내지 않는다.
const RULE_TOKEN = `md5(jsonb_build_array(id, name, body, image, images, auto_kind, auto_days, auto_step, auto_repeat,
  auto_audience, auto_msg_type, auto_ata_template, auto_chain, auto_enabled, auto_start_date, auto_send_from, auto_send_time)::text)`;

async function currentPair(db, template) {
  const id = Number(template.id);
  const peerId = id === 34 ? 35 : 34;
  const { rows } = await db.execute({
    sql: `SELECT id, name, body, image, images, auto_kind, auto_days, auto_step, auto_repeat, auto_audience,
                 auto_msg_type, auto_ata_template, auto_chain, auto_enabled, auto_start_date, auto_send_from, auto_send_time,
                 ${RULE_TOKEN} AS rule_token
            FROM sms_text_templates WHERE id IN (?, ?)`,
    args: [id, peerId],
  });
  const normalize = row => row ? { ...row, images: storedImages(row) } : null;
  const own = normalize(rows.find(row => Number(row.id) === id));
  const peer = normalize(rows.find(row => Number(row.id) === peerId));
  const ownMatches = isInterviewRule(own) && sameMessage(template, own)
    && ['auto_start_date', 'auto_send_from', 'auto_send_time'].every(key => String(template[key] || '') === String(own[key] || ''));
  const paired = ownMatches && isInterviewRule(peer) && sameMessage(own, peer);
  return { own, peer, ownMatches, paired, peerId };
}

export async function loadInterviewHistory(db, template, today, { sameDayOnly = false } = {}) {
  if (!isInterviewRule(template)) return [];
  const { own, peer, paired, peerId } = await currentPair(db, template);
  if (!paired) return [];
  const { rows } = await db.execute({
    sql: `SELECT phone_hash, order_id, round, status, kst_date, reason
            FROM sms_auto_sends
           WHERE template_id = ? AND COALESCE(kind, '') <> 'catchup' AND ${protectedHistory}
             ${sameDayOnly ? 'AND kst_date = ?' : ''}
             AND EXISTS (SELECT 1 FROM sms_text_templates WHERE id = ? AND ${RULE_TOKEN} = ?)
             AND EXISTS (SELECT 1 FROM sms_text_templates WHERE id = ? AND ${RULE_TOKEN} = ?)`,
    args: [peerId, ...(sameDayOnly ? [today] : []), Number(own.id), own.rule_token, peerId, peer.rule_token],
  });
  return rows || [];
}

// 같은 조회 결과를 보고 두 문구가 동시에 실행돼도 Serializable 선점에서 다른 문구의 이력을 재확인한다.
// 자기 문구의 실패 행 정리·발송·결과 기록은 종전 호출자가 수행한다.
export async function claimInterview(db, template, sendList, today, { sameDayOnly = false } = {}) {
  if (!isInterviewRule(template) || sendList.some(target => target.catchup || Number(target.round) !== 1)) {
    throw new Error('올바른 유튜브 일반 발송 선점 조건이 아닙니다.');
  }
  if (!sendList.length) return [];
  if (typeof db.atomicBatch !== 'function') throw new Error('유튜브 발송의 동시 선점을 확인할 수 없습니다.');
  const { own, peer, ownMatches, paired, peerId } = await currentPair(db, template);
  if (!ownMatches || own.auto_enabled !== true) return [];
  const rowsSql = sendList.map(() => '(?::bigint, ?::text, ?::text, ?::bigint, ?::text, ?::text, ?::int)').join(', ');
  const rowsArgs = sendList.flatMap(t => [Number(template.id), t.hash, t.phone.slice(-4), t.orderId, t.shipDate, today, t.round]);
  const peerGuard = peer
    ? `EXISTS (SELECT 1 FROM sms_text_templates WHERE id = ? AND ${RULE_TOKEN} = ?)`
    : 'NOT EXISTS (SELECT 1 FROM sms_text_templates WHERE id = ?)';
  const sameCampaign = paired ? ` OR (history.template_id = ? AND COALESCE(history.kind, '') <> 'catchup'${sameDayOnly ? ' AND history.kst_date = ?' : ''})` : '';
  const [result] = await db.atomicBatch([{
    sql: `INSERT INTO sms_auto_sends (template_id, phone_hash, phone_last4, order_id, ship_date, kst_date, status, round)
          SELECT target.template_id, target.phone_hash, target.phone_last4, target.order_id, target.ship_date, target.kst_date, 'claimed', target.round
            FROM (VALUES ${rowsSql}) AS target(template_id, phone_hash, phone_last4, order_id, ship_date, kst_date, round)
           WHERE EXISTS (SELECT 1 FROM sms_text_templates WHERE id = ? AND ${RULE_TOKEN} = ?)
             AND ${peerGuard}
             AND NOT EXISTS (
               SELECT 1 FROM sms_auto_sends history
                WHERE (history.template_id = target.template_id${sameCampaign})
                  AND history.round = target.round
                  AND (history.phone_hash = target.phone_hash OR history.order_id = target.order_id)
                  AND ${protectedHistory}
             )
          ON CONFLICT DO NOTHING RETURNING id, phone_hash, round`,
    args: [...rowsArgs, Number(own.id), own.rule_token, peerId, ...(peer ? [peer.rule_token] : []), ...(paired ? [peerId, ...(sameDayOnly ? [today] : [])] : [])],
  }]);
  return result.rows || [];
}

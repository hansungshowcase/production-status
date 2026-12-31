import assert from 'node:assert/strict';
import test from 'node:test';
import { isInterviewRule, loadInterviewHistory, claimInterview } from '../api/_lib/youtubeInterviewClaims.js';

const TODAY = '2026-12-31';
const YESTERDAY = '2026-12-30';
const phone = n => '0100000' + String(n).padStart(4, '0');
const hash = n => String(n).padStart(64, '0');
const target = (n, orderId = n) => ({ hash: hash(n), phone: phone(n), orderId, shipDate: YESTERDAY, round: 1 });
const rule = (id, over = {}) => ({
  id, name: '유튜브 인터뷰 안내', body: '유튜브 인터뷰 참여 안내', images: ['photo-one', 'photo-two'],
  auto_kind: 'process_completed_plus_days', auto_step: id === 34 ? '조립작업' : '용접작업',
  auto_days: 1, auto_repeat: 1, auto_audience: 'customer', auto_msg_type: 'ad', auto_ata_template: '',
  auto_chain: { plain: true, region: 'seoul_gyeonggi', subject: '참여 안내', from: '0212345678' }, auto_enabled: true,
  ...over,
});
const rawRule = (id, over = {}) => {
  const row = rule(id, over);
  return { ...row, images: JSON.stringify(row.images), auto_chain: JSON.stringify(row.auto_chain), rule_token: `token-${id}` };
};
const history = (id, n, over = {}) => ({
  template_id: id, phone_hash: hash(n), order_id: n, round: 1, status: 'sent', kst_date: TODAY, ...over,
});

// 이 모형은 전송하지 않고 기존 행과 Serializable 선점 쿼리 계약만 검사한다.
function fakeDb({ templates = [rawRule(34), rawRule(35)], rows = [], beforeClaim } = {}) {
  const state = { templates, rows: [...rows], selects: [], claims: [], nextId: 1 };
  let transactionTail = Promise.resolve();
  const protectedRow = row => row.status !== 'failed' || ['080 수신거부', '수신번호 거절'].includes(row.reason);
  const current = id => state.templates.find(row => Number(row.id) === Number(id));
  return {
    state,
    async execute({ sql, args }) {
      state.selects.push({ sql, args });
      if (sql.includes('WHERE id IN (?, ?)')) return { rows: state.templates.filter(row => args.includes(row.id)).map(row => ({ ...row })) };
      assert.match(sql, /FROM sms_auto_sends/);
      assert.match(sql, /status <> 'failed' OR reason IN \('080 수신거부', '수신번호 거절'\)/);
      assert.match(sql, /COALESCE\(kind, ''\) <> 'catchup'/);
      const sameDay = sql.includes('AND kst_date = ?');
      const [peerId, ...rest] = args;
      const [ownId, ownToken, checkedPeerId, peerToken] = sameDay ? rest.slice(1) : rest;
      assert.equal(peerId, checkedPeerId);
      if (current(ownId)?.rule_token !== ownToken || current(peerId)?.rule_token !== peerToken) return { rows: [] };
      return { rows: state.rows.filter(row => row.template_id === peerId && row.kind !== 'catchup' && protectedRow(row)
        && (!sameDay || row.kst_date === rest[0])) };
    },
    atomicBatch(queries) {
      assert.equal(queries.length, 1);
      const [{ sql, args }] = queries;
      state.claims.push({ sql, args });
      assert.match(sql, /INSERT INTO sms_auto_sends/);
      assert.match(sql, /NOT EXISTS \(\s*SELECT 1 FROM sms_auto_sends history/);
      assert.match(sql, /history\.round = target\.round/);
      assert.match(sql, /history\.phone_hash = target\.phone_hash OR history\.order_id = target\.order_id/);
      assert.match(sql, /status <> 'failed' OR reason IN \('080 수신거부', '수신번호 거절'\)/);
      assert.match(sql, /ON CONFLICT DO NOTHING RETURNING id, phone_hash, round/);
      const task = transactionTail.then(() => {
        beforeClaim?.(state);
        const targetCount = [...sql.matchAll(/\(\?::bigint, \?::text, \?::text, \?::bigint, \?::text, \?::text, \?::int\)/g)].length;
        const guardArgs = args.slice(targetCount * 7);
        const [ownId, ownToken, peerId, ...rest] = guardArgs;
        if (current(ownId)?.rule_token !== ownToken) return [{ rows: [] }];
        const paired = sql.includes('OR (history.template_id = ?');
        const peerExists = !sql.includes('NOT EXISTS (SELECT 1 FROM sms_text_templates WHERE id = ?)');
        if (peerExists && current(peerId)?.rule_token !== rest[0]) return [{ rows: [] }];
        if (!peerExists && current(peerId)) return [{ rows: [] }];
        const sameDay = sql.includes('AND history.kst_date = ?');
        const found = [];
        for (let i = 0; i < targetCount; i += 1) {
          const [template_id, phone_hash, phone_last4, order_id, ship_date, kst_date, round] = args.slice(i * 7, i * 7 + 7);
          if (state.rows.some(row => row.round === round && (row.phone_hash === phone_hash || row.order_id === order_id)
            && (row.template_id === template_id || (paired && row.template_id === peerId && row.kind !== 'catchup' && protectedRow(row)
              && (!sameDay || row.kst_date === rest.at(-1)))))) continue;
          const row = { id: state.nextId++, template_id, phone_hash, phone_last4, order_id, ship_date, kst_date, round, status: 'claimed' };
          state.rows.push(row);
          found.push({ id: row.id, phone_hash, round });
        }
        return [{ rows: found }];
      });
      transactionTail = task.catch(() => {});
      return task;
    },
  };
}

test('유튜브 두 문구의 기존 1회 지역 조건 이외에는 캠페인 중복 확인을 적용하지 않는다', () => {
  assert.equal(isInterviewRule(rule(34)), true);
  assert.equal(isInterviewRule(rule(35)), true);
  for (const changed of [
    rule(36), rule(34, { auto_step: '용접작업' }), rule(35, { auto_repeat: 2 }), rule(35, { auto_days: 2 }),
    rule(34, { auto_audience: 'staff' }), rule(34, { auto_msg_type: 'info' }), rule(34, { auto_ata_template: 'KA01' }),
    rule(34, { auto_kind: 'ship_plus_days' }), rule(34, { auto_chain: { plain: true, region: 'seoul_gyeonggi' } }),
    rule(34, { auto_chain: { ...rule(34).auto_chain, after: 19 } }), rule(34, { auto_chain: { ...rule(34).auto_chain, region: '' } }),
    rule(34, { name: '다른 문구' }), rule(34, { body: '다른 내용' }),
  ]) assert.equal(isInterviewRule(changed), false);
});

test('다른 문구의 당일 또는 전 기간 보호 이력만 조회하고 실패 재시도·일괄 발송은 제외한다', async () => {
  const rows = [
    history(34, 1), history(34, 2, { kst_date: YESTERDAY }), history(34, 3, { status: 'claimed' }),
    history(34, 4, { status: 'uncertain' }), history(34, 5, { reason: 'make_migrated' }),
    history(34, 6, { status: 'failed', reason: '수신번호 거절' }), history(34, 7, { status: 'failed', reason: '080 수신거부' }),
    history(34, 8, { status: 'failed', reason: '접수 실패' }), history(34, 9, { kind: 'catchup' }),
    history(35, 10), history(90, 11),
  ];
  const db = fakeDb({ rows });
  assert.deepEqual((await loadInterviewHistory(db, rule(35), TODAY, { sameDayOnly: false })).map(r => r.order_id), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual((await loadInterviewHistory(db, rule(35), TODAY, { sameDayOnly: true })).map(r => r.order_id), [1, 3, 4, 5, 6, 7]);
  assert.deepEqual((await loadInterviewHistory(db, rule(34), TODAY)).map(r => r.order_id), [10]);
  const seen = db.state.selects.length;
  assert.deepEqual(await loadInterviewHistory(db, rule(90), TODAY), []);
  assert.equal(db.state.selects.length, seen);
});

test('본문·사진·제목·발신·조건이 변경된 다른 문구는 기존 자기 선점만 유지한다', async () => {
  for (const changed of [
    { body: '유튜브 인터뷰 새로운 내용' }, { images: ['photo-two', 'photo-one'] },
    { auto_chain: { ...rule(34).auto_chain, subject: '다른 제목' } },
    { auto_chain: { ...rule(34).auto_chain, from: '0299999999' } },
    { auto_chain: { ...rule(34).auto_chain, region: '' } },
    { auto_days: 2 },
  ]) {
    const db = fakeDb({ templates: [rawRule(34, changed), rawRule(35)], rows: [history(34, 1)] });
    assert.deepEqual(await loadInterviewHistory(db, rule(35), TODAY), []);
    assert.equal((await claimInterview(db, rule(35), [target(1)], TODAY)).length, 1);
    assert.doesNotMatch(db.state.claims[0].sql, /OR \(history\.template_id = \?/);
    assert.equal(db.state.rows.at(-1).template_id, 35);
  }
});

test('전 기간 선점은 기발송 번호·주문과 불확실·영구 거절을 차단하고 새 대상과 재시도 가능 건만 선점한다', async () => {
  const rows = [
    history(34, 1, { kst_date: YESTERDAY }), history(34, 2, { status: 'uncertain' }),
    history(34, 3, { status: 'failed', reason: '수신번호 거절' }),
    history(34, 4, { status: 'failed', reason: '접수 실패' }), history(34, 5, { kind: 'catchup' }),
    history(34, 6, { order_id: 60 }), history(35, 7, { kst_date: YESTERDAY }),
  ];
  const db = fakeDb({ rows });
  const picked = await claimInterview(db, rule(35), [1, 2, 3, 4, 5, 7, 8].map(n => target(n)).concat(target(9, 60)), TODAY);
  assert.deepEqual(picked.map(r => r.phone_hash), [4, 5, 8].map(hash));
  assert.ok(picked.every(r => r.round === 1 && r.id));
  const day = fakeDb({ rows });
  assert.deepEqual((await claimInterview(day, rule(35), [target(1), target(2), target(7)], TODAY, { sameDayOnly: true })).map(r => r.phone_hash), [hash(1)]);
  assert.match(day.state.claims[0].sql, /history\.kst_date = \?/);
});

test('두 문구의 동시 선점에서 서로 같은 번호 또는 주문은 한 번만 반환한다', async () => {
  const db = fakeDb();
  const left = claimInterview(db, rule(34), [target(1), target(2, 20)], TODAY);
  const right = claimInterview(db, rule(35), [target(1), target(3, 20), target(4)], TODAY);
  const [a, b] = await Promise.all([left, right]);
  assert.equal(a.length + b.length, 3);
  assert.equal(db.state.rows.filter(row => row.phone_hash === hash(1)).length, 1);
  assert.equal(db.state.rows.filter(row => row.order_id === 20).length, 1);
  assert.equal(db.state.rows.filter(row => row.phone_hash === hash(4)).length, 1);
});

test('선점 직전에 운영 설정이 바뀌거나 Serializable 도구가 없으면 발송 선점을 하지 않는다', async () => {
  const changed = fakeDb({ beforeClaim: state => { state.templates[0].rule_token = 'changed'; } });
  assert.deepEqual(await claimInterview(changed, rule(35), [target(1)], TODAY), []);
  assert.equal(changed.state.rows.length, 0);
  const staleSchedule = fakeDb({ templates: [rawRule(34, { auto_send_time: '12:00' }), rawRule(35)] });
  assert.deepEqual(await claimInterview(staleSchedule, rule(34, { auto_send_time: '10:00' }), [target(1)], TODAY), []);
  assert.equal(staleSchedule.state.claims.length, 0);
  const db = fakeDb();
  delete db.atomicBatch;
  await assert.rejects(claimInterview(db, rule(34), [target(1)], TODAY), /동시 선점/);
  assert.equal(db.state.rows.length, 0);
  await assert.rejects(claimInterview(db, rule(34), [{ ...target(1), catchup: true }], TODAY), /일반 발송 선점 조건/);
});

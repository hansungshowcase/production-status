import assert from 'node:assert/strict';
import test from 'node:test';

import { handleTrack } from '../api/track/[token].js';

const STEPS = ['분체', '조립', '설비', '포장'];

function makeDb(orderStatus) {
  return {
    async execute({ sql }) {
      if (/FROM orders/.test(sql)) {
        return { rows: [{
          id: 7, track_token: 'tok_1234567890', status: orderStatus, client_name: '시험거래처',
          sales_person: '신은철', order_date: '2026-12-01', quantity: 1,
        }] };
      }
      if (/FROM processes/.test(sql)) {
        return { rows: [
          { step_name: STEPS[0], status: 'in_progress' },
          { step_name: STEPS[1], status: 'waiting' },
          { step_name: STEPS[2], status: 'waiting' },
          { step_name: STEPS[3], status: 'waiting' },
        ] };
      }
      return { rows: [] };
    },
  };
}

async function call(orderStatus) {
  let body = null;
  const res = {
    setHeader() {},
    status() { return this; },
    json(v) { body = v; return this; },
  };
  await handleTrack(
    { method: 'GET', query: { token: 'tok_1234567890' }, headers: {}, socket: {} },
    res,
    { db: makeDb(orderStatus), rateLimitCheck: () => true },
  );
  return body;
}

test('출고된 주문의 고객용 응답은 모든 공정이 완료이고 진행률이 꽉 찬다', async () => {
  const body = await call('shipped');
  assert.deepEqual(body.steps.map((s) => s.status), ['completed', 'completed', 'completed', 'completed']);
  assert.deepEqual(body.steps.map((s) => s.name), STEPS);
  assert.deepEqual(body.progress, { completed: 4, total: 4 });
  assert.equal(body.current_step, '출고');
});

test('출고 전 주문의 고객용 응답은 실제 공정 상태 그대로다', async () => {
  const body = await call('in_production');
  assert.deepEqual(body.steps.map((s) => s.status), ['in_progress', 'waiting', 'waiting', 'waiting']);
  assert.deepEqual(body.progress, { completed: 0, total: 4 });
});

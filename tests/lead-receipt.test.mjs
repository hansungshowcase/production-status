// 접수 완료 알림톡 2분 크론(api/cron/lead-receipt.js). 가짜 db·가짜 provider·가짜 fetch 만 쓴다. 값은 모두 가짜.
import assert from 'node:assert/strict';
import test from 'node:test';
import { handleLeadReceipt } from '../api/cron/lead-receipt.js';
import { _resetAirtablePollForTest } from '../api/_lib/airtableLeads.js';
import { _resetLeadSchemaForTest, insertLead } from '../api/_lib/smsLeads.js';
import { _resetTextTemplateSchemaForTest } from '../api/_lib/smsTextTemplates.js';
import { _resetEventSchemaForTest, runInstantSendAll } from '../api/_lib/smsEventSend.js';

process.env.POSTGRES_URL = 'postgres://user:fake-test-password@host.example/db'; // 암호화 키 파생용 가짜 값
process.env.CRON_SECRET = 'test-cron-secret';
globalThis.fetch = async () => { throw new Error('시험에서 실제 네트워크 호출 금지'); };

const NIGHT = Date.parse('2026-11-20T14:00:00Z'); // KST 11-20 23:00
const MORNING = Date.parse('2026-11-20T23:10:00Z'); // KST 11-21 08:10
const MIN = 60000;
const ENV = { SMS_SENDER: '0212345678', AIRTABLE_TOKEN: 'tok', AIRTABLE_BASE_ID: 'appX', AIRTABLE_TABLE: 'Leads', AIRTABLE_PHONE_FIELD: '전화' };

const row = (extra = {}) => ({ id: 7, name: '접수 완료', body: '한성쇼케이스입니다.', auto_kind: 'lead_plus_days', auto_enabled: true, auto_days: 0, auto_lead_source: 'airtable', auto_ata_template: 'KA01TP1', auto_audience: 'customer', auto_enabled_at: new Date(NIGHT - 60 * MIN).toISOString(), ...extra });

function fakeDb(templates = [row()]) {
  const state = { templates, leads: [], sends: [], lastPoll: null, skip: [] };
  return {
    state,
    async execute({ sql, args }) {
      const t = sql.replace(/\s+/g, ' ').trim();
      if (/^(CREATE|ALTER)/.test(t)) return { rows: [] };
      if (t.startsWith('SELECT id FROM sms_text_templates WHERE auto_enabled = true')) return state.pick = t, { rows: state.templates.filter(r => r.auto_enabled).map(r => ({ id: r.id })) };
      if (t.startsWith('SELECT id, name, body')) return { rows: state.templates.filter(r => r.id === args[0]) };
      if (t.startsWith('INSERT INTO sms_lead_poll')) {
        if (state.lastPoll !== null && !(state.lastPoll < args[1])) return { rows: [] };
        state.lastPoll = args[0];
        return { rows: [{ source: 'airtable' }] };
      }
      if (t.startsWith('INSERT INTO sms_leads')) {
        const [source, key_hash, joined_at, phone_hash, phone_last4, phone_enc, name_enc] = args;
        if (state.leads.some(r => r.source === source && r.key_hash === key_hash)) return { rows: [] };
        state.leads.push({ id: state.leads.length + 1, source, key_hash, joined_at, phone_hash, phone_last4, phone_enc, name_enc });
        return { rows: [{ id: state.leads.length }] };
      }
      if (t.startsWith('UPDATE sms_leads')) return { rows: [] };
      if (t.startsWith('SELECT id, phone_hash, phone_last4, phone_enc')) return { rows: state.leads.filter(r => r.joined_at >= args[0] && r.joined_at <= args[1] && (!args[2] || r.source === args[2])) };
      if (t.startsWith('SELECT dedupe_key FROM sms_event_sends')) return { rows: state.sends.filter(r => r.template_id === args[0] && args.slice(1).includes(r.dedupe_key)) };
      if (t.startsWith('SELECT COUNT(*) AS n FROM sms_event_sends')) return { rows: [{ n: state.sends.filter(r => r.kst_date === args[0]).length }] };
      if (t.startsWith('INSERT INTO sms_event_sends')) {
        const rows = [];
        for (let i = 0; i < args.length; i += 6) {
          const [template_id, dedupe_key, , , , kst_date] = args.slice(i, i + 6);
          if (state.sends.some(r => r.template_id === template_id && r.dedupe_key === dedupe_key)) continue;
          state.sends.push({ id: state.sends.length + 1, template_id, dedupe_key, kst_date, status: 'claimed' });
          rows.push({ id: state.sends.length, dedupe_key });
        }
        return { rows };
      }
      if (t.startsWith('UPDATE sms_event_sends SET status')) return { rows: [] };
      if (t.startsWith('SELECT id, group_ids, kind FROM sms_event_sends')) return { rows: [] };
      if (t.startsWith('UPDATE sms_text_templates SET auto_skip_reason = ?')) { state.skip.push(args[0]); return { rows: [] }; }
      if (t.startsWith('UPDATE sms_text_templates SET auto_skip_reason = NULL')) { state.skip.push(null); return { rows: [] }; }
      throw new Error(`예상 못 한 SQL ${t}`);
    },
  };
}
function fakeProvider() {
  const calls = [];
  return { calls, async sendKakaoEach(input) { calls.push(input); return { accepted: input.messages.length, failed: 0, groupId: 'G1', uncertain: false, error: '' }; } };
}
const kakao = { async getTemplateFresh() { return { raw: { channelId: 'PF1' }, template: { status: 'APPROVED', variables: [] }, scope: { allowed: true, kind: 'channel' } }; } };
const airtable = (records, { ok = true } = {}) => {
  const calls = [];
  const fetchImpl = async url => { calls.push(String(url)); return { ok, json: async () => ({ records }) }; };
  return { calls, fetchImpl };
};
const record = (id, phone, atMs) => ({ id, createdTime: new Date(atMs).toISOString(), fields: { 전화: phone } });
const reset = () => { _resetAirtablePollForTest(); _resetEventSchemaForTest(); _resetLeadSchemaForTest(); _resetTextTemplateSchemaForTest(); };
const quiet = { info() {}, warn() {}, error() {} };

async function run(db, provider, at, nowMs = NIGHT, authorization = 'Bearer test-cron-secret') {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handleLeadReceipt({ method: 'GET', headers: { authorization } }, res, { db, provider, kakao, fetchImpl: at.fetchImpl, env: ENV, nowMs, logger: quiet });
  return res;
}
const fiveMinute = (db, provider, at, nowMs) => runInstantSendAll({ db, provider, kakao, fetchImpl: at.fetchImpl, env: ENV, nowMs, warn() {} });

test('비밀값이 틀리면 401 이고 아무것도 조회하지 않는다', async () => {
  reset();
  const at = airtable([record('r1', '010-1111-2222', NIGHT - MIN)]);
  const res = await run(fakeDb(), fakeProvider(), at, NIGHT, 'Bearer wrong');
  assert.equal(res.code, 401);
  assert.equal(at.calls.length, 0);
});

test('켜진 문구가 없으면 에어테이블을 부르지 않는다(표·칸이 없어도 같다)', async () => {
  reset();
  const at = airtable([]);
  const off = await run(fakeDb([row({ auto_enabled: false })]), fakeProvider(), at);
  assert.deepEqual([off.code, off.body.templates], [200, 0]);
  const noTable = await run({ async execute() { throw Object.assign(new Error('no table'), { code: '42P01' }); } }, fakeProvider(), at);
  assert.deepEqual([noTable.code, noTable.body.templates], [200, 0]);
  assert.equal(at.calls.length, 0);
});

test('밤 23시: 5분 크론은 0통, receipt 크론은 1통, 다시 돌려도(아침 5분 크론 포함) 1통', async () => {
  reset();
  const db = fakeDb(); const provider = fakeProvider(); const at = airtable([record('r1', '010-1111-2222', NIGHT - MIN)]);
  await insertLead(db, { source: 'airtable', key: 'r1', phone: '010-1111-2222', joinedAtMs: NIGHT - MIN });
  assert.equal((await fiveMinute(db, provider, at, NIGHT)).claimed, 0);
  assert.equal(provider.calls.length, 0);
  const first = await run(db, provider, at);
  assert.deepEqual([first.body.templates, first.body.sent], [1, 1]);
  assert.deepEqual(provider.calls[0].messages.map(m => [m.to, m.templateId]), [['01011112222', 'KA01TP1']]);
  await run(db, provider, at, NIGHT + 2 * MIN);
  await fiveMinute(db, provider, at, NIGHT + 5 * MIN);
  await fiveMinute(db, provider, at, MORNING);
  assert.equal(provider.calls.length, 1);
});

test('60초 안 두 번째 조회는 건너뛰고, 지나면 다시 조회한다', async () => {
  reset();
  const db = fakeDb(); const at = airtable([]);
  await run(db, fakeProvider(), at);
  await run(db, fakeProvider(), at, NIGHT + 30000);
  assert.equal(at.calls.length, 1);
  await run(db, fakeProvider(), at, NIGHT + 2 * MIN);
  assert.equal(at.calls.length, 2);
});

test('에어테이블 조회가 실패하면 문구에 사유가 남는다', async () => {
  reset();
  const db = fakeDb([row({ auto_skip_reason: '에어테이블 조회 실패' })]);
  const res = await run(db, fakeProvider(), airtable([], { ok: false }));
  assert.equal(res.code, 200);
  assert.deepEqual(db.state.skip, [null, '에어테이블 조회 실패']); // 앞 사유를 지운 뒤에 다시 남긴다
});

test('cafe24 접수는 이 크론에서 나가지 않는다', async () => {
  reset();
  const db = fakeDb(); const provider = fakeProvider();
  await insertLead(db, { source: 'cafe24', key: 'c1', phone: '010-3333-4444', joinedAtMs: NIGHT - MIN });
  const res = await run(db, provider, airtable([]));
  assert.deepEqual([res.body.templates, res.body.targets], [1, 0]);
  assert.match(db.state.pick, /auto_kind = 'lead_plus_days' AND COALESCE\(auto_days,0\) = 0 AND auto_lead_source = 'airtable' AND COALESCE\(auto_ata_template,''\) <> ''/); // 다른 문구는 고르지 않는다
  assert.equal(provider.calls.length, 0);
});

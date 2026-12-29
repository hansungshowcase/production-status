import crypto from 'node:crypto';

import { cors } from '../_lib/cors.js';
import { getDb } from '../_lib/db.js';
import { loadEventTemplate, noteSkip, runEventSend, runGuarded } from '../_lib/smsEventSend.js';
import { pollAirtableLeads } from '../_lib/airtableLeads.js';

export const config = { maxDuration: 30 };
const TIME_BUDGET_MS = 20000; // 마지막 발송(최대 8초)이 끝나도 30초 안이 되게
const POLL_FAIL_WARN = '[airtable] 조회 실패';

function timingSafeMatch(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  return leftBuffer.length === rightBuffer.length
    && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

// 2분마다: 켜진 '에어테이블 접수 당일(0일) 알림톡' 문구만 밤에도 보낸다. 응답·로그에는 건수만 남긴다(이름·번호 없음).
export async function handleLeadReceipt(req, res, dependencies = {}) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: { message: 'Method not allowed' } });
  }

  const secret = process.env.CRON_SECRET;
  if (!secret || !timingSafeMatch(req.headers.authorization || '', `Bearer ${secret}`)) {
    return res.status(401).json({ error: { message: 'Unauthorized', status: 401 } });
  }

  const nowMs = dependencies.nowMs ?? Date.now();
  const db = dependencies.db || getDb();
  const env = dependencies.env || process.env;
  const logger = dependencies.logger || console;
  const total = { templates: 0, targets: 0, claimed: 0, sent: 0, failed: 0, uncertain: 0, skipped: 0 };
  try {
    const deadline = (dependencies.tick || Date.now)() + TIME_BUDGET_MS;
    let rows = [];
    try {
      rows = (await db.execute({ sql: "SELECT id FROM sms_text_templates WHERE auto_enabled = true AND auto_kind = 'lead_plus_days' AND COALESCE(auto_days,0) = 0 AND auto_lead_source = 'airtable' AND COALESCE(auto_ata_template,'') <> '' ORDER BY id ASC", args: [] })).rows || [];
    } catch (error) {
      if (error?.code !== '42703' && error?.code !== '42P01') throw error; // 표·칸이 아직 없으면 켜진 문구도 없다
    }
    if (rows.length) {
      let pollFailed = false;
      const warn = (message, ...rest) => { if (message === POLL_FAIL_WARN) pollFailed = true; logger.warn?.(message, ...rest); };
      await pollAirtableLeads(db, { env, fetchImpl: dependencies.fetchImpl, nowMs, everyMs: 60000, warn });
      const deps = { db, nowMs, env, provider: dependencies.provider, kakao: dependencies.kakao, fetchImpl: dependencies.fetchImpl, tick: dependencies.tick, warn, receipt: true, deadline };
      for (const row of rows) {
        const template = await loadEventTemplate(db, Number(row.id));
        if (!template) continue;
        total.templates += 1;
        const result = await runGuarded(db, template, () => runEventSend(template, deps), warn);
        if (pollFailed) await noteSkip(db, template, '에어테이블 조회 실패', warn); // 발송 뒤에 남긴다(runEventSend 가 앞 사유를 지운다)
        if (!result) { total.skipped += 1; continue; }
        if (result.reason && !result.ran) total.skipped += 1;
        for (const key of ['targets', 'claimed', 'sent', 'failed', 'uncertain']) total[key] += result[key];
      }
    }
    // recordCronRun 은 부르지 않는다: 이 크론의 시각이 남으면 5분 크론이 멈춘 것이 화면에서 가려진다.
    logger.info?.('[lead-receipt]', total);
    return res.json({ ok: true, ...total });
  } catch {
    logger.error?.('[lead-receipt] 실행 실패');
    return res.status(500).json({ error: { message: '자동 발송을 실행하지 못했습니다.', status: 500 } });
  }
}

export default cors(handleLeadReceipt);

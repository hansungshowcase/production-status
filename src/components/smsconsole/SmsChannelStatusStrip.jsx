import { useCallback, useEffect, useRef, useState } from 'react';
import { getKstToday } from '../../utils/dateUtils.js';
import { fetchSolapiMessages } from '../../api/solapiMessages.js';
import { clearSmsConsoleClientCache, fetchSmsConsole } from '../../api/smsConsole.js';
import { SOLAPI_HEALTH_REASONS } from '../../../shared/solapiHealthText.js';
import { balanceState, summarizeChannelLog } from './dashboardModel.js';
import './SmsChannelStatusStrip.css';

const REFRESH_MS = 120000;
const nowLabel = () => new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Seoul' });
const isVisible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

function healthBandText(health) {
  if (!health || typeof health !== 'object') return '';
  const bad = health.state && health.state !== 'ok' && health.state !== 'unknown';
  if (!bad && !health.cron_stale) return '';
  const reason = bad ? (SOLAPI_HEALTH_REASONS[health.state] || '연동 상태를 확인하세요') : SOLAPI_HEALTH_REASONS.cron_stale;
  let okAt = '';
  const t = health.last_ok_at ? new Date(health.last_ok_at) : null;
  if (t && !Number.isNaN(t.getTime())) {
    okAt = t.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Seoul' });
  }
  return `쏠라피 연동 이상: ${reason}${okAt ? ` · 마지막 정상 ${okAt}` : ''}`;
}

/**
 * Compact channel-specific status board rendered directly above SMS or Kakao template screens.
 */
export default function SmsChannelStatusStrip({
  channel = 'sms',
  active = true,
  autoStats = null,
  autoStatusError = '',
  issues = [],
  onOpenLog,
  onAttentionClick,
  onLogChange,
  onRefresh,
}) {
  const isKakao = channel === 'kakao';
  const chKey = isKakao ? 'kakao' : 'sms';
  const [log, setLog] = useState({ data: null, error: '' });
  const [overview, setOverview] = useState({ data: null, error: '' });
  const [loading, setLoading] = useState(false);
  const [checkedAt, setCheckedAt] = useState('');
  const [visible, setVisible] = useState(isVisible);
  const busyRef = useRef(false);
  const aliveRef = useRef(true);
  const loadedOnceRef = useRef(false);
  const callbacksRef = useRef({ onLogChange, onRefresh });
  useEffect(() => { callbacksRef.current = { onLogChange, onRefresh }; }, [onLogChange, onRefresh]);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const load = useCallback(async (force = false, refresh = false) => {
    if (busyRef.current) return;
    if (force) clearSmsConsoleClientCache();
    busyRef.current = true;
    setLoading(true);
    if (refresh) callbacksRef.current.onRefresh?.();
    const [logRes, ovRes] = await Promise.allSettled([
      fetchSolapiMessages({ channel: chKey, view: 'groups', page_size: 20 }),
      fetchSmsConsole('overview', isKakao ? {} : { lite: 1 }, { bypassCache: force }),
    ]);
    busyRef.current = false;
    if (!aliveRef.current) return;
    setLog((prev) => (logRes.status === 'fulfilled'
      ? { data: logRes.value, error: '' }
      : { data: prev.data, error: logRes.reason?.message || '발송 현황을 불러오지 못했습니다.' }));
    setOverview((prev) => (ovRes.status === 'fulfilled'
      ? { data: ovRes.value, error: '' }
      : { data: prev.data, error: ovRes.reason?.message || '잔액 정보를 불러오지 못했습니다.' }));
    if (ovRes.status === 'fulfilled') setCheckedAt(nowLabel());
    callbacksRef.current.onLogChange?.(logRes.status === 'fulfilled' ? logRes.value : null);
    setLoading(false);
  }, [chKey]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onChange = () => setVisible(isVisible());
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  const today = getKstToday();
  useEffect(() => {
    if (!active || !visible) return undefined;
    const refresh = loadedOnceRef.current;
    loadedOnceRef.current = true;
    load(false, refresh);
    const timer = setInterval(() => { load(false, true); }, REFRESH_MS);
    // 한국시간 자정에 전날 결과를 비우고 새 날짜로 다시 조회한다.
    const midnight = Date.parse(`${today}T00:00:00+09:00`) + 86400000;
    const reset = setTimeout(() => {
      setLog({ data: null, error: '' });
      callbacksRef.current.onLogChange?.(undefined);
    }, Math.max(0, midnight - Date.now()) + 50);
    return () => { clearInterval(timer); clearTimeout(reset); };
  }, [active, visible, load, today]);

  const day = log.data?.date === today ? log.data : null;
  const summary = summarizeChannelLog(day, chKey);
  const configured = overview.data ? overview.data.configured !== false : true;
  const logConfigured = day?.configured !== false;
  const balance = balanceState(overview.data?.balance);
  const band = overview.error ? '' : healthBandText(overview.data?.solapi_health);
  const logIncomplete = Boolean(day?.partial || day?.stale || day?.delivery_incomplete || (day?.groups_lookup_partial ?? day?.groups_partial) || (day?.groups_partial && summary.pending));
  const otherCount = Math.max(0, summary.total - summary.customerTotal - summary.staffTotal);
  const onCount = Number(autoStats?.on) || 0;
  const totalCount = Number(autoStats?.total) || 0;
  const ataOn = Number(autoStats?.ataOn) || 0;
  const bmsOn = Number(autoStats?.bmsOn) || 0;
  const actionableIssues = [
    ...(!log.error && summary.failed > 0 && onOpenLog
      ? [{ key: 'today-failed', tone: 'danger', label: '오늘 발송 실패', count: summary.failed, onClick: () => onOpenLog({ aud: 'all', ch: chKey, status: 'failed' }) }]
      : []),
    ...(!log.error && summary.pending > 0 && onOpenLog
      ? [{ key: 'today-pending', tone: 'warn', label: '오늘 발송 결과 대기', count: summary.pending, onClick: () => onOpenLog({ aud: 'all', ch: chKey, status: 'pending' }) }]
      : []),
    ...(Array.isArray(issues) ? issues.filter((item) => item && Number(item.count) > 0) : []),
  ];

  return (
    <section className="scss-root" aria-label={isKakao ? '카카오톡 발송 현황판' : '문자 발송 현황판'}>
      {band ? <p className="scss-health" role="alert">{band}</p> : null}

      <div className="scss-grid">
        <div className="scss-cell scss-cell--issues">
          <div className="scss-label-row">
            <span className="scss-label">지금 확인할 이슈</span>
            {autoStats ? (
              <span className="scss-sub-pill">
                켜짐·최근 발송 {onCount}개 / 전체 {totalCount}개{isKakao ? ` (알림톡 ${ataOn} · 브랜드 ${bmsOn})` : ''}
              </span>
            ) : (
              <span className="scss-sub-inline">{autoStatusError ? '확인 못 함' : '점검 중…'}</span>
            )}
          </div>
          {actionableIssues.length > 0 ? (
            <div className="scss-issue-chips">
              {actionableIssues.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`scss-issue-chip scss-issue-chip--${item.tone || 'warn'}${item.tone === 'danger' ? ' scss-issue-chip--urgent' : ''}${item.active ? ' is-active' : ''}`}
                  aria-pressed={Boolean(item.active)}
                  onClick={() => (item.onClick ? item.onClick() : onAttentionClick?.())}
                  title={item.hint || undefined}
                >
                  {item.tone === 'danger' ? <span className="scss-issue-dot" aria-hidden="true" /> : null}
                  <span className="scss-issue-name">{item.label}</span>
                  <strong className="scss-issue-count">{item.count}건</strong>
                  <span className="scss-issue-arrow" aria-hidden="true">→</span>
                </button>
              ))}
            </div>
          ) : !loading && autoStats && day && logConfigured && !log.error && !logIncomplete && overview.data && configured && !overview.error && !band ? (
            <div className="scss-issue-ok">확인된 발송 이슈 없음</div>
          ) : (
            <p className="scss-muted">{autoStatusError || log.error || overview.error || logIncomplete || !logConfigured ? '일부 상태를 확인하지 못했습니다.' : '이슈 확인 중…'}</p>
          )}
        </div>

        <div className="scss-cell scss-cell--link">
          <button
            type="button"
            className="scss-hit"
            disabled={!onOpenLog || Boolean(log.error)}
            onClick={() => onOpenLog?.({ aud: 'all', ch: chKey })}
            aria-label={isKakao ? '오늘 카카오톡 발송 내역 보기' : '오늘 문자 발송 내역 보기'}
          >
            <div className="scss-label-row">
              <span className="scss-label">{isKakao ? '오늘 카카오톡 발송' : '오늘 문자 발송'}{logIncomplete && !log.error ? ' · 확인된 내역' : ''}</span>
              {onOpenLog && !log.error ? <span className="scss-more">내역 →</span> : null}
            </div>
            {log.error ? (
              <p className="scss-err">{log.error}</p>
            ) : !logConfigured ? (
              <p className="scss-muted">쏠라피 연결 전</p>
            ) : !day ? (
              <p className="scss-muted">불러오는 중…</p>
            ) : (
              <>
                <div className="scss-val-row">
                  <strong className="scss-val">{summary.total.toLocaleString('ko-KR')}건</strong>
                  <span className="scss-stats">
                    <span className="scss-ok">성공 {summary.success}</span>
                    {summary.pending > 0 ? <span className="scss-info">대기·진행 {summary.pending}</span> : null}
                    <span className={summary.hasFailed ? 'scss-danger' : 'scss-muted-inline'}>실패 {summary.failed}</span>
                  </span>
                </div>
                <p className="scss-sub">고객 {summary.customerTotal}건 · 직원 {summary.staffTotal}건{otherCount > 0 ? ` · 기타 ${otherCount}건` : ''}</p>
                {logIncomplete ? <p className="scss-warn-text" role="status">{day.stale ? '이전 조회 결과' : day.delivery_incomplete ? '발송 요청과 건별 내역이 일치하지 않습니다.' : '일부 조회 결과'}</p> : null}
              </>
            )}
          </button>
        </div>

        <div className="scss-cell scss-cell--balance">
          <div className="scss-label-row">
            <span className="scss-label">쏠라피 잔액</span>
            <button type="button" className="scss-refresh" onClick={() => load(true, true)} disabled={loading}>
              {loading ? '확인 중' : '새로고침'}
            </button>
          </div>
          {overview.error ? (
            <p className="scss-err">{overview.error}</p>
          ) : !configured ? (
            <p className="scss-muted">쏠라피 키 미설정</p>
          ) : (
            <>
              <div className="scss-val-row">
                <strong className="scss-val">{balance.known ? balance.text : (!overview.data ? '확인 중…' : balance.text)}</strong>
                {checkedAt ? <span className="scss-checked">확인 {checkedAt}</span> : null}
              </div>
              {balance.low ? <p className="scss-warn-text" role="alert">{balance.warning}</p> : <p className="scss-sub">한성쇼케이스 계정 기준</p>}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

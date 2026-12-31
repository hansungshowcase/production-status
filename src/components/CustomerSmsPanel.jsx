import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import TodayDelivery from './smsconsole/TodayDelivery.jsx';
import { useDailyHistoryRefresh } from './smsconsole/useDailyHistoryRefresh.js';
import { fetchCustomerNotifications, fetchCustomerReviews } from '../api/customerNotifications';
import { notificationPageNumbers } from '../pages/smsHistoryFilters';
import {
  canSelectReviewCustomer,
  customerChannelBadge,
  customerDeliveryTone,
  customerHistoryCategory,
  customerRequestLabel,
  customerRequestTone,
  EMPTY_CUSTOMER_COUNTS,
  EMPTY_PAGINATION,
  formatCustomerSmsTime,
  todayInKst,
} from './customerSmsPresentation';
import './CustomerSmsPanel.css';

function Pagination({ pagination, onPage, label }) {
  if (pagination.total_pages <= 0) return null;
  const pages = notificationPageNumbers(pagination.page, pagination.total_pages);
  return (
    <nav className="customer-sms-pagination" aria-label={label}>
      <button type="button" disabled={pagination.page <= 1} onClick={() => onPage(pagination.page - 1)}>이전</button>
      {pages.map(value => (
        <button type="button" key={value} className={value === pagination.page ? 'is-selected' : ''} aria-current={value === pagination.page ? 'page' : undefined} onClick={() => onPage(value)}>{value}</button>
      ))}
      <button type="button" disabled={pagination.page >= pagination.total_pages} onClick={() => onPage(pagination.page + 1)}>다음</button>
    </nav>
  );
}

function shiftYmd(ymd, deltaDays) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!match) return todayInKst();
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function LoadState({ status, empty, error, onRetry, onPrevDay }) {
  if (status === 'loading') return <div className="customer-sms-state" role="status">불러오는 중입니다.</div>;
  if (status === 'error') return <div className="customer-sms-state customer-sms-state--error" role="alert"><strong>{error}</strong><button type="button" onClick={onRetry}>다시 불러오기</button></div>;
  if (empty) {
    return (
      <div className="customer-sms-state" role="status">
        <span>조건에 맞는 기록이 없습니다.</span>
        {onPrevDay && (
          <button type="button" className="customer-sms-state__alt" onClick={onPrevDay}>
            어제 기록 보기
          </button>
        )}
      </div>
    );
  }
  return null;
}

export default function CustomerSmsPanel({ active = true, dayLog, onOpenLog } = {}) {
  const [tab, setTab] = useState('history');
  const [date, setDate] = useState(todayInKst);
  const [kind, setKind] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const [loadedHistory, setHistory] = useState({ status: 'loading', items: [], counts: EMPTY_CUSTOMER_COUNTS, pagination: EMPTY_PAGINATION, kinds: [], reviewSync: { state: 'not_requested', notice: '', checked_at: null } });
  const history = loadedHistory.status === 'ready' && loadedHistory.date !== date
    ? { ...loadedHistory, status: 'loading', items: [] } : loadedHistory;
  const [expandedId, setExpandedId] = useState(null);
  const [campaign, setCampaign] = useState('');
  const [reviewPage, setReviewPage] = useState(1);
  const [reviews, setReviews] = useState({ status: 'idle', items: [], campaigns: [], counts: { total: 0, ready: 0, blocked: 0 }, pagination: EMPTY_PAGINATION, connection: { state: 'pending', label: '연결 확인 중', notice: '발송 연결 상태를 확인한 뒤 이용할 수 있습니다.', canSend: false } });
  const [selected, setSelected] = useState([]);
  const historyRequest = useRef(0);
  const reviewRequest = useRef(0);

  const loadHistory = useCallback(async (background = false) => {
    const requestId = ++historyRequest.current;
    if (background !== true) setHistory(current => ({ ...current, status: 'loading' }));
    try {
      const data = await fetchCustomerNotifications({ date, kind, page: historyPage });
      if (requestId !== historyRequest.current) return;
      setHistory({ date, status: 'ready', items: Array.isArray(data?.items) ? data.items : [], counts: { ...EMPTY_CUSTOMER_COUNTS, ...data?.counts, delivery: { ...EMPTY_CUSTOMER_COUNTS.delivery, ...data?.counts?.delivery } }, pagination: { ...EMPTY_PAGINATION, ...data?.pagination }, kinds: Array.isArray(data?.kinds) ? data.kinds : [], reviewSync: { state: 'not_requested', notice: '', checked_at: null, ...data?.review_sync } });
    } catch {
      if (requestId === historyRequest.current) setHistory(current => ({ ...current, status: 'error' }));
    }
  }, [date, historyPage, kind]);

  const loadReviews = useCallback(async () => {
    const requestId = ++reviewRequest.current;
    setReviews(current => ({ ...current, status: 'loading' }));
    try {
      const data = await fetchCustomerReviews({ campaign, page: reviewPage });
      if (requestId !== reviewRequest.current) return;
      setReviews({ status: 'ready', items: Array.isArray(data?.items) ? data.items : [], campaigns: Array.isArray(data?.campaigns) ? data.campaigns : [], counts: { total: Number(data?.counts?.total) || 0, ready: Number(data?.counts?.ready) || 0, blocked: Number(data?.counts?.blocked) || 0 }, pagination: { ...EMPTY_PAGINATION, ...data?.pagination }, connection: { state: 'pending', label: '연결 확인 중', notice: '발송 연결 상태를 확인한 뒤 이용할 수 있습니다.', canSend: false, ...data?.connection } });
      setSelected([]);
    } catch {
      if (requestId === reviewRequest.current) setReviews(current => ({ ...current, status: 'error' }));
    }
  }, [campaign, reviewPage]);

  useDailyHistoryRefresh(active && tab === 'history', date, loadHistory, next => {
    setDate(next);
    setHistoryPage(1);
    setExpandedId(null);
  });
  useEffect(() => { if (tab === 'reviews') loadReviews(); }, [loadReviews, tab]);

  const reviewCampaign = useMemo(() => reviews.campaigns.find(item => item.id === campaign) || reviews.campaigns[0], [campaign, reviews.campaigns]);
  const sendDisabledReason = reviews.connection.notice || '발송 연결과 수신 동의가 확인되기 전에는 발송할 수 없습니다.';

  const groupedHistory = useMemo(() => {
    const byCat = new Map();
    for (const item of history.items) {
      const cat = customerHistoryCategory(item);
      let bucket = byCat.get(cat.key);
      if (!bucket) {
        bucket = { ...cat, items: [] };
        byCat.set(cat.key, bucket);
      }
      bucket.items.push(item);
    }
    return [...byCat.values()].sort((a, b) => a.order - b.order);
  }, [history.items]);

  const today = todayInKst();

  return (
    <section className="customer-sms-panel" aria-labelledby="customer-sms-title">
      <div className="customer-sms-intro">
        <div className="customer-sms-intro__copy">
          <h2 id="customer-sms-title">고객 발송 관리</h2>
          <p>
            제작현황 주문·진행 알림 이력 및 스마트스토어를 제외한 기존 리뷰 이벤트 이력·대상 확인
            <span className="customer-sms-intro__notice"> · 실제 수신 결과는 전달 상태를 기준으로 확인합니다.</span>
          </p>
        </div>
        <div className="customer-sms-tabs" role="tablist" aria-label="고객 발송 관리 보기">
          <button type="button" role="tab" aria-selected={tab === 'history'} aria-controls="customer-sms-history" onClick={() => setTab('history')}>발송이력</button>
          <button type="button" role="tab" aria-selected={tab === 'reviews'} aria-controls="customer-sms-reviews" onClick={() => setTab('reviews')}>리뷰이벤트</button>
        </div>
      </div>

      <div id="customer-sms-history" role="tabpanel" hidden={tab !== 'history'}>
        {onOpenLog && (
          <button type="button" className="sms-audience-log" onClick={() => onOpenLog(date || today)}>
            <span>고객 쏠라피 전체 내역 →</span>
            {date === today && <TodayDelivery log={dayLog} audience="customer" compact />}
          </button>
        )}
        <div className="customer-sms-filters">
          <label>
            <span>날짜</span>
            <span className="customer-sms-date-nav">
              <button
                type="button"
                className="customer-sms-day-btn"
                aria-label="이전 날짜"
                onClick={() => { setDate(shiftYmd(date || today, -1)); setHistoryPage(1); setExpandedId(null); }}
              >‹</button>
              <input type="date" value={date} max={today} onChange={event => { setDate(event.target.value); setHistoryPage(1); setExpandedId(null); }} />
              <button
                type="button"
                className="customer-sms-day-btn"
                aria-label="다음 날짜"
                disabled={date >= today}
                onClick={() => { const next = shiftYmd(date || today, 1); setDate(next > today ? today : next); setHistoryPage(1); setExpandedId(null); }}
              >›</button>
            </span>
          </label>
          <label><span>안내 유형</span><select aria-label="안내 유형" value={kind} onChange={event => { setKind(event.target.value); setHistoryPage(1); setExpandedId(null); }}><option value="">전체 유형</option>{history.kinds.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
          <button type="button" disabled={date === todayInKst() && !kind} onClick={() => { setDate(todayInKst()); setKind(''); setHistoryPage(1); setExpandedId(null); }}>조건 초기화</button>
        </div>
        {history.status === 'ready' && history.reviewSync.notice && <p className={`customer-sms-sync-notice is-${history.reviewSync.state}`} role="status"><span>{String(history.reviewSync.notice).replace(/\bSOLAPI\b/g, '쏠라피')}</span>{history.reviewSync.checked_at && <time dateTime={history.reviewSync.checked_at}>확인 {formatCustomerSmsTime(history.reviewSync.checked_at)}</time>}</p>}
        {history.status === 'ready' && <div className="customer-sms-summary">
          주문·진행 및 기존 리뷰 기록 {history.counts.total}건
          {history.counts.delivery.not_sent > 0 && <span> · 미발송 {history.counts.delivery.not_sent}건</span>}
        </div>}
        <LoadState
          status={history.status}
          empty={history.items.length === 0}
          error="고객 발송이력을 불러오지 못했습니다."
          onRetry={loadHistory}
          onPrevDay={date === today && !kind ? () => { setDate(shiftYmd(today, -1)); setHistoryPage(1); setExpandedId(null); } : null}
        />
        {history.status === 'ready' && history.items.length > 0 && (
          <div className="customer-sms-groups">
            {groupedHistory.map(cat => (
              <section key={cat.key} className="customer-sms-catgroup" aria-label={cat.label}>
                <h3 className={`customer-sms-cathead customer-sms-cathead--${cat.tone}`}>
                  <span>{cat.label}</span>
                  <span className="customer-sms-catcount">현재 페이지 {cat.items.length}건</span>
                </h3>
                <div className="customer-sms-list">
                  {cat.items.map(item => {
                    const expanded = expandedId === item.id;
                    const chBadge = customerChannelBadge(item.channel);
                    const toggleItem = () => setExpandedId(expanded ? null : item.id);
                    return (
                      <article className={`customer-sms-item customer-sms-item--${cat.tone}${expanded ? ' is-open' : ''}`} key={item.id}>
                        <div className="customer-sms-item__trigger" onClick={toggleItem}>
                          <div className="customer-sms-item__heading">
                            <div>
                              <strong>{item.customer_name || '고객명 미확인'}</strong>
                              <span>{item.phone || '번호 미확인'}</span>
                            </div>
                            <div>
                              <span className={`customer-sms-ch is-${chBadge.tone}`}>{chBadge.label}</span>
                              <span className={`customer-sms-badge is-${customerDeliveryTone(item.delivery?.state)}`}>{item.delivery?.label || '전달 상태 미확인'}</span>
                              <span className={`customer-sms-badge is-${customerRequestTone(item.status)}`}>{customerRequestLabel(item.status)}</span>
                            </div>
                          </div>
                          <p className="customer-sms-meta">
                            <span>{item.kind_label || '안내 유형 미확인'}</span>
                            <time dateTime={item.sent_at || undefined}>{formatCustomerSmsTime(item.sent_at)}</time>
                            {Number(item.attempt_count) > 0 && <span>발송 시도 {item.attempt_count}회</span>}
                            {item.delivery?.code && <span>결과 코드 {item.delivery.code}</span>}
                            {item.delivery?.received_at && <span>수신 {formatCustomerSmsTime(item.delivery.received_at)}</span>}
                            {item.delivery?.reported_at && <span>결과 확정 {formatCustomerSmsTime(item.delivery.reported_at)}</span>}
                            {item.delivery?.checked_at && <span>확인 {formatCustomerSmsTime(item.delivery.checked_at)}</span>}
                          </p>
                          <h3>{item.subject || '제목 미보관'}</h3>
                          <button
                            type="button"
                            className="customer-sms-disclosure"
                            aria-expanded={expanded}
                            aria-controls={`customer-sms-body-${item.id}`}
                            onClick={event => { event.stopPropagation(); toggleItem(); }}
                          >
                            <span>{expanded ? '접기' : '보기'}</span>
                            <svg className={`customer-sms-chevron${expanded ? ' is-open' : ''}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                        </div>
                        {expanded && (
                          <div className="customer-sms-body" id={`customer-sms-body-${item.id}`}>
                            <p>{item.text ?? '발송 당시 본문 미보관'}</p>
                            {Array.isArray(item.attempts) && item.attempts.length > 0 && (
                              <section className="customer-sms-attempts" aria-label="실제 발송 시도">
                                <h4>실제 발송 시도 {item.attempt_count || item.attempts.length}회</h4>
                                <ul>
                                  {item.attempts.map((attempt, index) => (
                                    <li key={`${attempt.channel}-${attempt.code}-${index}`}>
                                      <strong>{customerChannelBadge(attempt.channel).label}</strong>
                                      <span className={`customer-sms-badge is-${customerDeliveryTone(attempt.state)}`}>{attempt.label || '결과 미확인'}</span>
                                      <span>결과 코드 {attempt.code || '없음'}</span>
                                    </li>
                                  ))}
                                </ul>
                              </section>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
        {history.status === 'ready' && <Pagination pagination={history.pagination} onPage={value => { setHistoryPage(value); setExpandedId(null); }} label="고객 발송이력 페이지" />}
      </div>

      <div id="customer-sms-reviews" role="tabpanel" hidden={tab !== 'reviews'}>
        <div className={`customer-sms-connection is-${reviews.connection.state}`} role="status"><strong>{reviews.connection.label}</strong><span>{reviews.connection.notice}</span></div>
        <div className="customer-sms-review-toolbar"><label><span>리뷰 이벤트</span><select aria-label="리뷰 이벤트" value={campaign} onChange={event => { setCampaign(event.target.value); setReviewPage(1); setSelected([]); }}><option value="">전체 이벤트</option>{reviews.campaigns.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><div><span>발송 가능 {reviews.counts.ready}</span><span>제외 {reviews.counts.blocked}</span></div></div>
        {reviewCampaign && <section className="customer-sms-campaign" aria-label="선택한 리뷰 이벤트"><div><strong>{reviewCampaign.name}</strong><span>{reviewCampaign.source || '출처 정보 없음'}</span><span>{reviewCampaign.status || '상태 정보 없음'}</span></div><h3>{reviewCampaign.subject || '제목 정보 없음'}</h3>{reviewCampaign.preview ? <p>{reviewCampaign.preview}</p> : <p>미리보기 정보 없음</p>}<dl><div><dt>발송 방식</dt><dd>{reviewCampaign.channel || '정보 없음'}</dd></div><div><dt>대체 발송</dt><dd>{reviewCampaign.replacement || '정보 없음'}</dd></div><div><dt>비용 안내</dt><dd>{reviewCampaign.cost_note || '정보 없음'}</dd></div></dl></section>}
        <LoadState status={reviews.status} empty={reviews.items.length === 0} error="리뷰 이벤트 대상을 불러오지 못했습니다." onRetry={loadReviews} />
        {reviews.status === 'ready' && reviews.items.length > 0 && <div className="customer-sms-review-list">{reviews.items.map(item => { const selectable = canSelectReviewCustomer(item, reviews.connection); return <label className={`customer-sms-review-item ${selectable ? '' : 'is-disabled'}`} key={item.orderId}><input type="checkbox" disabled={!selectable} checked={selected.includes(item.orderId)} onChange={event => setSelected(values => event.target.checked ? [...values, item.orderId] : values.filter(value => value !== item.orderId))} /><span className="customer-sms-review-item__copy"><strong>{item.customer_name || '고객명 미확인'}</strong><span>{item.maskedRecipient || '번호 미확인'} · 포장 {formatCustomerSmsTime(item.packedAt)}</span>{item.reasons?.length > 0 && <span>{item.reasons.map(reason => reason.label).join(' · ')}</span>}</span><span className={`customer-sms-badge is-${item.eligibility === 'ready' ? 'success' : 'muted'}`}>{item.eligibility === 'ready' ? '대상' : '제외'}</span></label>; })}</div>}
        {reviews.status === 'ready' && <><Pagination pagination={reviews.pagination} onPage={value => { setReviewPage(value); setSelected([]); }} label="리뷰 이벤트 대상 페이지" /><div className="customer-sms-send"><p>{reviews.connection.canSend ? `${selected.length}명을 선택했습니다.` : sendDisabledReason}</p><button type="button" disabled={!reviews.connection.canSend || selected.length === 0} title={!reviews.connection.canSend ? sendDisabledReason : undefined}>선택 고객에게 발송</button></div></>}
      </div>
    </section>
  );
}

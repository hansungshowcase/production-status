import { useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { fetchSolapiMessages } from '../api/solapiMessages.js';
import TodayDelivery from './smsconsole/TodayDelivery.jsx';
import { fetchNotificationOverview } from '../api/notificationOverview';
import { SmsConsoleJumpContext } from './smsconsole/smsConsoleJump.js';
import {
  notificationChannelBadge,
  notificationChannelPresentation,
  notificationLogMessagePresentation,
  notificationOverviewCategory,
  notificationRecentLabelPresentation,
  notificationStatusPresentation,
  notificationTextPresentation,
} from './notificationOverviewPresentation';
import { shortenPhonesInText } from '../utils/phoneTail';
import './NotificationOverview.css';

const KST_DATE_TIME = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatDateTime(value) {
  if (!value) return '기록 없음';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '기록 없음' : KST_DATE_TIME.format(date);
}
function recentSummary(recent, days) {
  if (recent?.state === 'unavailable') return '최근 처리 결과를 불러올 수 없음';
  const counts = recent?.counts || {};
  if (!counts.total) return `한국시간 최근 ${days}일 기록 없음`;
  const parts = [
    `총 ${counts.total}건`,
    `수신 확인 ${counts.received || 0}건`,
    `발송 요청 완료 ${counts.accepted || 0}건`,
  ];
  if (counts.processing) parts.push(`전달 확인 중 ${counts.processing}건`);
  if (counts.failed) parts.push(`실패 ${counts.failed}건`);
  if (counts.dry_run) parts.push(`시험 ${counts.dry_run}건`);
  if (counts.other) parts.push(`상태 확인 필요 ${counts.other}건`);
  return `한국시간 최근 ${days}일 · ${parts.join(' · ')}`;
}

function notificationCatalogWarning(catalogStatus) {
  const state = catalogStatus?.state;
  if (state === 'partial') return '일부 자동 알림 종류를 불러오지 못했습니다.';
  if (state === 'unavailable') return '자동 알림 종류를 확인하지 못했습니다.';
  return '';
}

function ExampleMessage({ exampleMessage }) {
  const text = exampleMessage?.text;
  if (typeof text !== 'string' || !text.trim()) return null;

  const label = typeof exampleMessage.label === 'string' && exampleMessage.label.trim()
    ? exampleMessage.label
    : '예시 발송 문구';
  const subject = typeof exampleMessage.subject === 'string' ? exampleMessage.subject : '';

  return (
    <div className="notification-overview-example-message" data-notification-example-message>
      <p className="notification-overview-example-message__label">{label}</p>
      {subject.trim() && (
        <p className="notification-overview-example-message__subject">{subject}</p>
      )}
      <p className="notification-overview-example-message__text">{text}</p>
    </div>
  );
}

function OverviewItem({ item, days, dayLog, expanded, onToggle, onJump = null, shortPhones = false }) {
  const detailsId = `notification-overview-details-${item.id}`;
  const state = notificationStatusPresentation(item);
  // 직원 발송 관리에서는 번호를 끝 4자리만: 이시아 부장 (4237)
  const text = value => (shortPhones
    ? shortenPhonesInText(notificationTextPresentation(value))
    : notificationTextPresentation(value));
  const rawChannel = notificationChannelPresentation(item.configuration?.channel);
  const chBadge = notificationChannelBadge(item.configuration?.channel);
  const recentTotal = item.recent?.state === 'unavailable' ? null : Number(item.recent?.counts?.total || 0);
  const isConsoleAuto = item.console_template_id != null;
  const hasRecentCount = !isConsoleAuto && item.id !== 'console_disabled_recent';
  const triggerText = item.trigger ? text(item.trigger) : '';
  return (
    <article
      className={`notification-overview-item notification-overview-item--${state.key}${expanded ? ' is-open' : ''}`}
      data-notification-rule={item.id}
    >
      <div
        className="notification-overview-item__row"
        onClick={onToggle}
      >
        <div className="notification-overview-item__heading">
          <h4>{item.name}</h4>
          <div className="notification-overview-badges">
            {chBadge.label && (
              <span className={`notification-overview-ch notification-overview-ch--${chBadge.key}`}>
                {chBadge.label}
              </span>
            )}
            <span className={`notification-overview-badge notification-overview-badge--${state.key}`}>
              {state.label}
            </span>
            {isConsoleAuto && <TodayDelivery log={dayLog} autoId={item.console_template_id} compact />}
            {hasRecentCount && (
              <span className={`notification-overview-meta-chip${recentTotal === null ? '' : recentTotal > 0 ? ' is-active' : ' is-zero'}`}>
                {recentTotal === null ? `${days}일 확인 불가` : `${days}일 ${recentTotal}건 기록`}
              </span>
            )}
          </div>
        </div>

        <dl className="notification-overview-facts">
          <div>
            <dt>받는 사람</dt>
            <dd>{text(item.target)}</dd>
          </div>
          {triggerText && triggerText !== text(item.target) && (
            <div>
              <dt>시점</dt>
              <dd>{triggerText}</dd>
            </div>
          )}
        </dl>

        <button
          type="button"
          className="notification-overview-disclosure"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={(event) => { event.stopPropagation(); onToggle(); }}
        >
          <span>{expanded ? '접기' : '자세히 보기'}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>

      {expanded && (
        <div className="notification-overview-details" id={detailsId}>
          <dl>
            <div><dt>언제 보내나</dt><dd>{text(item.trigger)}</dd></div>
            {hasRecentCount && <div><dt>최근 결과</dt><dd>{recentSummary(item.recent, days)}</dd></div>}
            <div><dt>발송 시간</dt><dd>{text(item.timing)}</dd></div>
            <div><dt>보내는 방법</dt><dd>{rawChannel}</dd></div>
            <div><dt>확인 시각</dt><dd>{formatDateTime(item.checked_at)}</dd></div>
            {item.recent?.latest && (
              <div>
                <dt>마지막 기록</dt>
                <dd>
                  {`${notificationRecentLabelPresentation(item.recent.latest.label)}${item.recent.latest.channel ? ` · ${notificationChannelPresentation(item.recent.latest.channel)}` : ''} · ${formatDateTime(item.recent.latest.occurred_at)}`}
                </dd>
              </div>
            )}
          </dl>
          <ExampleMessage exampleMessage={item.example_message} />
          {onJump && (
            <div className="notification-overview-details__foot">
              <button
                type="button"
                className="notification-overview-jump"
                onClick={() => onJump(chBadge.key === 'bms' || chBadge.key === 'ata' ? 'kakao' : 'sms')}
              >
                {chBadge.key === 'bms' || chBadge.key === 'ata' ? '카카오톡 템플릿에서 설정·켜기/끄기 →' : '문자 템플릿에서 설정·켜기/끄기 →'}
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

// group 을 주면 그 대상(customer=고객, internal=직원)의 자동 발송만 보여 준다(고객 발송 관리·직원 발송 관리 메뉴가 따로 쓴다).
// 주지 않으면 예전처럼 고객·직원 탭을 함께 보여 준다.
const GROUP_COPY = {
  customer: { eyebrow: '고객 자동 발송 등록 현황', title: '고객에게 가는 자동 발송', count: '고객 자동 발송' },
  internal: { eyebrow: '직원 자동 발송 등록 현황', title: '직원에게 가는 자동 발송', count: '직원 자동 발송' },
};

const CUSTOMER_CHANNEL_FILTERS = [
  { id: 'all', label: '전체' },
  { id: 'bms', label: '브랜드메시지' },
  { id: 'ata', label: '알림톡' },
  { id: 'sms', label: '문자' },
  { id: 'other', label: '보내지 않음' },
];

function matchesOverviewQuery(item, normalizedQuery, shortPhones) {
  if (!normalizedQuery) return true;
  const qNoSpace = normalizedQuery.replace(/\s+/g, '');
  const target = notificationTextPresentation(item.target);
  const trigger = notificationTextPresentation(item.trigger);
  const channel = notificationChannelPresentation(item.configuration?.channel);
  const haystack = [
    item.name,
    target,
    shortPhones ? shortenPhonesInText(target) : '',
    trigger,
    channel,
  ].join(' ').toLowerCase();
  return haystack.includes(normalizedQuery) || (Boolean(qNoSpace) && haystack.replace(/\s+/g, '').includes(qNoSpace));
}

export default function NotificationOverview({ group: onlyGroup = null, active = true } = {}) {
  const onJump = useContext(SmsConsoleJumpContext);
  const copy = GROUP_COPY[onlyGroup] || null;
  const titleId = useId();
  const [status, setStatus] = useState('loading');
  const [overview, setOverview] = useState(null);
  const [activeGroupId, setActiveGroupId] = useState(copy ? onlyGroup : 'customer');
  const [expandedByGroup, setExpandedByGroup] = useState({ customer: null, internal: null });
  const [query, setQuery] = useState('');
  const [onlyPaused, setOnlyPaused] = useState(false);
  const [channelFilter, setChannelFilter] = useState('all');
  const requestIdRef = useRef(0);

  const loadOverview = useCallback(async (fresh = false) => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setStatus('loading');
    try {
      const data = await fetchNotificationOverview({ fresh: Boolean(fresh) });
      if (requestId !== requestIdRef.current) return;
      setOverview(data);
      setStatus('ready');
    } catch {
      if (requestId !== requestIdRef.current) return;
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    loadOverview(false);
  }, [loadOverview]);

  const [dayLog, setDayLog] = useState();
  useEffect(() => {
    if (!active || onlyGroup === 'internal') return undefined;
    let cancelled = false;
    let loading = false;
    const refresh = async () => {
      if (document.hidden || loading) return;
      loading = true;
      const data = await fetchSolapiMessages({ view: 'groups', page_size: 20 }).catch(() => null);
      if (!cancelled) setDayLog(data);
      loading = false;
    };
    setDayLog(undefined);
    refresh();
    const timer = setInterval(refresh, 120000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, onlyGroup]);

  const days = Number(overview?.recent_period?.days) || 7;
  const allGroups = overview?.groups || [];
  const groups = copy ? allGroups.filter(group => group.id === onlyGroup) : allGroups;
  const customerCount = allGroups.find(group => group.id === 'customer')?.items?.length || 0;
  const internalCount = allGroups.find(group => group.id === 'internal')?.items?.length || 0;
  const shownCount = groups.reduce((count, group) => count + (group.items || []).length, 0);
  const stateLabel = copy ? copy.eyebrow : '자동 알림 적용 현황';
  const pausedCount = groups.reduce(
    (count, group) => count + (group.items || []).filter(item => item.policy?.status === 'paused').length,
    0,
  );
  const channelCounts = { all: 0, bms: 0, ata: 0, sms: 0, other: 0 };
  if (onlyGroup === 'customer') {
    for (const group of groups) {
      for (const item of group.items || []) {
        channelCounts.all += 1;
        const fk = notificationChannelBadge(item.configuration?.channel).filterKey;
        if (fk in channelCounts) channelCounts[fk] += 1;
      }
    }
  }
  const catalogWarning = notificationCatalogWarning(overview?.catalog_status);
  const normalizedQuery = query.trim().toLowerCase();
  const hasFilter = Boolean(normalizedQuery || onlyPaused || (onlyGroup === 'customer' && channelFilter !== 'all'));
  const resetFilter = () => {
    setQuery('');
    setOnlyPaused(false);
    setChannelFilter('all');
  };

  return (
    <section
      className="notification-overview"
      aria-labelledby={titleId}
      data-notification-overview={onlyGroup || 'all'}
    >
      <div className="notification-overview__intro">
        <div>
          <p className="notification-overview__eyebrow">{stateLabel}</p>
          <h2 id={titleId}>{copy ? copy.title : '자동 알림과 받는 사람'}</h2>
        </div>
        {status === 'ready' && (
          <time dateTime={overview?.checked_at || undefined}>
            {formatDateTime(overview?.checked_at)} 확인
          </time>
        )}
      </div>

      {/* 직원 발송 관리는 미니멀하게: 안내 문구 없음(2026-11-11 사장님 "이부분 직원 문자관리에서 빼줘") */}
      {onlyGroup !== 'internal' && (
        <p className="notification-overview__notice">
          발송 요청 완료는 문자 서비스에 요청이 접수됐다는 뜻이며, 실제 수신 여부와는 다릅니다.
        </p>
      )}

      {status === 'loading' && (
        <div className="notification-overview-state" role="status" aria-live="polite">
          {stateLabel}을 불러오는 중입니다.
        </div>
      )}

      {status === 'error' && (
        <div className="notification-overview-state notification-overview-state--error" role="alert">
          <strong>{stateLabel}을 불러오지 못했습니다.</strong>
          <span>{onlyGroup === 'customer' ? '고객 발송 내역은 계속 확인할 수 있습니다.' : '아래 직원 발송 내역은 계속 확인할 수 있습니다.'}</span>
          <button type="button" onClick={() => loadOverview(true)}>현황 다시 불러오기</button>
        </div>
      )}

      {status === 'ready' && (
        <>
          <dl
            className={`notification-overview-summary${copy ? ` notification-overview-summary--single notification-overview-summary--${onlyGroup}` : ''}`}
            aria-label={copy ? `${copy.count} 요약` : '자동 알림 종류 요약'}
          >
            {copy ? (
              <div><dt>{copy.count}</dt><dd>{shownCount}</dd></div>
            ) : (
              <>
                <div><dt>고객 알림</dt><dd>{customerCount}</dd></div>
                <div><dt>직원 알림</dt><dd>{internalCount}</dd></div>
              </>
            )}
            <div><dt>보내지 않음</dt><dd>{pausedCount}</dd></div>
          </dl>
          {catalogWarning && (
            <p className="notification-overview__log-warning" role="status">
              {catalogWarning}
            </p>
          )}
          {overview?.log_status?.state === 'unavailable' && (
            <p className="notification-overview__log-warning" role="status">
              {notificationLogMessagePresentation(overview.log_status.message)}
            </p>
          )}
          {!copy && (
          <div
            className="notification-overview-group-tabs"
            role="tablist"
            aria-label="알림 대상 그룹"
          >
            {groups.map(group => {
              const tabId = `notification-overview-tab-${group.id}`;
              const panelId = `notification-overview-panel-${group.id}`;
              const label = group.id === 'internal' ? '직원 알림' : group.label;
              return (
                <button
                  type="button"
                  role="tab"
                  id={tabId}
                  key={group.id}
                  aria-selected={activeGroupId === group.id}
                  aria-controls={panelId}
                  onClick={() => setActiveGroupId(group.id)}
                >
                  {label} <strong>{group.items.length}</strong>
                </button>
              );
            })}
          </div>
          )}
          {shownCount > 0 && (
            <div className="notification-overview-toolbar">
              <input
                type="search"
                className="notification-overview-search"
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder="이름·받는 사람·조건 검색"
                aria-label="자동 발송 검색"
              />
              {pausedCount > 0 && (
                <button
                  type="button"
                  className="notification-overview-filter-btn"
                  aria-pressed={onlyPaused}
                  onClick={() => setOnlyPaused(current => !current)}
                >
                  중지만 ({pausedCount})
                </button>
              )}
              {hasFilter && (
                <button
                  type="button"
                  className="notification-overview-filter-reset"
                  onClick={resetFilter}
                >
                  초기화
                </button>
              )}
            </div>
          )}
          {onlyGroup === 'customer' && shownCount > 0 && (
            <div className="notification-overview-chbar" role="group" aria-label="발송 수단별 보기">
              {CUSTOMER_CHANNEL_FILTERS.filter(f => f.id === 'all' || channelCounts[f.id] > 0).map(f => (
                <button
                  key={f.id}
                  type="button"
                  className={`notification-overview-chpill notification-overview-chpill--${f.id}`}
                  aria-pressed={channelFilter === f.id}
                  onClick={() => setChannelFilter(f.id)}
                >
                  <span>{f.label}</span>
                  <strong>{channelCounts[f.id]}</strong>
                </button>
              ))}
            </div>
          )}
          {copy && shownCount === 0 && (
            <div className="notification-overview-state" role="status">등록된 자동 문자가 없습니다.</div>
          )}
          <div className="notification-overview-scroll" aria-label={copy ? `${copy.count} 목록` : '자동 알림 종류 목록'} tabIndex={0}>
            <div className="notification-overview-groups">
            {groups.map(group => {
              const filteredItems = (group.items || []).filter(item => {
                if (onlyPaused && item.policy?.status !== 'paused') return false;
                if (onlyGroup === 'customer' && channelFilter !== 'all') {
                  if (notificationChannelBadge(item.configuration?.channel).filterKey !== channelFilter) return false;
                }
                return matchesOverviewQuery(item, normalizedQuery, onlyGroup === 'internal');
              });
              const catMap = new Map();
              for (const item of filteredItems) {
                const cat = notificationOverviewCategory(item, group.id);
                let bucket = catMap.get(cat.key);
                if (!bucket) {
                  bucket = { ...cat, items: [] };
                  catMap.set(cat.key, bucket);
                }
                bucket.items.push(item);
              }
              const categories = [...catMap.values()].sort((a, b) => a.order - b.order);
              return (
                <section
                  className="notification-overview-group"
                  role={copy ? undefined : 'tabpanel'}
                  id={`notification-overview-panel-${group.id}`}
                  aria-labelledby={copy ? undefined : `notification-overview-tab-${group.id}`}
                  key={group.id}
                  hidden={activeGroupId !== group.id}
                >
                  {filteredItems.length === 0 && (group.items || []).length > 0 ? (
                    <div className="notification-overview-empty-filter" role="status">
                      <span>검색 조건에 맞는 자동 발송이 없습니다.</span>
                      <button type="button" onClick={resetFilter}>초기화</button>
                    </div>
                  ) : (
                    <div className="notification-overview-catgroups">
                      {categories.map(cat => (
                        <section key={cat.key} className="notification-overview-cat" aria-label={cat.label}>
                          <h3 className={`notification-overview-cathead notification-overview-cathead--${cat.tone}`}>
                            <span>{cat.label}</span>
                            <span className="notification-overview-catcount">{cat.items.length}</span>
                          </h3>
                          <div className="notification-overview-list">
                            {cat.items.map(item => (
                              <OverviewItem
                                key={item.id}
                                item={item}
                                days={days}
                                dayLog={dayLog}
                                shortPhones={onlyGroup === 'internal'}
                                onJump={onJump}
                                expanded={expandedByGroup[group.id] === item.id}
                                onToggle={() => setExpandedByGroup(current => ({
                                  ...current,
                                  [group.id]: current[group.id] === item.id ? null : item.id,
                                }))}
                              />
                            ))}
                          </div>
                        </section>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

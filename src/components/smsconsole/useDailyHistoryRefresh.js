import { useEffect, useRef } from 'react';
import { getKstToday } from '../../utils/dateUtils.js';

// 메뉴 재진입과 탭 복귀 때 다시 읽는다. 과거 내역을 보는 중에는 날짜와 필터를 유지한다.
export function useDailyHistoryRefresh(active, date, load, onNewDay, presetKey) {
  const lastDay = useRef(getKstToday());
  const lastPreset = useRef(presetKey);
  const rollOver = useRef(onNewDay);
  useEffect(() => { rollOver.current = onNewDay; }, [onNewDay]);

  useEffect(() => {
    if (!active) return undefined;
    let timer;
    const refresh = (background = false) => {
      clearTimeout(timer);
      if (document.visibilityState === 'hidden') return;
      const today = getKstToday();
      // 다른 메뉴에서 날짜를 지정해 이동했다면 자정 전에 마지막으로 본 날짜와 같아도 보존한다.
      const wasToday = date === lastDay.current && presetKey === lastPreset.current;
      lastPreset.current = presetKey;
      lastDay.current = today;
      if (wasToday && date !== today) {
        rollOver.current(today);
        return;
      }
      load(background);
      if (date === today) {
        const midnight = Date.parse(today + 'T00:00:00+09:00') + 86400000;
        timer = setTimeout(() => refresh(true), Math.min(120000, Math.max(0, midnight - Date.now()) + 50));
      }
    };
    const onVisible = () => refresh();
    refresh();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, date, load, presetKey]);
}

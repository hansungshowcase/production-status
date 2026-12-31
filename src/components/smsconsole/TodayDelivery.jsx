import { todayDelivery } from './todayDelivery.js';
import './TodayDelivery.css';

export default function TodayDelivery({ compact = false, onOpenLog, ...source }) {
  const { tone, text, note } = todayDelivery(source);
  const className = `today-delivery today-delivery--${tone}`;
  if (compact) return <span className={`${className} today-delivery--compact`}>{text}</span>;
  return (
    <section className={className} aria-label="오늘 발송 결과">
      <strong>{text}</strong>
      {onOpenLog && source.templateId ? (
        <button type="button" onClick={() => onOpenLog(source.templateId)}>오늘 내역 보기 →</button>
      ) : null}
      {note ? <span className="today-delivery__note">{note}</span> : null}
    </section>
  );
}

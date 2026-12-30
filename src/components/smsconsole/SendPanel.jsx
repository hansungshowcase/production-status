import { useEffect, useRef, useState } from 'react';
import { fetchSmsConsole, postSmsConsole } from '../../api/smsConsole.js';
import { allVariablesFilled, buildRecipients, fillTemplateContent, groupTexts, sendButtonLabel, lockedLine, makeIdempotencyKey, manualSendResultText, payloadSignature, scheduleInfo, shortKst, shrinkImage, templateVariableNames, textInfo } from './sendPanelModel.js';
import { buildSaveBody, imageFromItem } from './smsTextTemplateFormModel.js';
import { resolvePreviewButtonUrl } from './templateListModel.js';
import { AutoOffNotice } from './SmsTextTemplateForm.jsx';
import './SendPanel.css';

const wonText = value => (value === null || value === undefined ? '모름' : `${Number(value || 0).toLocaleString('ko-KR')}원`);
const typeText = type => (type === 'ATA' ? '알림톡' : type === 'MMS' ? '사진 문자' : type === 'LMS' ? '장문 문자' : type === 'SMS' ? '단문 문자' : type);

// 문자 직접 보내기. 화면이 처음 열릴 때 설정을 1번만 읽고, 이후 요청은 미리보기·보내기를 누를 때뿐이다.
export default function SendPanel({ active = true, template = '', text: textParam = '' }) {
  const [options, setOptions] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [phoneText, setPhoneText] = useState('');
  const [staffIds, setStaffIds] = useState([]);
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(null); // { sig, count, type, cost }
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const previewAtRef = useRef(0);
  const keyRef = useRef({ sig: '', key: '' });
  const loadedRef = useRef(false);
  const [tplItem, setTplItem] = useState(null); // 알림톡으로 보낼 때만: 승인된 템플릿
  const [tplError, setTplError] = useState('');
  const [values, setValues] = useState({});
  const [texts, setTexts] = useState([]); // 내 문구(저장된 문자 문구)
  const [textId, setTextId] = useState('');
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [textError, setTextError] = useState('');
  const [autoOffId, setAutoOffId] = useState(null); // 저장 응답 auto_disabled 인 문구 id(저장 직후 꺼짐 경고)
  const textsLoadedRef = useRef(false);
  const [image, setImage] = useState(null); // { data, bytes, url } 사진 1장(문자 보내기에서만)
  const [imageError, setImageError] = useState('');
  const [scheduleOn, setScheduleOn] = useState(false);
  const [scheduleValue, setScheduleValue] = useState('');
  const [scheduled, setScheduled] = useState([]); // 아직 안 나간 예약 목록
  const [cancelError, setCancelError] = useState('');
  const fileRef = useRef(null);

  useEffect(() => {
    if (!active || loadedRef.current) return;
    loadedRef.current = true;
    fetchSmsConsole('send').then(data => { setOptions(data); setScheduled(data?.scheduled || []); }).catch(err => { loadedRef.current = false; setLoadError(err.message || '불러오지 못했습니다.'); });
  }, [active]);

  // 내 문구: 문자 보내기 화면이 열릴 때 1번만 읽는다.
  useEffect(() => {
    if (!active || template || textsLoadedRef.current) return;
    textsLoadedRef.current = true;
    fetchSmsConsole('text_templates').then(data => setTexts(data?.items || [])).catch(() => { textsLoadedRef.current = false; });
  }, [active, template]);

  // 내 문구 한 개를 단건 조회해 내용과 사진을 채운다(사진 본문은 목록에 없고 단건에만 있다)
  const fillFromText = id => fetchSmsConsole('text_template', { id }).then(data => {
    const item = data?.item;
    if (!item) return;
    setText(item.body || ''); setResult(null); setPreview(null);
    const photo = imageFromItem(item);
    setImage(prev => { if (prev?.url && prev.url.startsWith('blob:')) URL.revokeObjectURL(prev.url); return photo; });
    setImageError('');
  });
  // ?menu=send&text=<id> 로 오면 그 문구를 채운다. 알림톡 템플릿(template)이 함께 오면 template 이 우선이다.
  useEffect(() => {
    if (!active || template || !textParam) return;
    fillFromText(textParam).then(() => setTextId(String(textParam))).catch(err => setTextError(err.message || '문구를 불러오지 못했습니다.'));
  }, [textParam, active, template]); // eslint-disable-line react-hooks/exhaustive-deps

  // 템플릿 모드: 템플릿 목록(서버 60초 캐시)을 1번 읽어 그 템플릿을 찾는다. 템플릿이 없으면 이 칸은 아무것도 하지 않는다.
  useEffect(() => {
    if (!template) { setTplItem(null); setTplError(''); return undefined; }
    setTplItem(null); setTplError(''); setValues({}); setPreview(null); setResult(null);
    if (!active) return undefined;
    let alive = true;
    fetchSmsConsole('templates').then(data => {
      if (!alive) return;
      const found = (data?.items || []).find(item => item.id === template);
      if (found && found.status === 'APPROVED') setTplItem(found); else setTplError('승인된 템플릿을 찾을 수 없습니다.');
    }).catch(err => { if (alive) setTplError(err.message || '템플릿을 불러오지 못했습니다.'); });
    return () => { alive = false; };
  }, [template, active]);

  const varNames = tplItem ? templateVariableNames(tplItem) : [];
  const { recipients, invalid } = buildRecipients(phoneText, staffIds);
  const info = textInfo(text);
  const schedule = !template && scheduleOn ? scheduleInfo(scheduleValue) : { ok: false, text: '', error: '' };
  const photo = !template ? image : null;
  const extraSig = photo || schedule.text ? JSON.stringify([text, photo ? `${photo.bytes}:${photo.data.slice(-24)}` : '', schedule.text]) : text;
  const sig = payloadSignature(recipients, template ? JSON.stringify([template, values]) : extraSig);
  const locked = lockedLine(options);
  const previewOk = preview && preview.sig === sig;
  const contentReady = template ? Boolean(tplItem) && allVariablesFilled(varNames, values) : Boolean(info.type) && !info.tooLong;
  const canPreview = !locked && !busy && recipients.length > 0 && invalid === 0 && contentReady && (!scheduleOn || Boolean(template) || schedule.ok);
  const disabledHint = (locked || busy || canPreview || previewOk) ? ''
    : invalid > 0 ? '휴대폰 번호 형식을 확인해 주세요.'
    : recipients.length === 0 ? '받는 번호를 입력하거나 직원을 선택해 주세요.'
    : !contentReady ? (template ? '알림톡 변수를 모두 입력해 주세요.' : (info.tooLong ? '내용이 최대 길이를 넘습니다(한글 약 1,000자 이내로 줄여 주세요).' : '보낼 내용을 입력해 주세요.'))
    : (scheduleOn && !template && !schedule.ok) ? (schedule.error || '예약 시각을 지금부터 5분 뒤 이후로 정해 주세요.')
    : '';

  const selectedText = texts.find(item => String(item.id) === String(textId)) || null;
  const pickText = value => {
    setTextId(value); setConfirmDelete(false); setSaveOpen(false); setTextError('');
    const found = texts.find(item => String(item.id) === String(value));
    if (found) {
      setText(found.body); setResult(null);
      if (found.has_image) fillFromText(found.id).catch(() => {}); // 사진 있는 문구는 사진도 같이 채운다
    }
  };
  const saveText = async () => {
    if (saving) return;
    setSaving(true);
    setTextError(''); setAutoOffId(null);
    const name = saveName.trim();
    try {
      const out = await postSmsConsole('text_template_save', { id: selectedText && selectedText.name === name ? selectedText.id : undefined, ...buildSaveBody({ name, body: text, image: photo }) });
      const item = out.item;
      setTexts(prev => [...prev.filter(x => x.id !== item.id), item].sort((a, b) => a.name.localeCompare(b.name, 'ko')));
      setTextId(String(item.id)); setSaveOpen(false); setConfirmDelete(false);
      if (item.auto_disabled === true) setAutoOffId(item.id);
    } catch (err) { setTextError(err.message || '저장하지 못했습니다.'); } finally { setSaving(false); }
  };
  const deleteText = async () => {
    if (!confirmDelete) { setConfirmDelete(true); return; }
    setTextError('');
    try {
      await postSmsConsole('text_template_delete', { id: selectedText.id });
      setTexts(prev => prev.filter(x => x.id !== selectedText.id));
      setTextId(''); setConfirmDelete(false);
    } catch (err) { setTextError(err.message || '지우지 못했습니다.'); }
  };
  const pickImage = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImageError('');
    try {
      const next = await shrinkImage(file);
      if (image?.url) URL.revokeObjectURL(image.url);
      setImage(next); setResult(null);
    } catch (err) { setImageError(err.message || '사진이 너무 큽니다'); }
  };
  const removeImage = () => { if (image?.url) URL.revokeObjectURL(image.url); setImage(null); setImageError(''); setResult(null); };
  const cancelSchedule = async id => {
    setCancelError('');
    try {
      await postSmsConsole('send_cancel', { id });
      setScheduled(prev => prev.filter(item => item.id !== id));
    } catch (err) { setCancelError(err.message || '취소하지 못했습니다.'); }
  };
  const allStaffOn = Boolean(options?.staff?.length) && options.staff.every(person => staffIds.includes(person.id));
  const toggleAllStaff = () => { setStaffIds(allStaffOn ? [] : options.staff.map(person => person.id)); setResult(null); };
  const toggleStaff = id => { setStaffIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])); setResult(null); };
  const request = async dryRun => {
    if (!dryRun && Date.now() - previewAtRef.current < 800) return; // 요약이 뜨자마자 들어온 두 번째 클릭은 확인으로 치지 않는다
    setBusy(dryRun ? 'preview' : 'send');
    setError('');
    if (keyRef.current.sig !== sig) keyRef.current = { sig, key: makeIdempotencyKey() };
    try {
      const body = template ? { recipients, kakao: { templateId: template, variables: values }, dry_run: dryRun, idempotencyKey: keyRef.current.key } : { recipients, text, dry_run: dryRun, idempotencyKey: keyRef.current.key, ...(photo ? { image: { data: photo.data } } : {}), ...(schedule.ok ? { scheduled_at: schedule.text } : {}) };
      const out = await postSmsConsole('send', body);
      if (dryRun) { previewAtRef.current = Date.now(); setPreview({ sig, count: out.count, type: out.type, cost: out.cost, at: out.scheduled_at || '' }); setResult(null); return; }
      setResult(out.scheduled_at || !schedule.ok ? out : { ...out, scheduled_at: schedule.text });
      setPhoneText(''); setStaffIds([]); setPreview(null);
      if (out.scheduled_at) fetchSmsConsole('send').then(data => setScheduled(data?.scheduled || [])).catch(() => {});
      if (photo) { if (photo.url) URL.revokeObjectURL(photo.url); setImage(null); setImageError(''); }
      setScheduleOn(false); setScheduleValue('');
      keyRef.current = { sig: '', key: '' };
    } catch (err) {
      setError(err.message || '요청에 실패했습니다.');
    } finally {
      setBusy('');
    }
  };

  if (loadError) return <p className="smsc-send__error" role="alert">{loadError}</p>;
  if (!options) return <p className="sms-console-loading" role="status">불러오는 중…</p>;

  const smsOnlyTexts = texts.filter(item => !item.auto_ata_template);
  const shownType = template ? 'ATA' : photo ? 'MMS' : info.type;
  const estimatedUnit = options.unit_prices?.[shownType];
  const limits = `1회 최대 ${options.max}명${options.daily != null ? ` / 하루 최대 ${options.daily}건` : ''}`;

  return (
    <div className="smsc-send-wrap">
    <div className="smsc-send-header">
      <h2>{template ? '알림톡 직접 보내기' : '직접 보내기'}</h2>
      <p className="smsc-send-header__sub">수동 · 예약 발송 전용 · <strong>{limits}</strong> (엑셀 대량 발송 미지원)</p>
    </div>
    <div className="smsc-send-layout">
    <form className="smsc-send" onSubmit={event => event.preventDefault()} noValidate>
      <section className="smsc-send-card" aria-label="1단계 받는 사람">
        <div className="smsc-send-card__head">
          <span className="smsc-send-step">1</span>
          <h3>누구에게 보낼까요?</h3>
          <div className="smsc-send__row smsc-send__headright">
            {(phoneText || staffIds.length > 0) ? (
              <button type="button" className="smsc-send__clear" onClick={() => { setPhoneText(''); setStaffIds([]); setPreview(null); setResult(null); }}>비우기</button>
            ) : null}
            <span className={`smsc-send__badge${recipients.length > 0 ? ' is-active' : ''}`}>{previewOk ? `받는 사람 ${preview.count}명` : `수신 대상 ${recipients.length}개 선택`}</span>
          </div>
        </div>
        <div className="smsc-send__field">
          <label htmlFor="smsc-send-phones">휴대폰 번호 직접 입력</label>
          <textarea id="smsc-send-phones" rows={3} value={phoneText} inputMode="tel" autoComplete="off"
            placeholder="010-1234-5678 (줄바꿈 또는 쉼표로 여러 명 입력)"
            onChange={event => { setPhoneText(event.target.value); setResult(null); }} aria-invalid={invalid > 0} />
          {invalid > 0 ? <p className="smsc-send__error">휴대폰 번호 형식이 아닌 번호가 {invalid}개 있습니다.</p> : null}
        </div>
        {options.staff?.length ? (
          <fieldset className="smsc-send__group">
            <legend>또는 직원 빠른 선택</legend>
            <div className="smsc-send__choices">
              <button type="button" className="smsc-send__btn smsc-send__btn--small" aria-pressed={allStaffOn} onClick={toggleAllStaff}>전체</button>
              {options.staff.map(person => (
                <label key={person.id} className={`smsc-send__choice smsc-send__choice--chip${staffIds.includes(person.id) ? ' is-checked' : ''}`}>
                  <input type="checkbox" checked={staffIds.includes(person.id)} onChange={() => toggleStaff(person.id)} />
                  <span>{person.name} ({person.tail})</span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
      </section>

      <section className="smsc-send-card" aria-label="2단계 보낼 내용">
        <div className="smsc-send-card__head">
          <span className="smsc-send-step">2</span>
          <h3>무슨 내용을 보낼까요?</h3>
        </div>
        {template ? (
          <div className="smsc-send__tpl">
            {tplError ? <p className="smsc-send__error" role="alert">{tplError}</p> : null}
            {!tplError && !tplItem ? <p className="sms-console-loading" role="status">불러오는 중…</p> : null}
            {tplItem ? (
              <>
                <div className="smsc-send__field">
                  <label>{tplItem.name}</label>
                  <pre className="smsc-send__tplbody">{fillTemplateContent(tplItem.content, values)}</pre>
                </div>
                {varNames.map((name, index) => (
                  <div className="smsc-send__field" key={name}>
                    <label htmlFor={`smsc-send-var-${index}`}>{name}</label>
                    <textarea id={`smsc-send-var-${index}`} rows={2} value={values[name] || ''}
                      onChange={event => { setValues(prev => ({ ...prev, [name]: event.target.value })); setResult(null); }} />
                  </div>
                ))}
              </>
            ) : null}
          </div>
        ) : null}
        {!template && smsOnlyTexts.length ? (
          <div className="smsc-send__field">
            <label htmlFor="smsc-send-mytext">자주 쓰는 문자 문구 불러오기</label>
            <select id="smsc-send-mytext" className="smsc-send__select" value={textId} onChange={event => pickText(event.target.value)}>
              <option value="">직접 입력하거나 저장된 문자 선택</option>
              {groupTexts(smsOnlyTexts).map(group => (
                <optgroup key={group.label} label={group.label}>
                  {group.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
        ) : null}
        <div className="smsc-send__field" hidden={Boolean(template)}>
          <label htmlFor="smsc-send-text">보낼 문자 내용</label>
          <textarea id="smsc-send-text" rows={6} value={text} placeholder="고객이나 직원에게 보낼 문자 내용을 입력하세요" onChange={event => { setText(event.target.value); setResult(null); }} />
          <p className="smsc-send__count">
            {[...text.trim()].length}자 · {photo ? '사진 문자' : (info.type ? typeText(info.type) : '한글 약 45자까지 단문 · 초과 시 장문')}
            {estimatedUnit != null ? ` (예상 건당 ${wonText(estimatedUnit)})` : ''}
            {info.tooLong ? ' · 글자 수가 너무 깁니다' : ''}
          </p>
        </div>
        {!template ? (
          <div className="smsc-send__field">
            <div className="smsc-send__toolsrow">
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={pickImage} />
              <button type="button" className="smsc-send__btn smsc-send__btn--small" onClick={() => fileRef.current?.click()}>사진 첨부</button>
              {image ? <img className="smsc-send__thumb" src={image.url} alt="" /> : null}
              {image ? <button type="button" className="smsc-send__btn smsc-send__btn--small" onClick={removeImage}>사진 빼기</button> : null}
              {saveOpen ? (
                <>
                  <input className="smsc-send__input" aria-label="문구 이름" placeholder="저장할 문구 이름 (최대 40자)" maxLength={40} value={saveName} onChange={event => setSaveName(event.target.value)} />
                  <button type="button" className="smsc-send__btn smsc-send__btn--small" disabled={saving || !saveName.trim() || !info.type} onClick={saveText}>저장</button>
                </>
              ) : (
                <>
                  <button type="button" className="smsc-send__btn smsc-send__btn--small" disabled={!info.type} onClick={() => { setSaveName(selectedText ? selectedText.name : ''); setSaveOpen(true); setTextError(''); setConfirmDelete(false); }}>문구 저장</button>
                  {selectedText ? <button type="button" className="smsc-send__btn smsc-send__btn--small" onClick={deleteText}>{confirmDelete ? '삭제 확인' : '삭제'}</button> : null}
                </>
              )}
            </div>
            {imageError ? <p className="smsc-send__error" role="alert">{imageError}</p> : null}
            {textError ? <p className="smsc-send__error" role="alert">{textError}</p> : null}
            {autoOffId ? <AutoOffNotice key={autoOffId} id={autoOffId} /> : null}
          </div>
        ) : null}
      </section>

      <section className="smsc-send-card" aria-label="3단계 언제 보낼지">
        <div className="smsc-send-card__head">
          <span className="smsc-send-step">3</span>
          <h3>언제 보낼까요?</h3>
        </div>
        {error ? <p className="smsc-send__server" role="alert">{error}</p> : null}
        {result ? <p className="smsc-send__result" role="status">{manualSendResultText(result)}</p> : null}
        {!template && !locked ? (
          <div className="smsc-send__row">
            <label className="smsc-send__choice"><input type="checkbox" checked={scheduleOn} onChange={event => { setScheduleOn(event.target.checked); setResult(null); }} /><span>지금 바로 안 보내고 예약 발송하기</span></label>
            {scheduleOn ? <input className="smsc-send__input" type="datetime-local" aria-label="예약 시각" value={scheduleValue} onChange={event => { setScheduleValue(event.target.value); setResult(null); }} aria-invalid={Boolean(schedule.error)} /> : null}
          </div>
        ) : null}
        {scheduleOn && schedule.error ? <p className="smsc-send__error">{schedule.error}</p> : null}
        {locked ? <p className="smsc-send__locked">{locked}</p> : (
          <div className="smsc-send__actions">
            {previewOk ? <p className="smsc-send__preview" role="status">{preview.count}명 · {typeText(preview.type)} · 예상 {wonText(preview.cost)}{preview.at ? ` · 예약 ${shortKst(Date.parse(`${preview.at}:00+09:00`))}` : ''}</p> : null}
            {!previewOk && disabledHint ? <p className="smsc-send__hint">{disabledHint}</p> : null}
            <button type="button" className="smsc-send__btn smsc-send__btn--primary" disabled={!canPreview} onClick={() => request(!previewOk)}>{sendButtonLabel(busy, previewOk ? preview : null)}</button>
          </div>
        )}
        {!template && scheduled.length ? (
          <ul className="smsc-send__scheduled">
            {scheduled.map(item => (
              <li key={item.id}>
                <span>{shortKst(item.at)} · 요청 {item.count}명 · {typeText(item.type)}</span>
                <button type="button" className="smsc-send__btn smsc-send__btn--small" onClick={() => cancelSchedule(item.id)}>취소</button>
              </li>
            ))}
          </ul>
        ) : null}
        {cancelError ? <p className="smsc-send__error" role="alert">{cancelError}</p> : null}
      </section>
    </form>
    <aside className="smsc-send__aside" aria-label="실시간 수신 미리보기">
      <div className="smsc-send__labelrow">
        <strong className="smsc-send__asidetitle">수신 미리보기</strong>
        <span className="smsc-send__badge">
          {previewOk ? `${preview.count}명` : recipients.length > 0 ? `${recipients.length}개 선택` : '수신자 미선택'} · {template ? '알림톡' : (photo ? '사진 문자' : (info.type ? typeText(info.type) : '문자'))}
        </span>
      </div>
      <div className="smsc-send__phone">
        {template && tplItem ? (
          <div className="smsc-send__bubble">
            <span className="smsc-send__ptext">{fillTemplateContent(tplItem.content, values)}</span>
            {Array.isArray(tplItem.buttons) && tplItem.buttons.some(b => b && b.name) ? (
              <div className="ktp-buttons">
                {tplItem.buttons.filter(b => b && b.name).map((button, index) => {
                  const href = resolvePreviewButtonUrl(button, values);
                  const rawLink = String(button?.linkPc || button?.link || button?.linkMo || '').trim();
                  return href ? (
                    <a
                      key={`${button.name}-${index}`}
                      className="ktp-button ktp-button--link"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={rawLink ? `${button.name} → ${rawLink}` : button.name}
                    >
                      <span className="ktp-button__label">{button.name}</span>
                      <span className="ktp-button__arrow" aria-hidden="true">↗</span>
                    </a>
                  ) : (
                    <div key={`${button.name}-${index}`} className="ktp-button">{button.name}</div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : photo || text.trim() ? (
          <div className="smsc-send__bubble">
            {photo ? <img className="smsc-send__pimg" src={photo.url} alt="첨부 사진 미리보기" /> : null}
            {text.trim() ? <span className="smsc-send__ptext">{text}</span> : null}
          </div>
        ) : (
          <p className="smsc-send__pempty">문구 입력 또는 사진 첨부 시 실제 수신 화면처럼 미리 볼 수 있습니다.</p>
        )}
      </div>
      <div className="smsc-send__guide">
        <strong>발송 전 확인</strong>
        <ul>
          <li><strong>보내는 방식</strong> {typeText(shownType) || '문자'}{estimatedUnit != null ? ` (예상 건당 ${wonText(estimatedUnit)})` : ''}</li>
          <li><strong>발송 한도</strong> {limits}</li>
          <li><strong>안전 확인</strong> <code>보내기</code>를 누르면 예상 비용이 먼저 뜨고, 한 번 더 눌러야 실제 발송됩니다.</li>
        </ul>
      </div>
    </aside>
    </div>
    </div>
  );
}

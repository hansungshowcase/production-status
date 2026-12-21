const KAKAO_HREF = 'http://pf.kakao.com/_vxmpfn/chat';
const SMS_HREF = 'sms:01058792438';
const SMS_PHONE = '010-5879-2438';

export function resolveInquiryRoute(managerName) {
  const manager = typeof managerName === 'string' ? managerName.trim() : '';

  // 출고 문의는 담당자별 문자 번호로 받는다(사장님 12/21 지시). 카카오 경로(KAKAO_HREF)는 되돌릴 때를 위해 남겨 둔다.
  if (manager === '이준형') {
    return { kind: 'sms', manager, href: 'sms:01077314237', phone: '010-7731-4237' };
  }

  if (manager === '신은철') {
    return { kind: 'sms', manager, href: SMS_HREF, phone: SMS_PHONE };
  }

  if (manager === '황보민수') {
    return { kind: 'sms', manager, href: 'sms:01041884237', phone: '010-4188-4237' };
  }

  return { kind: 'manager', manager: manager || null, href: null, phone: null };
}

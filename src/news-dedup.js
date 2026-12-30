// 같은 사건을 다룬 다른 언론사 기사(보도자료 재가공 포함)를 하나로 묶는다.
// 회사·날짜별 예외 없이, 같은 종목의 최근 36시간 기사끼리만 비교한다.
// 36시간이 지나면 같은 주제라도 새 소식으로 본다 (과거 기사 때문에
// 새 뉴스가 막히는 문제를 막기 위함).
export const DEDUP_WINDOW_MS = 36 * 3600000;

const STOP = new Set(['기자', '뉴스', '단독', '속보', '종합', '사진', '제공', '통해', '위해', '위한', '이번', '지난',
  '올해', '내년', '국내', '해외', '글로벌', '관련', '밝혔다', '전했다', '예정', '계획', '추진', '본격', '강화', '확대',
  '기업', '회사', '대표', '발표', '공개', '진행', '시장', '사업', '업계', '최초', '세계', '한국', '미국', '오늘', '내일']);
const JOSA = /(?:으로서|으로써|에서는|에게서|으로|에서|에게|까지|부터|보다|처럼|과의|와의|이다|하고|하며|했다|한다|은|는|이|가|을|를|의|에|와|과|도|만|로)$/u;
const TURN = /정정|철회|취소|해지|무산|결렬|부인|사실\s*무근|중단|연기|재개/;

// 표기만 다른 같은 말을 맞춘다.
function unify(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/(?<=\d),(?=\d)/g, '')
    .replace(/\b([1-4])\s*q\b/g, '$1분기').replace(/영업익/g, '영업이익').replace(/순익/g, '순이익')
    .replace(/사상\s*최대|역대\s*최고|사상\s*최고/g, '역대 최대').replace(/(\d)\s*억\s*원/g, '$1억').replace(/(\d)\s*조\s*원/g, '$1조')
    .replace(/美/g, '미국').replace(/中/g, '중국').replace(/日/g, '일본').replace(/韓/g, '한국');
}
const EARNINGS = /실적|영업이익|매출|순이익|흑자|적자|어닝/;
function period(value) {
  const s = unify(value);
  return s.match(/[1-4]분기|상반기|하반기|연간|반기/)?.[0] || '';
}
function amounts(value) {
  return new Set([...unify(value).matchAll(/(\d+(?:\.\d+)?)(조|억)/g)].map(m => m[1] + m[2]));
}

function core(value, names) {
  let s = unify(value)
    .replace(/[[【〈<(][^\]】〉>)]{0,30}[\]】〉>)]/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ').replace(/\S+@\S+/g, ' ');
  for (const name of names) if (name) s = s.split(String(name).normalize('NFKC').toLowerCase()).join(' ');
  return s.replace(/(?<!\d)\.|\.(?!\d)/g, ' ').replace(/[^\p{L}\p{N}%.]+/gu, ' ').replace(/\s+/g, ' ').trim();
}
function bigrams(value) {
  const compact = value.replace(/\s/g, '');
  const set = new Set();
  for (let i = 0; i < compact.length - 1; i++) set.add(compact.slice(i, i + 2));
  return set;
}
function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return 2 * shared / (a.size + b.size);
}
function tokens(value) {
  return new Set(value.split(' ').map(w => { const stem = w.replace(JOSA, ''); return stem.length >= 2 ? stem : w; })
    .filter(w => w.length >= 2 && !/^[\d.%]+$/.test(w) && !STOP.has(w)));
}
// 금액·비율·분기 숫자. 서로 다른 숫자가 있으면 다른 소식일 가능성이 높다.
function figures(value) {
  const groups = new Map();
  const add = (unit, n) => { if (!groups.has(unit)) groups.set(unit, []); groups.get(unit).push(n); };
  const s = unify(value);
  // 금액은 '억' 단위 숫자로 바꿔 비교한다 (15억8천만 → 15.8, 1조2000억 → 12000)
  for (const m of s.matchAll(/(?:(\d+(?:\.\d+)?)\s*조\s*)?(?:(\d+(?:\.\d+)?)\s*억\s*)?(?:(\d+(?:\.\d+)?)\s*(천만|백만|만))?\s*(원|불|달러)?/g)) {
    if (!m[1] && !m[2]) continue;
    const small = m[3] ? Number(m[3]) * ({ 천만: 0.1, 백만: 0.01, 만: 0.0001 })[m[4]] : 0;
    add('억' + (/불|달러/.test(m[5] || '') ? '달러' : ''), Number(m[1] || 0) * 10000 + Number(m[2] || 0) + small);
  }
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*(%|분기)/g)) add(m[2], Number(m[1]));
  return groups;
}
// 반올림 차이(5% 안쪽)는 같은 숫자로 본다 ("15억8천만" ≈ "16억")
const near = (x, y) => x === y || Math.abs(x - y) <= 0.05 * Math.max(Math.abs(x), Math.abs(y));
function figuresConflict(a, b) {
  const fa = figures(a), fb = figures(b);
  for (const [unit, values] of fa) {
    const other = fb.get(unit);
    if (other && !values.some(v => other.some(w => (unit === '%' || unit === '분기') ? v === w : near(v, w)))) return true;
  }
  return false;
}
// 같은 종류의 사건 (같은 날 같은 종류 + 핵심 단어가 겹치면 같은 소식)
const EVENTS = {
  approval: /허가|승인|품목|인증/, contract: /수주|공급\s*계약|계약/, capital: /증자|전환\s*사채|교환\s*사채|자사주|자기\s*주식|배당|소각/,
  deal: /인수|합병|매각|지분|경영권/, listing: /상장|ipo|공모/i, clinical: /임상|톱\s*라인|탑\s*라인/,
  license: /기술\s*(?:이전|수출)|라이선스|\bl\/?o\b/i, legal: /소송|제재|과징금|압수\s*수색|기소/, launch: /출시|신작|론칭|런칭/,
  management: /대표|사임|사퇴|퇴진|선임|해임|교체|\bceo\b|수장/i,
  incident: /유출|해킹|사고|화재|리콜|장애|침해|공격/,
};
const EVENT_WORD = new RegExp(Object.values(EVENTS).map(r => r.source).join('|'), 'i');
const eventsOf = title => new Set(Object.entries(EVENTS).filter(([, r]) => r.test(title)).map(([k]) => k));
// a 제목의 "OO 해지/철회" 등이 b 제목의 OO를 뒤집는 소식인지 ("계약 체결" ↔ "계약 해지")
// "해임안 철회"처럼 상대 제목에 없는 대상을 철회한 경우는 같은 사건의 일부로 본다.
function turnedAgainst(a, b) {
  const ua = unify(a), ub = unify(b);
  if (/부인|사실\s*무근/.test(ua) && !/부인|사실\s*무근/.test(ub)) return true;
  if (!TURN.test(ua) || TURN.test(ub)) return false;
  for (const m of ua.matchAll(/([\p{L}]{1,8})\s*(?:정정|철회|취소|해지|무산|결렬|중단|연기|재개)/gu)) {
    const target = m[1].replace(/(?:안건|안|건|을|를|의|이|가)$/u, '');
    if (target.length >= 2 && ub.includes(target)) return true;
  }
  return !/[\p{L}]\s*(?:정정|철회|취소|해지|무산|결렬|중단|연기|재개)/u.test(ua);
}
const time = item => Number(item.pub_ms ?? item.publishedAt);

export function sameNews(a, b, names = []) {
  if (!a || !b || a.ticker !== b.ticker) return false;
  if (a.url && a.url === b.url) return true;
  const ta = time(a), tb = time(b);
  if (!Number.isFinite(ta) || !Number.isFinite(tb) || Math.abs(ta - tb) > DEDUP_WINDOW_MS) return false;
  const all = [a.ticker, ...names];
  const titleA = core(a.title, all), titleB = core(b.title, all);
  if (!titleA || !titleB) return false;
  if (titleA === titleB) return true;
  // "계약 체결" 다음의 "계약 해지"처럼 방향이 바뀐 소식은 새 뉴스다.
  if (turnedAgainst(a.title, b.title) || turnedAgainst(b.title, a.title)) return false;
  // 같은 기간의 실적 기사는 언론사가 달라도 같은 소식 (실적 발표는 기간당 한 번)
  const pa = period(a.title), pb = period(b.title);
  if (EARNINGS.test(a.title) && EARNINGS.test(b.title) && pa && pa === pb && !/전망|예상|컨센서스|추정/.test(a.title + b.title)) return true;
  const leadA = core(a.description, all).slice(0, 160), leadB = core(b.description, all).slice(0, 160);
  const leadSim = Math.min(leadA.length, leadB.length) >= 40 ? dice(bigrams(leadA), bigrams(leadB)) : 0;
  // 제목 숫자가 달라도 상대 기사 본문에 같은 숫자가 있으면 충돌이 아니다 ("4132억" vs "4000억 돌파")
  const fullA = a.title + ' ' + (a.description || ''), fullB = b.title + ' ' + (b.description || '');
  if (figuresConflict(a.title, fullB) && figuresConflict(b.title, fullA) && leadSim < 0.7) return false;
  // 제목에 같은 금액(억·조)이 나오면 같은 소식
  const amountA = amounts(a.title), amountB = amounts(b.title);
  if ([...amountA].some(v => amountB.has(v))) return true;
  const titleSim = dice(bigrams(titleA), bigrams(titleB));
  const ka = tokens(titleA), kb = tokens(titleB);
  const sharedWords = [...ka].filter(w => kb.has(w) && !/\d/.test(w));
  const shared = sharedWords.length;
  // "3배", "20%" 같은 같은 배수·비율 + 핵심 단어 하나 더 → 같은 소식
  const ratios = v => new Set([...unify(v).matchAll(/(\d+(?:\.\d+)?)\s*(배|%)/g)].map(m => m[1] + m[2]));
  const ra = ratios(a.title), rb = ratios(b.title);
  if ([...ra].some(v => rb.has(v)) && shared >= 1) return true;
  // 같은 날(24시간) 같은 종류의 사건: 사건 단어 말고 겹치는 제목 핵심어 1개, 또는 제목+첫 문단 핵심어 4개
  const ea = eventsOf(a.title), eb = eventsOf(b.title);
  if (Math.abs(ta - tb) <= 24 * 3600000 && [...ea].some(k => eb.has(k))) {
    if (sharedWords.filter(w => !EVENT_WORD.test(w)).length >= 1) return true;
    const wa = tokens(titleA + ' ' + leadA), wb = tokens(titleB + ' ' + leadB);
    if ([...wa].filter(w => wb.has(w) && !/\d/.test(w) && !EVENT_WORD.test(w)).length >= 4) return true;
  }
  return titleSim >= 0.6
    || shared >= 3
    || (shared >= 2 && titleSim >= 0.35)
    || (shared >= 2 && leadSim >= 0.45)
    || leadSim >= 0.65;
}

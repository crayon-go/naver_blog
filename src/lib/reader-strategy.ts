import type { PublishTiming } from "./content-formats";

// 계정 순서는 스튜디오의 탭 순서다. 광범위한 주제에서도 같은 사건을 설명하는 관점을 나눈다.
const DESKS = [
  { label: "생활과 제도", focus: /지원금|금융·절세|정치·정책|사회 이슈|부동산/, angle: "독자에게 바뀌는 조건과 예외, 지금 확인할 공식 창구를 우선한다." },
  { label: "도구와 활용", focus: /IT·AI|부업|앱테크|드라마|예능/, angle: "처음 접하는 독자가 막히는 지점, 실행 순서와 대안을 우선한다." },
  { label: "비교와 일정", focus: /주식|코인|자격증|스포츠|스타 소식/, angle: "선택지를 가르는 기준, 전후 차이와 다음 일정을 우선한다." },
];

export function desk(index: number) {
  return DESKS[index] ?? { label: "종합", focus: /(?!)/, angle: "독자가 바로 판단할 수 있는 확인 기준을 우선한다." };
}

export function rankCandidate(candidate: { title: string; keyword: string }, timing: PublishTiming,
  volume: number | undefined, signals: readonly string[]) {
  const compact = (s: string) => s.toLowerCase().replace(/[^가-힣a-z0-9]/g, "");
  const key = compact(candidate.keyword);
  const title = compact(candidate.title);
  const words = candidate.keyword.split(/\s+/).map(compact).filter(w => w.length >= 2);
  const matched = signals.some(line => {
    const source = compact(line);
    return key.length >= 2 && (source.includes(key) || (words.length >= 2 && words.every(w => source.includes(w))));
  });
  const intent = /조건|자격|비교|차이|기준|신청|기한|방법|순서|대상|일정|한도|공개일|결과|변경|쟁점|기간|이유|발표|계약|복구|해결/.test(candidate.title);
  const search = timing === "evergreen" && volume !== undefined
    ? Math.min(25, Math.round(Math.log10(1 + volume / 30) * 9)) : 0;
  const score = 20 + (matched ? (timing === "issue" ? 35 : 18) : 0) + search
    + (key && title.startsWith(key) ? 12 : key && title.includes(key) ? 6 : 0)
    + (intent ? 15 : 0) + (candidate.title.length >= 20 && candidate.title.length <= 40 ? 10 : 0);
  const reasons = [matched && "수집 자료 일치", volume !== undefined && timing === "evergreen" && "월 검색 " + volume.toLocaleString("ko-KR"),
    intent && "질문 구체적"].filter(Boolean).join(" · ");
  return { score, reasons };
}

export function rejectTopic(title: string, timing: PublishTiming) {
  if (/무조건\s*(수익|승인|당첨)|수익\s*보장|충격|경악|안\s*보면\s*손해|모르면\s*손해/.test(title)) return "과장·보장 표현";
  if (timing === "evergreen" && /실시간|오늘의?\s*(시세|주가|정답|종가)|시세\s*\d[\d,.만억]*\s*(?:달러|원)|현재가|방금|속보|장중\s*급[등락]/.test(title)) return "예약 전에 바뀔 정보";
  return null;
}

// 작업 지시용 말('근거 기사')이 본문에 그대로 나간 글이 12-14~23에 204건 중 30건 — 독자 말로 바꾼다.
// '판정 근거 자료'처럼 원래 뜻으로 쓴 '근거 자료'는 그대로 둔다.
export function readerWording(body: string): string {
  return body
    .replace(/이 글의 근거 (기사|자료)/g, "이 글이 참고한 $1")
    .replace(/이번 근거 (기사|자료)/g, "이번에 참고한 $1")
    .replace(/(?<!\[)근거 기사/g, "참고한 기사");
}

export function draftProblems(title: string, body: string) {
  const errors: string[] = [];
  if (/\n/.test(title) || title.length > 65 || /<\/?(?:body|title|tags)>|\[근거 기사|\[참고 자료|user prompt/i.test(title + "\n" + body)) errors.push("제목 또는 지시문 노출");
  if (rejectTopic(title, "issue")) errors.push("과장·보장 제목");
  if (/(?:제가|저는|저도|필자가)\s*(?:직접\s*)?(?:써|해|사용해|신청해|받아|가입해|방문해)\s*(?:보니|봤|본)|(?:직접|몇 번)\s*(?:써|사용해|신청해)\s*(?:보니|봤|본)/.test(body)) errors.push("확인되지 않은 직접 경험");
  if (body.replace(/\s/g, "").length < 450 || (body.match(/^##\s+\S/gm) ?? []).length < 2) errors.push("본문 분량 또는 소제목 부족");
  return errors;
}

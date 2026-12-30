// 글이 공개되는 날을 주제 추천·글쓰기에 알려 준다(2026-12-31).
// 정리형 글은 전날(휴무일이 끼면 이틀 전)에 쓰는데 프롬프트에는 '오늘'만 있었다. 그래서 1월 1일에 공개될 글이
// "지원금은 12월 31일까지"처럼 이미 끝난 마감을 앞으로 남은 일로 썼다(차곡이 문화누리카드 글).
import { nextPublishingDate } from "./scheduler";

const kstDate = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(now);
const label = (ymd: string) => new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", weekday: "short" })
  .format(new Date(`${ymd}T12:00:00+09:00`));

/** 공개 예정일(YYYY-MM-DD) — 이슈형은 당일, 정리형은 다음 발행일(이 계정 휴무일을 건너뛴다). */
export function expectedPublishDate(timing: "issue" | "evergreen", now: Date = new Date()): string {
  return timing === "issue" ? kstDate(now) : nextPublishingDate(now);
}

/** 프롬프트에 넣을 줄. 오늘 공개되는 글이면 날짜만 알린다. */
export function publishDayLines(publishDate: string, now: Date = new Date()): string[] {
  const lines = [`공개 예정일: ${label(publishDate)}`];
  if (publishDate <= kstDate(now)) return lines;
  lines.push(
    "- 독자는 공개 예정일이나 그 뒤에 읽는다. '올해·내년·이번 달·다음 주'는 공개 예정일을 기준으로 쓰고, 헷갈릴 수 있으면 연도와 날짜를 쓴다.",
    "- 공개 예정일 전에 끝나는 신청·마감·행사는 이미 끝난 일로 다룬다. 제목과 본문에서 아직 남은 것처럼 권하지 말고, 지난 뒤 확인할 것·남은 방법·다음 회차를 답한다."
  );
  return lines;
}

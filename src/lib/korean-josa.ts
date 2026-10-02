// 받침 유무로 조사를 고른다 — 고정 "가"/"를"은 "계란 콜레스테롤가"처럼 틀렸다(2026-09-25).
// 한글로 끝나지 않는 주제(영문·숫자)는 판단하지 않고 받침 없는 쪽을 쓴다.
export function josa(subject: string, withFinal: string, withoutFinal: string): string {
  const code = subject.trim().charCodeAt(subject.trim().length - 1) - 0xac00;
  if (code < 0 || code > 11171) return withoutFinal;
  return code % 28 === 0 ? withoutFinal : withFinal;
}

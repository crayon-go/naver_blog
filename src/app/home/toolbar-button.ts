// 대시보드 상단 버튼 공통 규격 — 높이·글자·모서리를 한곳에서 맞춘다.
// 버튼마다 py/text 크기를 따로 적어 28·30·36·38px로 제각각이던 것을 통일(2026-09-25).
// 높이를 h-9로 고정해 배지·점 같은 내부 요소가 버튼을 키우지 않게 한다. 색·테두리는 각 버튼이 얹는다.
export const TOOLBAR_BUTTON = "inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm";

// 테두리형(설정·점검·바로가기) 기본 톤.
export const TOOLBAR_BUTTON_OUTLINE =
  "border border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800";

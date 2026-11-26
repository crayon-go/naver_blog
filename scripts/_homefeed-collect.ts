// 네이버 모바일 메인 홈판(홈피드)·주제판 카드 수집 — 조사용(2026-11-27).
//
// 로그인하지 않은 브라우저로 m.naver.com을 열고, 화면이 쓰는 피드 주소를 같은 페이지 안에서 불러 카드를 적는다
// (수집 본체는 src/lib/homefeed-collect.ts — 자동 운전의 하루 한 번 수집과 같은 코드). 우리 계정 세션은 쓰지 않는다.
// 카드마다 추천 사유(retriever)·씨앗 검색어·채널 정보가 붙어 있다.
//
// 사용법: npx tsx scripts/_homefeed-collect.ts [--sessions 12] [--panels HEALTH,LIVINGHOME] [--out data/homefeed-research/feed.jsonl]
//   같은 파일에 이어 붙인다(줄마다 카드 하나, 수집 시각 포함). 중복 제거는 분석 쪽에서 한다.
//   --panels를 주면 홈판(추천) 대신 그 주제판(건강 HEALTH · 리빙푸드 LIVINGHOME · 지식 LECTURE · 경제 DATA ·
//   여행맛집 LIVING · 패션뷰티 FASHION-BEAUTY · 카테크 CARGAME)의 피드를 받는다. 카드에 panel 값이 붙는다.
import fs from "node:fs";
import path from "node:path";
import { collectHomefeedCards } from "../src/lib/homefeed-collect";

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const SESSIONS = Math.max(1, Number(arg("sessions", "12")) || 12);
const OUT = path.resolve(arg("out", "data/homefeed-research/feed.jsonl"));
const PANELS = arg("panels", "").split(",").map((code) => code.trim()).filter(Boolean);

async function main() {
  const result = PANELS.length
    ? await collectHomefeedCards({ homeSessions: 0, panels: PANELS, panelSessions: SESSIONS, maxPages: 12 })
    : await collectHomefeedCards({ homeSessions: SESSIONS, maxPages: 12 });
  const collectedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.appendFileSync(OUT, result.cards.map((card) => JSON.stringify({ collectedAt, ...card })).join("\n") + "\n");
  const bySvc: Record<string, number> = {};
  for (const card of result.cards) bySvc[card.svc] = (bySvc[card.svc] ?? 0) + 1;
  const unique = new Set(result.cards.map((card) => card.gdid ?? card.title)).size;
  console.log(`요청 ${result.requests}회 · 카드 ${result.cards.length}장(고유 ${unique}) · ${JSON.stringify(bySvc)} → ${OUT}`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

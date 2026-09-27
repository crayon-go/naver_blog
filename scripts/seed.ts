import "./_account-arg";
import { db } from "../src/lib/db";

interface Seed {
  title: string;
  keyword: string;
  category: string;
  difficulty: 1 | 2 | 3;
}

// 시드 주제 목록. 비어 있으면 시드 단계를 건너뛴다.
// 주제는 앱 UI의 "추천" 기능으로 채우거나, 여기에 직접 추가한다.
// category 값은 src/lib/anthropic.ts의 CATEGORY_OPTIONS와 일치해야 한다.
const SEEDS: Seed[] = [];

function main() {
  const conn = db();
  const existing = conn.prepare("SELECT COUNT(*) as c FROM topics").get() as { c: number };
  if (existing.c > 0) {
    console.log(`topics 테이블에 ${existing.c}개 행이 이미 있음. 시드 스킵.`);
    return;
  }

  const insert = conn.prepare(
    "INSERT INTO topics (title, keyword, category, difficulty, status, sort_order) VALUES (?, ?, ?, ?, 'queued', ?)"
  );

  const tx = conn.transaction((rows: Seed[]) => {
    rows.forEach((row, i) => {
      insert.run(row.title, row.keyword, row.category, row.difficulty, i);
    });
  });

  tx(SEEDS);
  console.log(`시드 ${SEEDS.length}개 입력 완료.`);
}

main();

// 다른 계정(같은 기기의 다른 블로그 인스턴스)이 이미 다룬 주제 — 교차 중복 차단용(2026-09-27).
//
// 두 블로그가 같은 카테고리·같은 생성 파이프라인을 쓰므로, 따로 두면 같은 주제를 두 블로그가
// 나란히 발행하게 된다. 네이버 유사문서 판정은 블로그를 가리지 않는다 — 같은 기기에서 나온
// 거의 같은 글 두 편은 한쪽이 검색에서 밀리거나 둘 다 저품질 신호를 받는다.
// 그래서 주제 추천의 근접 중복 검사에 상대 블로그의 주제도 넣는다(판정 기준은 topic-dedupe 그대로).
//
// 상대 DB는 읽기 전용으로 잠깐 열고 닫는다. 없거나 못 열면 조용히 건너뛴다 — 교차 차단은 보조
// 안전장치라 이것 때문에 내 추천이 멈추면 안 된다.

import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { peerAccounts } from "./account-registry";

export interface PeerTopic {
  title: string;
  keyword: string | null;
  account: string;
}

const LIVE_STATUSES = ["queued", "drafting", "thumbnailing", "review", "review_done", "scheduled", "published"];

export function collectPeerTopics(root = process.cwd()): PeerTopic[] {
  const out: PeerTopic[] = [];
  for (const peer of peerAccounts(root)) {
    const file = path.join(peer.dataDir, "studio.db");
    if (!fs.existsSync(file)) continue;
    let conn: Database.Database | null = null;
    try {
      conn = new Database(file, { readonly: true, fileMustExist: true });
      const rows = conn
        .prepare(`SELECT title, keyword FROM topics WHERE status IN (${LIVE_STATUSES.map(() => "?").join(",")})`)
        .all(...LIVE_STATUSES) as { title: string; keyword: string | null }[];
      for (const row of rows) out.push({ title: row.title, keyword: row.keyword, account: peer.key });
    } catch (error) {
      console.warn(`[peer-topics] ${peer.key} 주제를 못 읽었습니다: ${String(error)}`);
    } finally {
      conn?.close();
    }
  }
  return out;
}

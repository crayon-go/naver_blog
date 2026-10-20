import fs from "node:fs";
import path from "node:path";
import { sharedDataPath } from "./account-context";

// 이미지 생성 포함/미포함 — 모든 계정 공통 스위치(2026-10-20 Azure 이미지 API 차단 대응, 임시).
// Azure 이미지 API는 계정 구분 없이 하나라 계정별 DB가 아니라 공용 파일에 둔다.
// 미포함이면: 검토 완료 관문이 이미지 조건을 보지 않고, 자동 운전·글 준비가 이미지 단계를 건너뛰며,
// 발행은 이미지 자리에 스티커를 넣는다(naver-worker buildBodyBlocks). 파일이 없거나 깨졌으면 포함(기존 동작).
const FILE_NAME = "image-mode.json";

export function imageGenerationEnabled(): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(sharedDataPath(FILE_NAME), "utf8")) as { enabled?: unknown };
    return parsed.enabled !== false;
  } catch {
    return true;
  }
}

export function setImageGenerationEnabled(enabled: boolean): void {
  const file = sharedDataPath(FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ enabled, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, file);
}

import fs from "node:fs";
import path from "node:path";
import { sharedDataPath } from "./account-context";
import { NEIGHBOR_REQUEST_MESSAGES, upgradeLegacyRequestMessages } from "./neighbor-request-messages";

// 서로이웃 신청 메시지는 모든 계정이 한 목록을 같이 쓴다(2026-09-30 사용자 요청).
// 계정별 스케줄에 두던 때는 새로 추가한 계정(소담이)이 빈 목록으로 남아 신청을 못 했다.
// 파일이 없거나 깨졌으면 기본 100종 — 빈 목록은 저장하지 않는다(한 계정 화면의 빈 값이 공용 목록을 지우지 않게).
const FILE_NAME = "shared-request-messages.json";

function validMessages(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") &&
    value.some((item) => item.trim() !== "");
}

export function getSharedRequestMessages(): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(sharedDataPath(FILE_NAME), "utf8")) as { messages?: unknown };
    if (validMessages(parsed.messages)) return upgradeLegacyRequestMessages(parsed.messages) as string[];
  } catch {
    // 파일 없음·깨짐 → 기본 목록
  }
  return [...NEIGHBOR_REQUEST_MESSAGES];
}

/** 저장했으면 true. 빈 목록·문자열이 아닌 값은 무시한다. */
export function setSharedRequestMessages(messages: unknown): boolean {
  if (!validMessages(messages)) return false;
  const file = sharedDataPath(FILE_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ messages, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, file);
  return true;
}

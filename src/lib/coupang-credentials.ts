// 쿠팡파트너스 자동 로그인용 자격증명(아이디/비밀번호) 암호화 저장 — 세 블로그가 쿠팡 계정 하나를 같이 쓴다
// (2026-11-05 사용자 결정). 그래서 계정별 세션 폴더가 아니라 기기 공용 위치(machineStatePath)에 둔다.
//
// 보안 설계는 naver-credentials.ts와 같다:
//   - 비밀번호는 AES-256-GCM 암호문으로만 디스크에 둔다. DB·로그·API 응답에 싣지 않는다.
//   - 저장 위치는 기본 .playwright-session/(gitignore) — coupang-credential.enc + coupang-credential.key(0600).
//   - 키 파일과 암호문이 같은 폴더라 디스크 접근 권한이 있는 공격자까지 막지는 못한다(로컬 단일 노드 가정).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { machineStatePath } from "./account-context";

const ALGO = "aes-256-gcm";
const ENC_FILE = "coupang-credential.enc";
const KEY_FILE = "coupang-credential.key";

export interface CoupangCredentials {
  id: string;
  password: string;
}

interface StoredCredential {
  id: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

function loadOrCreateKey(): Buffer {
  const file = machineStatePath(KEY_FILE);
  if (fs.existsSync(file)) {
    const buf = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64");
    if (buf.length === 32) return buf;
    throw new Error(`쿠팡 키 파일이 손상됐습니다: ${file}. 삭제 후 쿠팡 로그인 정보를 다시 저장하세요.`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key.toString("base64"), { mode: 0o600 });
  return key;
}

export function setCoupangCredentials(creds: CoupangCredentials): void {
  const id = creds.id.trim();
  if (!id || !creds.password) throw new Error("아이디와 비밀번호가 모두 필요합니다.");
  const key = loadOrCreateKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(creds.password, "utf8"), cipher.final()]);
  const stored: StoredCredential = {
    id,
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  fs.writeFileSync(machineStatePath(ENC_FILE), JSON.stringify(stored), { mode: 0o600 });
}

/** 복호화한 자격증명. 자동 로그인만 부른다 — API 응답에 절대 싣지 않는다. */
export function getCoupangCredentials(): CoupangCredentials | null {
  try {
    const stored = JSON.parse(fs.readFileSync(machineStatePath(ENC_FILE), "utf8")) as StoredCredential;
    const decipher = crypto.createDecipheriv(ALGO, loadOrCreateKey(), Buffer.from(stored.iv, "base64"));
    decipher.setAuthTag(Buffer.from(stored.authTag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(stored.ciphertext, "base64")), decipher.final()]);
    return { id: stored.id, password: plain.toString("utf8") };
  } catch {
    return null;
  }
}

/** 저장 여부 + 아이디만(비밀번호는 노출하지 않음). */
export function getCoupangCredentialStatus(): { saved: boolean; id: string | null } {
  try {
    const stored = JSON.parse(fs.readFileSync(machineStatePath(ENC_FILE), "utf8")) as StoredCredential;
    return { saved: true, id: stored.id ?? null };
  } catch {
    return { saved: false, id: null };
  }
}

export function clearCoupangCredentials(): void {
  fs.rmSync(machineStatePath(ENC_FILE), { force: true });
}

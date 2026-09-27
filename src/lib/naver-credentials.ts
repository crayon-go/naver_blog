// 네이버 자동 로그인용 자격증명(아이디/비밀번호) 암호화 저장.
//
// 보안 설계:
//   - 비밀번호는 절대 평문으로 두지 않는다. AES-256-GCM으로 암호화해 저장한다.
//   - DB(data/studio.db)에 저장하지 않는다 — backups/는 gitignore되지 않아 백업으로 평문이 샐 수 있다.
//   - 저장 위치는 .playwright-session/ (gitignore + 세션 파일과 같은 신뢰 경계).
//       credential.enc : { id, iv, authTag, ciphertext } JSON
//       credential.key : 32바이트 랜덤 키(base64). 없으면 자동 생성. env로도 주입 가능.
//   - 비밀번호는 어떤 API 응답에도 실어 보내지 않는다(hasCredentials/get은 분리).
//   - 키 파일과 enc 파일이 같은 디렉토리라 "암호화"의 의미는 제한적이다(로컬 단일 노드 가정).
//     목적은 "DB·백업·git·로그에 평문 비밀번호가 남지 않게" 하는 것. 디스크 접근 권한이 있는
//     공격자까지 막지는 못한다(그 수준 방어는 OS 키체인 연동이 필요 — 향후 과제).

import crypto from "node:crypto";
import fs from "node:fs";
import { sessionPath } from "./data-path";


const ALGO = "aes-256-gcm";

export interface NaverCredentials {
  id: string;
  password: string;
}

interface StoredCredential {
  id: string;
  iv: string; // base64
  authTag: string; // base64
  ciphertext: string; // base64
}

// 32바이트 키를 얻는다. 우선순위: env(NAVER_CREDENTIAL_KEY base64/hex) > 키 파일 > 신규 생성.
function loadOrCreateKey(): Buffer {
  const envKey = process.env.NAVER_CREDENTIAL_KEY;
  if (envKey) {
    const buf = decodeKey(envKey);
    if (buf.length === 32) return buf;
    throw new Error("NAVER_CREDENTIAL_KEY는 32바이트(base64 또는 hex)여야 합니다.");
  }
  if (fs.existsSync(sessionPath("credential.key"))) {
    const buf = decodeKey(fs.readFileSync(sessionPath("credential.key"), "utf8").trim());
    if (buf.length === 32) return buf;
    // 손상된 키 — 새로 만들면 기존 enc는 복호화 불가가 되므로 명시적으로 막는다.
    throw new Error(`키 파일이 손상됐습니다: ${sessionPath("credential.key")}. 삭제 후 자격증명을 다시 저장하세요.`);
  }
  fs.mkdirSync(sessionPath(), { recursive: true });
  const key = crypto.randomBytes(32);
  // 키 파일은 소유자만 읽기(0600)로 제한.
  fs.writeFileSync(sessionPath("credential.key"), key.toString("base64"), { mode: 0o600 });
  return key;
}

function decodeKey(value: string): Buffer {
  // hex(64자)면 hex, 아니면 base64로 해석.
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  return Buffer.from(value, "base64");
}

// 자격증명 저장(암호화). 비밀번호는 즉시 암호화되어 평문은 디스크에 닿지 않는다.
export function setCredentials(creds: NaverCredentials): void {
  const id = creds.id.trim();
  const password = creds.password;
  if (!id || !password) throw new Error("아이디와 비밀번호가 모두 필요합니다.");

  const key = loadOrCreateKey();
  const iv = crypto.randomBytes(12); // GCM 권장 12바이트
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const stored: StoredCredential = {
    id,
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
  fs.mkdirSync(sessionPath(), { recursive: true });
  fs.writeFileSync(sessionPath("credential.enc"), JSON.stringify(stored), { mode: 0o600 });
}

// 저장된 자격증명을 복호화해 반환. 없으면 null. (자동 로그인 엔진만 호출 — API 응답에 절대 X)
export function getCredentials(): NaverCredentials | null {
  if (!fs.existsSync(sessionPath("credential.enc"))) return null;
  let stored: StoredCredential;
  try {
    stored = JSON.parse(fs.readFileSync(sessionPath("credential.enc"), "utf8")) as StoredCredential;
  } catch {
    return null;
  }
  try {
    const key = loadOrCreateKey();
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(stored.iv, "base64"));
    decipher.setAuthTag(Buffer.from(stored.authTag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(stored.ciphertext, "base64")),
      decipher.final(),
    ]);
    return { id: stored.id, password: plain.toString("utf8") };
  } catch {
    // 키 불일치/변조 — 복호화 실패. 평문 노출 없이 null.
    return null;
  }
}

// 저장 여부 + 아이디만 반환(비밀번호는 절대 노출하지 않음). API/UI 표시용.
export function getCredentialStatus(): { saved: boolean; id: string | null } {
  if (!fs.existsSync(sessionPath("credential.enc"))) return { saved: false, id: null };
  try {
    const stored = JSON.parse(fs.readFileSync(sessionPath("credential.enc"), "utf8")) as StoredCredential;
    return { saved: true, id: stored.id ?? null };
  } catch {
    return { saved: false, id: null };
  }
}

export function clearCredentials(): void {
  if (fs.existsSync(sessionPath("credential.enc"))) fs.rmSync(sessionPath("credential.enc"));
}

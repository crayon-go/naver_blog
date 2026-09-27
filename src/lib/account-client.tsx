"use client";

// 대시보드 클라이언트의 계정 도우미(2026-09-27).
//
// 화면은 /<계정 key>/... 아래에 있다. API 호출은 apiFetch/apiUrl이 URL 첫 세그먼트의 계정을
// ?account=로 붙인다(account-route.ts가 받는다). 호출 시점의 주소를 읽으므로 컴포넌트 밖의
// 훅·SSE 코드에서도 그대로 쓸 수 있다. 계정 전환은 전체 페이지 이동(<a>)이라 이전 계정의
// 폴링·스트림이 새 계정 주소로 넘어가 섞일 일이 없다.

import { createContext, useContext } from "react";

export interface ClientAccount {
  key: string;
  label: string;
  isDefault: boolean;
}

const AccountContext = createContext<ClientAccount | null>(null);

export function AccountProvider({ account, children }: { account: ClientAccount; children: React.ReactNode }) {
  return <AccountContext.Provider value={account}>{children}</AccountContext.Provider>;
}

export function useAccount(): ClientAccount {
  const account = useContext(AccountContext);
  if (!account) throw new Error("AccountProvider 밖에서 useAccount를 호출했습니다.");
  return account;
}

/** 계정 화면 경로. accountHref(account, "/neighbors") → "/<key>/neighbors" */
export function accountHref(account: ClientAccount, path = ""): string {
  return `/${encodeURIComponent(account.key)}${path}`;
}

/** localStorage 키. 기본 계정은 예전 키를 그대로 써서 저장된 설정을 잃지 않는다. */
export function accountStorageKey(account: ClientAccount, key: string): string {
  return account.isDefault ? key : `acct:${account.key}:${key}`;
}

function accountFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const segment = window.location.pathname.split("/")[1];
  return segment && segment !== "api" ? decodeURIComponent(segment) : null;
}

/** /api/... 경로에 지금 화면의 계정을 붙인다. 이미 account가 있으면 그대로 둔다. */
export function apiUrl(path: string): string {
  const key = accountFromLocation();
  if (!key || !path.startsWith("/api/")) return path;
  const url = new URL(path, window.location.origin);
  if (!url.searchParams.has("account")) url.searchParams.set("account", key);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(apiUrl(path), init);
}

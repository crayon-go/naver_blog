"use client";

import { useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import type { AccountSummary } from "@/lib/account-registry";

// 계정 전환 탭 — 계정마다 인스턴스(포트)가 따로라, 탭은 다른 포트의 같은 화면으로 가는 링크다.
// 계정이 하나면(레지스트리 없음) 아무것도 그리지 않는다. 색은 계정 순서로 고정해 지금 어느
// 블로그를 만지는지 한눈에 보이게 한다 — 두 대시보드를 탭으로 오가다 엉뚱한 계정에서
// 발행·자동실행을 누르는 실수를 막는 게 이 줄의 주목적이다.
const ACCENTS = [
  "bg-emerald-600 text-white dark:bg-emerald-500 dark:text-zinc-950",
  "bg-violet-600 text-white dark:bg-violet-500 dark:text-zinc-950",
  "bg-amber-600 text-white dark:bg-amber-500 dark:text-zinc-950",
];

const noopSubscribe = () => () => {};

export default function AccountTabs({ accounts }: { accounts: AccountSummary[] }) {
  // 서버는 사용자가 어떤 호스트로 접속했는지 모른다 — 호스트는 브라우저에서 읽고, 경로는 누르는
  // 순간 다시 채운다(클라이언트 라우팅으로 화면이 바뀌어도 상대 계정의 같은 화면으로 건너가게).
  const hostname = useSyncExternalStore(noopSubscribe, () => window.location.hostname, () => "localhost");
  if (accounts.length < 2) return null;
  const hrefFor = (port: number) => `http://${hostname}:${port}/`;
  const retarget = (event: React.SyntheticEvent<HTMLAnchorElement>, port: number) => {
    const { protocol, hostname: host, pathname, search } = window.location;
    event.currentTarget.href = `${protocol}//${host}:${port}${pathname}${search}`;
  };

  return (
    <nav aria-label="블로그 계정" className="border-b border-zinc-200 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="mx-auto flex max-w-7xl items-center gap-1.5 px-6 py-1.5">
        <span className="mr-1 text-xs font-semibold text-zinc-500">계정</span>
        {accounts.map((account, index) =>
          account.current ? (
            <span
              key={account.key}
              aria-current="page"
              className={cn("rounded-md px-3 py-1 text-xs font-semibold", ACCENTS[index % ACCENTS.length])}
            >
              {account.label}
            </span>
          ) : (
            <a
              key={account.key}
              href={hrefFor(account.port)}
              onPointerDown={(event) => retarget(event, account.port)}
              onFocus={(event) => retarget(event, account.port)}
              title={`${account.label} 대시보드(포트 ${account.port})로 이동합니다. 그 계정 서버가 켜져 있어야 열립니다.`}
              className="rounded-md px-3 py-1 text-xs font-medium text-zinc-600 hover:bg-white hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              {account.label}
            </a>
          )
        )}
      </div>
    </nav>
  );
}

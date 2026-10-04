"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";

export default function ErrorPage({
  error,
  retry,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  retry?: () => void;
  // The running 16.2 server uses this prop until the final dependency install/restart.
  unstable_retry?: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  // 오류가 난 계정의 홈으로 돌려보낸다 — "/"는 기본 계정 화면이라 다른 계정에서 오류가 나면 계정이 바뀐다.
  const segment = usePathname()?.split("/")[1];
  const homeHref = segment && segment !== "api" ? `/${segment}` : "/";

  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center p-6">
      <div className="w-full rounded-2xl border border-red-200 bg-white p-6 shadow-sm dark:border-red-900 dark:bg-zinc-900" role="alert">
        <p className="text-xs font-bold uppercase tracking-widest text-red-600 dark:text-red-400">화면 오류</p>
        <h1 className="mt-2 text-2xl font-black">화면을 표시하지 못했습니다</h1>
        <p className="mt-3 text-sm text-zinc-600 dark:text-zinc-300">일시적인 오류일 수 있습니다. 다시 시도하거나 홈으로 이동해주세요.</p>
        {error.digest && <p className="mt-2 font-mono text-[12px] text-zinc-400">오류 ID: {error.digest}</p>}
        <div className="mt-6 flex gap-2">
          <button type="button" onClick={retry ?? unstable_retry} className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">다시 시도</button>
          <Link href={homeHref} className="rounded-lg border border-zinc-300 px-4 py-2 text-sm font-semibold dark:border-zinc-700">홈으로</Link>
        </div>
      </div>
    </main>
  );
}

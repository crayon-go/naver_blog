"use client";

import { useEffect } from "react";
import "./globals.css";

export default function GlobalError({
  error,
  retry,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  retry?: () => void;
  // Keep the existing server's error page working during the dependency rollout.
  unstable_retry?: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="ko">
      <body className="bg-zinc-50 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50">
        <main className="mx-auto flex min-h-screen max-w-xl items-center p-6">
          <div className="w-full rounded-2xl border border-red-200 bg-white p-6 shadow-sm dark:border-red-900 dark:bg-zinc-900" role="alert">
            <p className="text-xs font-bold uppercase tracking-widest text-red-600 dark:text-red-400">애플리케이션 오류</p>
            <h1 className="mt-2 text-2xl font-black">스튜디오를 불러오지 못했습니다</h1>
            <p className="mt-3 text-sm text-zinc-600 dark:text-zinc-300">다시 시도해도 계속되면 개발 서버를 재시작해주세요.</p>
            <button type="button" onClick={retry ?? unstable_retry} className="mt-6 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">다시 시도</button>
          </div>
        </main>
      </body>
    </html>
  );
}

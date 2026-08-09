export default function Loading() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-7xl items-center justify-center p-6" role="status" aria-live="polite">
      <div className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <div className="h-3 w-24 animate-pulse rounded bg-zinc-200 dark:bg-zinc-700" />
        <div className="mt-4 h-8 w-3/4 animate-pulse rounded bg-zinc-100 dark:bg-zinc-800" />
        <div className="mt-3 h-3 w-full animate-pulse rounded bg-zinc-100 dark:bg-zinc-800" />
        <span className="sr-only">화면을 불러오는 중입니다.</span>
      </div>
    </main>
  );
}

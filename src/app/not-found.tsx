import Link from "next/link";

export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-xl items-center p-6">
      <div className="w-full rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
        <p className="text-xs font-bold uppercase tracking-widest text-zinc-400">404</p>
        <h1 className="mt-2 text-2xl font-black">요청한 화면을 찾을 수 없습니다</h1>
        <p className="mt-3 text-sm text-zinc-600 dark:text-zinc-300">주소가 변경됐거나 삭제된 항목일 수 있습니다.</p>
        <Link href="/" className="mt-6 inline-flex rounded-lg bg-zinc-900 px-4 py-2 text-sm font-semibold text-white dark:bg-zinc-100 dark:text-zinc-900">홈으로 이동</Link>
      </div>
    </main>
  );
}

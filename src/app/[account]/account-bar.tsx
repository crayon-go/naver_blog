"use client";

import { useState } from "react";
import { Plus, Settings2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { accountHref, useAccount } from "@/lib/account-client";
import { ImageModeToggle } from "../image-mode-toggle";
import { CoupangButton, CoupangPanel, useCoupangStatus } from "../coupang-login-control";

export interface AccountBarItem {
  key: string;
  label: string;
  isDefault: boolean;
  blogId: string | null;
  blogName: string | null;
  greeting: string | null;
}

// 블로그 계정 전환 줄. 색은 계정 순서로 고정해 지금 어느 블로그를 만지는지 한눈에 보이게 한다 —
// 엉뚱한 계정에서 발행·자동실행을 누르는 실수를 막는 게 이 줄의 주목적이다.
// 전환은 전체 페이지 이동(<a>)이다. 클라이언트 라우팅으로 넘기면 이전 계정 화면의 폴링·SSE가
// 새 주소의 계정으로 요청을 보내 두 계정 상태가 한 화면에 섞일 수 있다.
const ACCENTS = [
  "bg-emerald-600 text-white dark:bg-emerald-500 dark:text-zinc-950",
  "bg-violet-600 text-white dark:bg-violet-500 dark:text-zinc-950",
  "bg-amber-600 text-white dark:bg-amber-500 dark:text-zinc-950",
  "bg-sky-600 text-white dark:bg-sky-500 dark:text-zinc-950",
];

const INPUT =
  "h-8 rounded-md border border-zinc-300 bg-white px-2 text-xs dark:border-zinc-700 dark:bg-zinc-900";

type Panel = "add" | "edit" | "coupang" | null;

export default function AccountBar({ accounts }: { accounts: AccountBarItem[] }) {
  const current = useAccount();
  const [panel, setPanel] = useState<Panel>(null);
  const currentItem = accounts.find((account) => account.key === current.key);
  const coupang = useCoupangStatus();

  return (
    <nav aria-label="블로그 계정" className="border-b border-zinc-200 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-1 px-3 py-1.5 sm:gap-1.5 sm:px-6">
        <span className="mr-1 hidden text-xs font-semibold text-zinc-500 sm:inline">블로그</span>
        {accounts.map((account, index) =>
          account.key === current.key ? (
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
              href={accountHref(account)}
              className="rounded-md px-3 py-1 text-xs font-medium text-zinc-600 hover:bg-white hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              {account.label}
            </a>
          )
        )}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1 whitespace-nowrap">
          <ImageModeToggle />
          <CoupangButton
            status={coupang.status}
            open={panel === "coupang"}
            onToggle={() => setPanel(panel === "coupang" ? null : "coupang")}
          />
          {currentItem && !currentItem.isDefault && (
            <button
              type="button"
              onClick={() => setPanel(panel === "edit" ? null : "edit")}
              aria-expanded={panel === "edit"}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-zinc-600 hover:bg-white dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <Settings2 className="h-3.5 w-3.5" /> 계정 정보
            </button>
          )}
          <button
            type="button"
            onClick={() => setPanel(panel === "add" ? null : "add")}
            aria-expanded={panel === "add"}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-zinc-600 hover:bg-white dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            <Plus className="h-3.5 w-3.5" /> 블로그 추가
          </button>
        </div>
      </div>
      {panel === "add" && <AccountForm mode="add" onDone={() => setPanel(null)} />}
      {panel === "edit" && currentItem && <AccountForm mode="edit" initial={currentItem} onDone={() => setPanel(null)} />}
      {panel === "coupang" && coupang.status && (
        <CoupangPanel status={coupang.status} onChange={() => void coupang.refresh()} onDone={() => setPanel(null)} />
      )}
    </nav>
  );
}

function AccountForm({
  mode,
  initial,
  onDone,
}: {
  mode: "add" | "edit";
  initial?: AccountBarItem;
  onDone: () => void;
}) {
  const [blogId, setBlogId] = useState(initial?.blogId ?? "");
  const [label, setLabel] = useState(initial?.label ?? "");
  const [blogName, setBlogName] = useState(initial?.blogName ?? "");
  const [greeting, setGreeting] = useState(initial?.greeting ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/accounts", {
        method: mode === "add" ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          mode === "add" ? { blogId, label, blogName, greeting } : { key: initial!.key, label, blogName, greeting }
        ),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; account?: { key: string } };
      if (!res.ok || !data.account) throw new Error(data.error ?? `저장 실패: HTTP ${res.status}`);
      // 새 계정 화면으로(추가) 또는 이름이 바뀐 탭을 다시 그리려고(수정) 전체 이동한다 — 계정 전환은
      // 클라이언트 라우팅이면 안 된다(위 ACCENTS 주석).
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- 계정 전환은 전체 페이지 이동이어야 한다.
      window.location.assign(`/${encodeURIComponent(data.account.key)}`);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className="mx-auto flex max-w-7xl flex-wrap items-end gap-2 border-t border-zinc-200 px-6 py-2 dark:border-zinc-800"
    >
      {mode === "add" && (
        <label className="flex flex-col gap-0.5 text-[12px] text-zinc-500">
          블로그 ID (blog.naver.com/<b>여기</b>)
          <input
            required
            value={blogId}
            onChange={(event) => setBlogId(event.target.value)}
            pattern="[a-zA-Z0-9_\-]{2,32}"
            placeholder="my_blog"
            className={cn(INPUT, "w-36")}
          />
        </label>
      )}
      <label className="flex flex-col gap-0.5 text-[12px] text-zinc-500">
        탭 이름
        <input value={label} onChange={(event) => setLabel(event.target.value)} maxLength={40} className={cn(INPUT, "w-32")} />
      </label>
      <label className="flex flex-col gap-0.5 text-[12px] text-zinc-500">
        필명(글 서명)
        <input
          value={blogName}
          onChange={(event) => setBlogName(event.target.value)}
          maxLength={40}
          placeholder="미정이면 비워두기"
          className={cn(INPUT, "w-36")}
        />
      </label>
      <label className="flex min-w-60 flex-1 flex-col gap-0.5 text-[12px] text-zinc-500">
        인사말
        <input
          value={greeting}
          onChange={(event) => setGreeting(event.target.value)}
          maxLength={300}
          placeholder="비워두면 기본 인사말"
          className={INPUT}
        />
      </label>
      <button
        type="submit"
        disabled={saving}
        className="h-8 rounded-md bg-zinc-900 px-3 text-xs font-semibold text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {saving ? "저장 중…" : mode === "add" ? "추가" : "저장"}
      </button>
      <button type="button" onClick={onDone} className="h-8 rounded-md px-2 text-xs text-zinc-500 hover:text-zinc-900">
        닫기
      </button>
      {error && <p className="basis-full text-xs text-red-600 dark:text-red-400">{error}</p>}
    </form>
  );
}

"use client";

import { useState } from "react";
import { CalendarDays, ChevronDown, RefreshCw } from "lucide-react";
import { apiFetch, useAccount } from "@/lib/account-client";
import type { ReaderBoard } from "@/lib/reader-metrics";
import { useUiPoll } from "../use-ui-poll";
import styles from "./reader-board.module.css";

const number = (n: number) => n.toLocaleString("ko-KR");
type Blog = ReaderBoard["blogs"][number];

function Schedule({ blog }: { blog: Blog }) {
  const data = blog.data;
  if (!data) return <span role="alert">조회 실패</span>;
  const { slots, rest, confirmed, goal, alerts } = data;
  return <details className={styles.schedule}>
    <summary>
      <span className={styles.slots} aria-hidden="true">
        {slots.map((s,i) => <i key={i} data-state={s.status} data-issue={s.issue === 1} />)}
        {Array.from({ length: Math.max(0, goal - slots.length) }, (_,i) => <i key={"empty" + i} />)}
      </span>
      <span>{rest && !slots.length ? "휴무" : confirmed + " / " + goal + "건"}
        {alerts > 0 && <strong className={styles.warn}> 확인 {alerts}</strong>}</span>
      <ChevronDown size={14}/>
    </summary>
    <ul>
      {!slots.length && <li>{rest ? "오늘은 발행 휴무일입니다." : "아직 예약이 없습니다."}</li>}
      {slots.map((s,i) => <li key={i}>
        <b>{s.time} · {s.issue ? "이슈" : "일반"} · {{
          submitted: "등록 확인", submitted_unverified: "확인 필요", failed: "실패",
          pending: "미등록", processing: "처리 중",
        }[s.status]}</b> {s.title}
      </li>)}
    </ul>
  </details>;
}

function BlogLine({ blog }: { blog: Blog }) {
  const account = useAccount();
  const data = blog.data;
  if (!data) return <div className={styles.line}>{blog.label} · 데이터를 읽지 못했습니다.</div>;
  return <div className={styles.line} data-active={blog.key === account.key}>
    <div className={styles.identity}>
      {blog.key === account.key ? <strong>{blog.label}</strong> : <a href={"/" + encodeURIComponent(blog.key)}>{blog.label}</a>}
      <small>{blog.desk}</small>
    </div>
    <Schedule blog={blog} />
    <div><small className={styles.mobile}>다음 예약</small>{data.next ?? "없음"}</div>
    <div><small className={styles.mobile}>최근 7일 발행</small>{number(data.published)}건</div>
  </div>;
}

export function ReaderPanel() {
  const [board, setBoard] = useState<ReaderBoard | null>(null);
  const [failed, setFailed] = useState(false);
  const refresh = useUiPoll(async life => {
    try {
      const res = await apiFetch("/api/readers", { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!life.aborted) { setBoard(data); setFailed(false); }
    } catch { if (!life.aborted) setFailed(true); }
  }, 180000);
  return <section className={styles.panel} aria-label="전체 블로그 발행 현황">
    <div className={styles.top}>
      <h2><CalendarDays size={22}/> 블로그별 발행 현황</h2>
      <button type="button" aria-label="발행 현황 새로고침" onClick={refresh}><RefreshCw size={15}/> 새로고침</button>
    </div>
    {failed && <p role="alert" className={styles.warn}>최신 데이터를 가져오지 못했습니다. 새로고침을 눌러 주세요.</p>}
    {!board && !failed && <p role="status">블로그별 일정을 불러오는 중…</p>}
    {board && <>
      <div className={styles.head}><span>블로그 · 편집 방향</span><span>오늘 예약 등록 · {board.today.slice(5)}</span>
        <span>다음 예약</span><span>최근 7일 발행</span></div>
      {board.blogs.map(blog => <BlogLine blog={blog} key={blog.key}/>)}
      <div className={styles.notes}>
        <span><i/> 일반 <i/> 이슈 <i/> 미등록·빈자리</span>
        <span>한국 시간 기준 · 최근 7일 발행은 어제까지의 스튜디오 기록입니다.</span>
      </div>
      {board.audit && <details className={styles.audit}>
        <summary>현재 블로그 · 최근 7일 초안 {board.audit.count}편 점검</summary>
        <p>오늘 포함 · 평균 제목 {board.audit.title}자 · 본문 {number(board.audit.body)}자(공백 제외) · 관용적 도입 {board.audit.intros}편 · 근거 기사 0건 {board.audit.noNews}편 · 형식·표현 재검토 {board.audit.flagged}편</p>
        <p>참고 글만 있는 초안도 기사 0건에 포함합니다. 형식·표현은 직접 체험 문구, 과장된 제목, 분량 부족 등을 규칙으로 검사합니다.</p>
      </details>}
    </>}
  </section>;
}

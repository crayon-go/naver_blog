"use client";

import { accountHref, apiFetch, useAccount } from "@/lib/account-client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Heart,
  MessageSquareText,
  RefreshCw,
  Search,
  UserMinus,
  UserPlus,
} from "lucide-react";
import {
  AutoRunSettings,
  type AutomationRunEntry,
  CheckboxField,
  Label,
  LogViewer,
  NumberField,
  Panel,
  ProgressBoard,
  RunButton,
  SelectedKeywordBadge,
  TemplateListEditor,
  statusLabel,
} from "./components";
import { useAutomation, usePersistedState } from "./use-automation";
import { createSettingsRequestGuard, mergeSettingsDraft, settingsEqual } from "../../settings-request";
import { SCHEDULE_KINDS, scheduleValues, validSchedule, type ScheduleInfo, type ScheduleKind } from "./schedule-settings";
import {
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  DEFAULT_LIKE_INTERVAL_SECONDS,
  INTERVAL_JITTER_MS,
  intervalRangeLabel,
  targetRangeLabel,
} from "@/lib/automation-interval";

const DEFAULT_KEYWORDS = [
  "중년 건강",
  "생활건강 정보",
  "관절 건강",
  "갱년기 건강",
  "건강한 식단",
  "리빙 정보",
];

// 새로고침 시 제외할 최근 키워드 수 — 12개씩 3회분. 풀(~300개)에 비해 작아 고갈되지 않는다.
const KEYWORD_HISTORY_LIMIT = 36;

const DEFAULT_GROUPS = ["그룹1"];

const DEFAULT_NEIGHBOR_MESSAGES = [
  `블로그에 좋은 정보가 많아
읽다 보니 시간 가는 줄 몰랐어요!
저는 소소한 일상을 기록 중이예요.
서로이웃으로 자주 소통하고 싶습니다. :)`,
  `우연히 들렀다가 글이 좋아서
한참 읽고 갑니다.
저도 생활 정보를 기록하는 블로거예요.
서로이웃하며 소통하고 싶어요!`,
  `유익한 글 잘 보고 있습니다.
비슷한 관심사를 가진 것 같아 반가워요.
서로이웃 맺고 자주 왕래하면 좋겠습니다 :)`,
  `글 하나 보려고 들어왔다가
여러 편을 내리 읽고 갑니다.
따뜻한 글이 많아 마음이 편해지네요.
서로이웃으로 오래 소통하고 싶습니다.`,
  `검색하다 우연히 닿았는데
정성 들여 쓰신 글이라 반가웠어요.
저도 일상을 조금씩 남기는 사람입니다.
서로이웃 맺고 지내면 좋겠어요.`,
  `읽다 보니 관심사가 겹치는 것 같아
인사드리고 싶었습니다.
꾸준히 글 남기시는 모습이 보기 좋네요.
서로이웃하며 자주 뵙고 싶어요.`,
  `오늘 우연히 들렀는데
글마다 정성이 느껴집니다.
저도 소소한 기록을 이어가는 중이라
서로이웃으로 인연 맺고 싶습니다.`,
  `차분하게 정리된 글이 마음에 들어
한참 머물다 갑니다.
비슷한 이야기를 담는 블로거예요.
서로이웃하며 소통하면 좋겠습니다.`,
  `글 분위기가 편안해서
자주 들여다볼 것 같아요.
저도 일상 기록을 이어가는 중입니다.
서로이웃으로 반갑게 지내고 싶어요.`,
  `글을 읽다 보니 시간 가는 줄 몰랐네요.
관심 있던 주제라 더 반가웠습니다.
저도 생활 속 이야기를 기록하고 있어요.
서로이웃 맺고 자주 왕래하고 싶습니다.`,
];

// 어뷰징 문구 검열(isSafeCommentText / analyzeTemplateRisk)을 전부 통과하도록 정리한 기본 댓글.
// 배제 기준: 상호반응 요구("반사"·"맞팔"), 자기 블로그 유도("제 블로그 놀러오세요"),
// 공감/구독 유도, 이모지 과다, 12자 미만·너무 일반적인 한 줄. 실제 글 어디에나 자연스럽게 붙는 톤.
const DEFAULT_COMMENT_TEMPLATES = [
  "글 읽는 내내 마음이 따뜻해졌어요. 이렇게 정성껏 담아주셔서 고맙습니다.",
  "오다가다 들렀는데 좋은 글 덕분에 기분이 환해졌어요. 감사합니다.",
  "찾던 내용이라 얼마나 반가웠는지 몰라요. 자세히 알려주셔서 정말 고맙습니다.",
  "평소 궁금했던 이야기라 눈이 반짝했어요. 쉽게 풀어주셔서 쏙쏙 들어옵니다.",
  "찬찬히 읽다 보니 마음이 편안해지네요. 좋은 글 나눠주셔서 감사해요.",
  "내용이 어찌나 알찬지 메모하며 읽었어요. 이런 글 만나면 참 반갑습니다.",
  "바로 써먹을 수 있는 정보라 얼른 저장해뒀어요. 알려주셔서 고맙습니다.",
  "사진 하나하나에 정성이 느껴져서 보는 내내 흐뭇했어요. 잘 보고 갑니다.",
  "놓칠 뻔한 부분을 콕 짚어주셔서 얼마나 도움이 됐는지 몰라요. 고맙습니다.",
  "필요한 얘기만 쏙쏙 담아주셔서 읽기 참 좋았어요. 다음 글도 기다릴게요.",
  "차분하게 정리된 글이라 읽는 내내 마음이 놓였어요. 잘 읽고 갑니다.",
  "어려울까 걱정했는데 어찌나 쉽게 설명해주셨는지, 덕분에 잘 배웠어요.",
  "직접 겪으신 이야기라 그런지 더 마음에 와닿았어요. 소중한 글 고맙습니다.",
  "이런 정보 만나기 쉽지 않은데 정리해주셔서 어찌나 고마운지요. 잘 봤습니다.",
  "읽다 보니 궁금증이 사르르 풀렸어요. 앞으로도 좋은 글 기대할게요.",
  "자세한 설명 덕분에 머릿속이 환해졌어요. 오늘 하루도 행복하게 보내세요.",
  "필요한 내용이 한눈에 들어와서 얼마나 편했는지요. 정리해주셔서 고맙습니다.",
  "읽으면서 참 많은 걸 얻어갑니다. 늘 건강하고 좋은 일만 가득하시길 바라요.",
  "생각보다 알차서 나도 모르게 감탄했어요. 좋은 이야기 들려주셔서 고맙습니다.",
  "천천히 곱씹으며 잘 배웠어요. 이렇게 따뜻한 글 자주 만나고 싶습니다.",
  "설명이 어찌나 친절한지 초보인 저도 술술 따라갔어요. 정말 고맙습니다.",
  "경험에서 우러난 조언이라 마음이 든든해졌어요. 잘 새겨두겠습니다.",
  "실용적인 내용이 가득해서 바로 도움이 됐어요. 나눠주셔서 감사해요.",
  "늘 헷갈리던 부분이 이 글로 말끔해졌어요. 정성껏 써주셔서 고맙습니다.",
  "한 글자 한 글자 꼼꼼함이 느껴져요. 덕분에 기분 좋게 배우고 갑니다.",
  "읽는 내내 고개를 끄덕끄덕했어요. 이렇게 좋은 이야기 들려주셔서 고맙습니다.",
  "두고두고 다시 보려고 살포시 저장해뒀어요. 좋은 정보 정말 고맙습니다.",
  "어찌나 재미있는지 시간 가는 줄도 몰랐네요. 즐겁게 잘 읽고 갑니다.",
  "막막하던 참이었는데 이 글이 큰 힘이 됐어요. 진심으로 감사드립니다.",
  "정성 가득한 글 덕분에 마음까지 포근해졌어요. 오늘도 좋은 하루 보내세요.",
];

interface NeighborStatus {
  todayRequested: number;
  dailyLimit: number;
  runningKind: string | null;
  runningLabel: string | null;
  keywordStats: { keyword: string; requested: number; accepted: number }[];
  activitySummary?: {
    requests7d: number;
    accepted7d: number;
    likes7d: number;
    searchLikes7d: number;
    feedLikes7d: number;
    comments7d: number;
    searchComments7d: number;
    neighborComments7d: number;
    failedComments7d: number;
    skippedComments7d: number;
    recentSkips: { source: string; message: string; count: number }[];
  };
  commentRotation?: {
    roster: number;
    rosterTotal: number | null;
    rosterFetchedAt: string | null;
    neverVisited: number;
    visited30d: number;
    oldestVisitAt: string | null;
  };
}

// 화면의 '댓글 대상 전략' 한 값을 API 파라미터 두 개로 풀어준다.
// rotation은 명부 전체를 순회하므로 목록 정렬(sortType)이 의미 없다.
function commentStrategyParams(strategy: "rotation" | "updated" | "added") {
  return {
    targetOrder: strategy === "rotation" ? "rotation" : "list",
    sortType: strategy === "added" ? "added" : "updated",
  };
}

type NeighborTab = "overview" | "request" | "like" | "comment" | "roadmap";

const NEIGHBOR_TABS: { key: NeighborTab; label: string; description: string }[] = [
  { key: "overview", label: "개요", description: "키워드와 오늘 상태" },
  { key: "request", label: "신청", description: "서로이웃 신청" },
  { key: "like", label: "하트", description: "이웃/검색 하트" },
  { key: "comment", label: "댓글", description: "이웃/검색 댓글" },
  { key: "roadmap", label: "로드맵", description: "준비 중 기능" },
];

export default function NeighborsPage() {
  const account = useAccount();
  const [activeTab, setActiveTab] = useState<NeighborTab>("overview");
  // ── 페이지 공용 검색 키워드 — 신청·검색 하트·검색 댓글 패널이 모두 이 선택값을 참조 ──
  const [keywords, setKeywords] = usePersistedState<string[]>("neighbors.keywords", DEFAULT_KEYWORDS);
  const [selectedKeyword, setSelectedKeyword] = usePersistedState("neighbors.selectedKeyword", DEFAULT_KEYWORDS[0]);
  // 직전 몇 번의 새로고침 결과 — 현재 표시분만 빼면 A→B→A로 되돌아오는 일이 생겨 함께 제외한다.
  const [keywordHistory, setKeywordHistory] = usePersistedState<string[]>("neighbors.keywordHistory", []);
  const [keywordsRefreshing, setKeywordsRefreshing] = useState(false);
  const [keywordsNotice, setKeywordsNotice] = useState<string | null>(null);

  // ── 설정값 (localStorage 영속화) ──
  const [groups, setGroups] = usePersistedState<string[]>("neighbors.groups", DEFAULT_GROUPS);
  const [selectedGroup, setSelectedGroup] = usePersistedState("neighbors.selectedGroup", DEFAULT_GROUPS[0]);
  const [newGroup, setNewGroup] = useState("");
  const [requestCount, setRequestCount] = usePersistedState("neighbors.requestCount.v2", 30);
  const [requestInterval, setRequestInterval] = usePersistedState("neighbors.requestInterval.v2", 60);
  const [cancelCount, setCancelCount] = usePersistedState("neighbors.cancelCount", 20);
  const [requestMessages, setRequestMessages] = usePersistedState<string[]>(
    "neighbors.requestMessages",
    DEFAULT_NEIGHBOR_MESSAGES
  );
  const [requestHeaded, setRequestHeaded] = usePersistedState("neighbors.requestHeaded", false);
  const [commentVisitCount, setCommentVisitCount] = usePersistedState("neighbors.commentVisitCount", 20);
  // 하트·댓글 간격(초). 저장값에 랜덤 지터가 더 붙는다(하트 +0~3초, 댓글 +0~5초).
  const [commentInterval, setCommentInterval] = usePersistedState(
    "neighbors.commentInterval",
    DEFAULT_COMMENT_INTERVAL_SECONDS
  );
  const [commentTemplates, setCommentTemplates] = usePersistedState<string[]>(
    "neighbors.commentTemplates",
    DEFAULT_COMMENT_TEMPLATES
  );
  // 기본값을 '전체 순회'로 바꾸면서 키를 v2로 올렸다 — 종전 키에 남은 "updated"가
  // 계속 이기면 이웃 절반이 평생 댓글을 못 받는 문제가 그대로 남는다(2026-08-25).
  const [commentStrategy, setCommentStrategy] = usePersistedState<"rotation" | "updated" | "added">(
    "neighbors.commentStrategy.v2",
    "rotation"
  );
  // 순회 예산 중 신규 이웃(최근 이웃이 된 미방문) 몫. 신청 자동화가 하루 70~80건,
  // 수락률 26% = 신규 21명/일이라 100%면 오래된 미방문이 영구 대기한다(2026-08-26).
  const [commentFreshShare, setCommentFreshShare] = usePersistedState("neighbors.commentFreshShare", 30);
  // 아래 두 키는 v3로 올려 저장값을 한 번 버린다. 2026-07-10~07-31 동안 localStorage에
  // commentVisitAll=true / commentAi=false가 박혀 있어, 기본값이 안전하게 바뀌어도
  // 브라우저에 남은 값이 계속 이겼다(7/31 어뷰징 경고의 배경).
  const [commentVisitAll, setCommentVisitAll] = usePersistedState("neighbors.commentVisitAll.v3", false);
  const [commentHeaded, setCommentHeaded] = usePersistedState("neighbors.commentHeaded", false);
  const [commentAi, setCommentAi] = usePersistedState("neighbors.commentAi.v3", true);
  const [likeTargetCount, setLikeTargetCount] = usePersistedState("neighbors.likeTargetCount", 20);
  const [likeInterval, setLikeInterval] = usePersistedState("neighbors.likeInterval", DEFAULT_LIKE_INTERVAL_SECONDS);
  const [likeHeaded, setLikeHeaded] = usePersistedState("neighbors.likeHeaded", false);
  const [searchLikeTargetCount, setSearchLikeTargetCount] = usePersistedState("neighbors.searchLikeTargetCount", 20);
  const [searchLikeInterval, setSearchLikeInterval] = usePersistedState(
    "neighbors.searchLikeInterval",
    DEFAULT_LIKE_INTERVAL_SECONDS
  );
  const [searchLikeHeaded, setSearchLikeHeaded] = usePersistedState("neighbors.searchLikeHeaded", false);
  const [searchCommentVisitCount, setSearchCommentVisitCount] = usePersistedState("neighbors.searchCommentVisitCount.v2", 5);
  const [searchCommentInterval, setSearchCommentInterval] = usePersistedState(
    "neighbors.searchCommentInterval",
    DEFAULT_COMMENT_INTERVAL_SECONDS
  );
  const [searchCommentHeaded, setSearchCommentHeaded] = usePersistedState("neighbors.searchCommentHeaded", false);
  const [searchCommentAi, setSearchCommentAi] = usePersistedState("neighbors.searchCommentAi.v3", true);

  // ── 서버 상태 (오늘 신청 누적·실행 중 자동화·수락률) ──
  const [status, setStatus] = useState<NeighborStatus | null>(null);
  const refreshStatus = useCallback(async () => {
    try {
      const res = await apiFetch("/api/neighbors/status", { cache: "no-store" });
      if (res.ok) setStatus((await res.json()) as NeighborStatus);
    } catch {
      // 상태 조회 실패는 치명적이지 않음
    }
  }, []);
  useEffect(() => {
    const initial = window.setTimeout(refreshStatus, 0);
    const timer = window.setInterval(refreshStatus, 15_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [refreshStatus]);

  // 순회 예산 중 신규 이웃에게 갈 개수. 몫이 0%가 아니면 최소 1개는 배정한다.
  const freshSlots = Math.min(
    commentVisitCount,
    commentFreshShare === 0 ? 0 : Math.max(1, Math.round((commentVisitCount * commentFreshShare) / 100))
  );

  // ── 진행률 상태 ──
  const [requestProgress, setRequestProgress] = useState({ requested: 0, alreadyNeighbor: 0, alreadyPending: 0, skipped: 0, failed: 0 });
  const [likeProgress, setLikeProgress] = useState({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 });
  const [searchLikeProgress, setSearchLikeProgress] = useState({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 });
  const [commentProgress, setCommentProgress] = useState({ commented: 0, noNewPost: 0, skipped: 0, failed: 0 });
  const [searchCommentProgress, setSearchCommentProgress] = useState({ commented: 0, skipped: 0, failed: 0 });

  // ── 자동화 스트림 훅 (5종) ──
  const request = useAutomation({
    endpoint: "/api/neighbors/request",
    onReset: () => setRequestProgress({ requested: 0, alreadyNeighbor: 0, alreadyPending: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setRequestProgress((prev) => ({
          ...prev,
          requested: prev.requested + (s === "requested" ? 1 : 0),
          alreadyNeighbor: prev.alreadyNeighbor + (s === "already-neighbor" ? 1 : 0),
          alreadyPending: prev.alreadyPending + (s === "already-pending" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: (type, data) => {
      if (type === "step") return `단계: ${data.message}`;
      if (type === "candidate") return `후보 ${data.index}: ${data.title}`;
      if (type === "result") return `결과: ${statusLabel(String(data.status))} - ${data.message}`;
      if (type === "error") return `오류: ${data.message}`;
      if (type === "cancelled") return "진행 취소됨";
      if (type === "done") return "작업 완료";
      return null;
    },
  });

  const feedLike = useAutomation({
    endpoint: "/api/neighbors/like",
    onReset: () => setLikeProgress({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setLikeProgress((prev) => ({
          ...prev,
          liked: prev.liked + (s === "liked" ? 1 : 0),
          alreadyLiked: prev.alreadyLiked + (s === "already-liked" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: likeLogFormatter,
  });

  const searchLike = useAutomation({
    endpoint: "/api/neighbors/search-like",
    onReset: () => setSearchLikeProgress({ liked: 0, alreadyLiked: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setSearchLikeProgress((prev) => ({
          ...prev,
          liked: prev.liked + (s === "liked" ? 1 : 0),
          alreadyLiked: prev.alreadyLiked + (s === "already-liked" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: likeLogFormatter,
  });

  const comment = useAutomation({
    endpoint: "/api/neighbors/comment",
    onReset: () => setCommentProgress({ commented: 0, noNewPost: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setCommentProgress((prev) => ({
          ...prev,
          commented: prev.commented + (s === "commented" ? 1 : 0),
          noNewPost: prev.noNewPost + (s === "no-new-post" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: commentLogFormatter,
  });

  const searchComment = useAutomation({
    endpoint: "/api/neighbors/search-comment",
    onReset: () => setSearchCommentProgress({ commented: 0, skipped: 0, failed: 0 }),
    onEvent: (type, data) => {
      if (type === "result") {
        const s = String(data.status);
        setSearchCommentProgress((prev) => ({
          ...prev,
          commented: prev.commented + (s === "commented" ? 1 : 0),
          skipped: prev.skipped + (s === "skipped" ? 1 : 0),
          failed: prev.failed + (s === "failed" ? 1 : 0),
        }));
      }
      if (type === "done" || type === "error" || type === "cancelled") refreshStatus();
    },
    formatLog: commentLogFormatter,
  });

  // 다른 자동화가 실행 중이면 시작 버튼 비활성 (서버 가드의 UI 반영).
  const anyLocalRunning =
    request.running || feedLike.running || searchLike.running || comment.running || searchComment.running;
  const serverRunning = Boolean(status?.runningKind);
  const blocked = anyLocalRunning || serverRunning;
  const blockedReason = status?.runningLabel
    ? `다른 자동화(${status.runningLabel})가 실행 중입니다.`
    : anyLocalRunning
      ? "다른 자동화가 실행 중입니다."
      : null;

  function disabledFor(running: boolean) {
    return { disabled: blocked && !running, disabledReason: blockedReason };
  }

  // ── 키워드 새로고침 — 트렌드 첫 수집은 수십 초 걸릴 수 있어 타임아웃 90초 ──
  async function refreshKeywords() {
    if (keywordsRefreshing) return;
    setKeywordsRefreshing(true);
    setKeywordsNotice("실시간 인기 키워드를 수집하는 중입니다… (첫 수집은 최대 1분)");
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 90_000);
    try {
      const recent = [...new Set([...keywords, ...keywordHistory])].slice(0, KEYWORD_HISTORY_LIMIT);
      const params = new URLSearchParams({ exclude: recent.join(",") });
      const res = await apiFetch(`/api/neighbors/keywords?${params}`, { cache: "no-store", signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { keywords?: string[] };
      const next = data.keywords?.filter(Boolean) ?? [];
      if (next.length > 0) {
        setKeywords(next);
        setSelectedKeyword(next[0]);
        setKeywordHistory(recent);
      }
      setKeywordsNotice(null);
    } catch (err) {
      const message =
        err instanceof DOMException && err.name === "AbortError"
          ? "요청 시간 초과"
          : err instanceof Error
            ? err.message
            : String(err);
      setKeywordsNotice(`키워드 새로고침 실패: ${message}`);
    } finally {
      window.clearTimeout(timer);
      setKeywordsRefreshing(false);
    }
  }

  // ── 수락 동기화 (이웃 목록 ↔ 신청 이력 대조) ──
  const [acceptSyncing, setAcceptSyncing] = useState(false);
  const [acceptSyncNotice, setAcceptSyncNotice] = useState<string | null>(null);
  async function syncAcceptance() {
    if (acceptSyncing) return;
    setAcceptSyncing(true);
    setAcceptSyncNotice(null);
    try {
      const res = await apiFetch("/api/neighbors/status", { method: "POST" });
      const data = (await res.json()) as { buddies?: number; newlyAccepted?: number; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setAcceptSyncNotice(`이웃 ${data.buddies}명 확인 — 새로 수락 확인 ${data.newlyAccepted}건`);
      refreshStatus();
    } catch (err) {
      setAcceptSyncNotice(`동기화 실패: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAcceptSyncing(false);
    }
  }

  function addGroup() {
    const value = newGroup.trim();
    if (!value || groups.includes(value)) return;
    setGroups((prev) => [...prev, value]);
    setSelectedGroup(value);
    setNewGroup("");
  }

  function removeGroup(group: string) {
    setGroups((prev) => prev.filter((item) => item !== group));
    if (selectedGroup === group) setSelectedGroup(groups.find((item) => item !== group) ?? "");
  }

  // ── 자동실행 스케줄 (자동화 5종 각자 매일 HH:MM) ──
  const [schedules, setSchedules] = useState<Record<string, ScheduleInfo> | null>(null);
  const [scheduleRuns, setScheduleRuns] = useState<Record<string, AutomationRunEntry[]>>({});
  const [scheduleSaveState, setScheduleSaveState] = useState<Record<string, "saving" | "saved" | "error" | null>>({});
  const [confirmedSchedules, setConfirmedSchedules] = useState<Record<string, ScheduleInfo> | null>(null);
  const confirmedSchedulesRef = useRef<Record<string, ScheduleInfo>>({});
  const [scheduleRequests] = useState(createSettingsRequestGuard);
  const [scheduleLoadError, setScheduleLoadError] = useState<string | null>(null);
  const [scheduleErrors, setScheduleErrors] = useState<Record<string, string | undefined>>({});

  // Poll confirmed values without overwriting unsaved edits or a newer save response.
  const loadSchedules = useCallback(async () => {
    if (scheduleRequests.isSaving()) return;
    const ticket = scheduleRequests.beginRead();
    if (!ticket) return;
    try {
      const res = await apiFetch("/api/neighbors/schedules", { cache: "no-store", signal: AbortSignal.timeout(15_000) });
      const data = (await res.json()) as {
        schedules: ScheduleInfo[];
        runs?: Record<string, AutomationRunEntry[]>;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (!Array.isArray(data.schedules) || !data.schedules.every(validSchedule) ||
          !SCHEDULE_KINDS.every((kind) => data.schedules.some((s) => s.kind === kind))) {
        throw new Error("자동실행 설정 응답이 올바르지 않습니다.");
      }
      if (!scheduleRequests.canApplyRead(ticket)) return;
      const previous = confirmedSchedulesRef.current;
      const confirmed = Object.fromEntries(data.schedules.map((s) => [s.kind, s]));
      confirmedSchedulesRef.current = confirmed;
      setConfirmedSchedules(confirmed);
      setSchedules((prev) => {
        const next: Record<string, ScheduleInfo> = {};
        for (const s of data.schedules) {
          next[s.kind] = mergeSettingsDraft(prev?.[s.kind], previous[s.kind], s);
        }
        return next;
      });
      setScheduleLoadError(null);
      setScheduleErrors({});
      setScheduleSaveState((prev) => Object.fromEntries(
        Object.entries(prev).map(([kind, state]) => [kind, state === "error" ? null : state])
      ));
      if (data.runs) setScheduleRuns(data.runs);
    } catch (error) {
      if (scheduleRequests.canApplyRead(ticket)) {
        setScheduleLoadError(`자동실행 설정 조회 실패: ${error instanceof Error ? error.message : String(error)}. 현재 서버 설정을 확인하지 못했습니다. 화면에 미저장 변경사항이 남아 있을 수 있습니다.`);
      }
    } finally {
      scheduleRequests.endRead(ticket);
    }
  }, [scheduleRequests]);
  // 진행 중 실행이 있으면 10초로 좁혀 '경과 시간'이 실시간에 가깝게 갱신되도록.
  const anyScheduleRunning = Object.values(scheduleRuns).some((list) =>
    list.some((run) => run.status === "running")
  );
  useEffect(() => {
    const initial = window.setTimeout(loadSchedules, 0);
    const timer = window.setInterval(loadSchedules, anyScheduleRunning ? 10_000 : 30_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [loadSchedules, anyScheduleRunning]);

  function patchSchedule(kind: ScheduleKind, patch: Partial<ScheduleInfo>) {
    setSchedules((prev) => (prev?.[kind] ? { ...prev, [kind]: { ...prev[kind], ...patch } } : prev));
  }

  // 패널 입력은 편집값이다. 명시적으로 저장하기 전에는 서버 설정을 바꾸지 않는다.
  // 검색 2종의 keyword는 실행 직전 서버가 자동 선정하며, 여기 값은 선정 실패 시 fallback.
  const scheduleParams: Record<ScheduleKind, Record<string, unknown>> = {
    "neighbor-feed-like": { targetCount: likeTargetCount, intervalSeconds: likeInterval },
    "neighbor-search-like": {
      keyword: selectedKeyword,
      targetCount: searchLikeTargetCount,
      intervalSeconds: searchLikeInterval,
    },
    "neighbor-comment": {
      ...commentStrategyParams(commentStrategy),
      freshSharePercent: commentFreshShare,
      visitCount: commentVisitCount,
      commentTemplates,
      aiComment: commentAi,
      intervalSeconds: commentInterval,
    },
    "neighbor-search-comment": {
      keyword: selectedKeyword,
      visitCount: searchCommentVisitCount,
      commentTemplates,
      aiComment: searchCommentAi,
      intervalSeconds: searchCommentInterval,
    },
    "neighbor-request": {
      keyword: selectedKeyword,
      limit: requestCount,
      intervalSeconds: requestInterval,
      groupName: selectedGroup,
      messages: requestMessages,
    },
  };

  async function saveSchedule(kind: ScheduleKind) {
    const s = schedules?.[kind];
    if (!s || !scheduleRequests.beginSave(kind)) return;
    const payload = { kind, ...scheduleValues(s, scheduleParams[kind]) };
    setScheduleSaveState((prev) => ({ ...prev, [kind]: "saving" }));
    setScheduleErrors((prev) => ({ ...prev, [kind]: undefined }));
    let failed = false;
    try {
      const res = await apiFetch("/api/neighbors/schedules", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (!validSchedule(data.schedule) || data.schedule.kind !== kind) throw new Error("저장 응답이 올바르지 않습니다.");
      const confirmed: ScheduleInfo = data.schedule;
      confirmedSchedulesRef.current = { ...confirmedSchedulesRef.current, [kind]: confirmed };
      setConfirmedSchedules(confirmedSchedulesRef.current);
      setSchedules((prev) => prev?.[kind] ? {
        ...prev,
        [kind]: mergeSettingsDraft(prev[kind], s, confirmed),
      } : prev);
      setScheduleSaveState((prev) => ({ ...prev, [kind]: "saved" }));
    } catch (error) {
      failed = true;
      setScheduleSaveState((prev) => ({ ...prev, [kind]: "error" }));
      setScheduleErrors((prev) => ({ ...prev, [kind]: `저장 결과를 확인하지 못했습니다: ${error instanceof Error ? error.message : String(error)}` }));
    } finally {
      scheduleRequests.endSave(kind);
    }
    if (failed) await loadSchedules();
  }

  function restoreSchedule(kind: ScheduleKind) {
    const s = confirmedSchedulesRef.current[kind];
    if (!s || scheduleSaveState[kind] === "saving") return;
    setSchedules((prev) => ({ ...prev, [kind]: s }));
    setScheduleSaveState((prev) => ({ ...prev, [kind]: null }));
    setScheduleErrors((prev) => ({ ...prev, [kind]: undefined }));
    const p = scheduleValues(s).params;
    const number = (key: string, set: (value: number) => void) => {
      if (typeof p[key] === "number" && Number.isFinite(p[key])) set(p[key]);
    };
    const boolean = (key: string, set: (value: boolean) => void) => {
      if (typeof p[key] === "boolean") set(p[key]);
    };
    const texts = (key: string, set: (value: string[]) => void) => {
      if (Array.isArray(p[key]) && p[key].every((item) => typeof item === "string")) set(p[key]);
    };
    if (typeof p.keyword === "string") {
      const keyword = p.keyword;
      setSelectedKeyword(keyword);
      if (keyword) setKeywords((prev) => prev.includes(keyword) ? prev : [...prev, keyword]);
    }
    if (kind === "neighbor-request") {
      number("limit", setRequestCount);
      number("intervalSeconds", setRequestInterval);
      texts("messages", setRequestMessages);
      if (typeof p.groupName === "string") {
        const group = p.groupName;
        setSelectedGroup(group);
        setGroups((prev) => prev.includes(group) ? prev : [...prev, group]);
      }
    } else if (kind === "neighbor-feed-like") {
      number("targetCount", setLikeTargetCount);
      number("intervalSeconds", setLikeInterval);
    } else if (kind === "neighbor-search-like") {
      number("targetCount", setSearchLikeTargetCount);
      number("intervalSeconds", setSearchLikeInterval);
    } else if (kind === "neighbor-comment") {
      number("visitCount", setCommentVisitCount);
      number("intervalSeconds", setCommentInterval);
      number("freshSharePercent", setCommentFreshShare);
      texts("commentTemplates", setCommentTemplates);
      boolean("aiComment", setCommentAi);
      if (p.targetOrder === "rotation") setCommentStrategy("rotation");
      else if (p.targetOrder === "list") setCommentStrategy(p.sortType === "added" ? "added" : "updated");
    } else {
      number("visitCount", setSearchCommentVisitCount);
      number("intervalSeconds", setSearchCommentInterval);
      texts("commentTemplates", setCommentTemplates);
      boolean("aiComment", setSearchCommentAi);
    }
  }

  // 각 패널에 들어가는 자동실행 설정 박스.
  function autoRunBox(kind: ScheduleKind, accent: string, opts?: { keyword?: boolean; extraNote?: string }) {
    const s = schedules?.[kind];
    const confirmed = confirmedSchedules?.[kind];
    if (!s || !confirmed) return <p className="text-xs text-zinc-500">서버 설정을 확인한 뒤 변경할 수 있습니다.</p>;
    return (
      <AutoRunSettings
        enabled={s.enabled}
        hour={s.hour}
        minute={s.minute}
        onChange={(patch) => patchSchedule(kind, patch)}
        accent={accent}
        lastRunDate={s.lastRunDate}
        autoKeyword={opts?.keyword ? { keyword: s.lastKeyword, at: s.lastKeywordAt } : null}
        extraNote={opts?.extraNote}
        saveState={scheduleSaveState[kind]}
        confirmed={confirmed}
        dirty={!settingsEqual(scheduleValues(s, scheduleParams[kind]), scheduleValues(confirmed))}
        error={scheduleErrors[kind]}
        onSave={() => void saveSchedule(kind)}
        onRestore={() => restoreSchedule(kind)}
        onReload={() => void loadSchedules()}
        runs={scheduleRuns[kind]}
        today={confirmed.today ?? null}
        effective={confirmed.effective ?? null}
      />
    );
  }

  const enabledScheduleCount = confirmedSchedules ? Object.values(confirmedSchedules).filter((s) => s.enabled).length : null;

  const requestHandled =
    requestProgress.requested + requestProgress.alreadyNeighbor + requestProgress.alreadyPending + requestProgress.skipped + requestProgress.failed;
  const likeHandled = likeProgress.liked + likeProgress.alreadyLiked + likeProgress.skipped + likeProgress.failed;
  const searchLikeHandled =
    searchLikeProgress.liked + searchLikeProgress.alreadyLiked + searchLikeProgress.skipped + searchLikeProgress.failed;
  const commentHandled =
    commentProgress.commented + commentProgress.noNewPost + commentProgress.skipped + commentProgress.failed;
  const searchCommentHandled = searchCommentProgress.commented + searchCommentProgress.skipped + searchCommentProgress.failed;

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-950 dark:bg-zinc-950 dark:text-zinc-50">
      <header className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <div>
            <Link href={accountHref(account)} className="mb-2 inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100">
              <ArrowLeft className="h-3.5 w-3.5" /> 발행 스튜디오로 돌아가기
            </Link>
            <h1 className="text-xl font-bold tracking-tight">이웃 자동화</h1>
            <p className="text-sm text-zinc-500">신청, 하트, 댓글을 나눠 관리하고, 각 패널에서 매일 자동실행을 설정합니다.</p>
          </div>
          {status && (
            <div className="flex items-center gap-3 text-xs">
              {status.runningLabel && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1.5 font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                  {status.runningLabel} 실행 중
                </span>
              )}
              <span
                className={`rounded-full px-3 py-1.5 font-medium ${
                  status.todayRequested >= status.dailyLimit
                    ? "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300"
                    : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                }`}
                title="네이버 서로이웃 신청 일일 한도 기준 (신청 성공 수)"
              >
                오늘 신청 {status.todayRequested}/{status.dailyLimit}
              </span>
            </div>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-6 py-6">
        <section className="space-y-6">
          <NeighborTabNav active={activeTab} onChange={setActiveTab} />
          <p className="text-sm text-zinc-600 dark:text-zinc-300">공유 키워드·댓글 문구는 수동 실행에 바로 적용됩니다. 자동실행에 반영하려면 각 패널에서 ‘설정 저장’을 눌러주세요.</p>
          {scheduleLoadError && (
            <div role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
              {scheduleLoadError}
              <button onClick={() => void loadSchedules()} className="ml-2 underline">서버 설정 다시 확인</button>
            </div>
          )}

          <Panel
            icon={<Search className="h-5 w-5" />}
            title="검색 키워드 관리"
            description="자동화에 사용할 검색 키워드를 선택합니다."
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <Label>키워드 선택</Label>
                <button
                  onClick={refreshKeywords}
                  disabled={keywordsRefreshing}
                  className="inline-flex items-center gap-1 rounded-md border border-zinc-300 px-2 py-1 text-[11px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  title="실시간 인기 검색어 + 내 블로그 주제 기반으로 키워드 후보 교체"
                >
                  <RefreshCw className={`h-3 w-3 ${keywordsRefreshing ? "animate-spin" : ""}`} />
                  새로고침
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                {keywords.map((keyword) => (
                  <button
                    key={keyword}
                    onClick={() => setSelectedKeyword(keyword)}
                    className={`rounded-full border px-3 py-1.5 text-xs transition ${
                      selectedKeyword === keyword
                        ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                        : "border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                    }`}
                  >
                    {keyword}
                  </button>
                ))}
              </div>
              {keywordsNotice && <p className="mt-2 text-[11px] text-zinc-500" role="status" aria-live="polite">{keywordsNotice}</p>}
              {status && status.keywordStats.length > 0 && (
                <div className="mt-3 rounded-md border border-zinc-200 p-2 dark:border-zinc-800">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-zinc-500">키워드별 신청 → 수락 통계</span>
                    <button
                      onClick={syncAcceptance}
                      disabled={acceptSyncing || blocked}
                      className="rounded border border-zinc-300 px-2 py-0.5 text-[11px] text-zinc-600 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      title="내 이웃 목록을 수집해 신청 이력과 대조합니다 (수십 초 소요)"
                    >
                      {acceptSyncing ? "동기화 중…" : "수락 동기화"}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {status.keywordStats.slice(0, 10).map((s) => (
                      <span key={s.keyword} className="rounded bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                        {s.keyword} · 신청 {s.requested}
                        {s.accepted > 0 ? ` · 수락 ${s.accepted} (${Math.round((s.accepted / s.requested) * 100)}%)` : ""}
                      </span>
                    ))}
                  </div>
                  {acceptSyncNotice && <p className="mt-1.5 text-[11px] text-zinc-500" role="status" aria-live="polite">{acceptSyncNotice}</p>}
                </div>
              )}
            </div>
          </Panel>

          <div
            id={`neighbor-panel-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`neighbor-tab-${activeTab}`}
            tabIndex={0}
            className="space-y-6 outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
          {activeTab === "overview" && (
            <NeighborOverview
              status={status}
              running={blockedReason}
              selectedKeyword={selectedKeyword}
              autoRunEnabled={enabledScheduleCount}
              logs={request.logs.length + feedLike.logs.length + searchLike.logs.length + comment.logs.length + searchComment.logs.length}
            />
          )}

          {activeTab === "request" && (
          <div className="grid items-start gap-6 lg:grid-cols-2 [&>section]:min-w-0">
            <Panel
              icon={<UserPlus className="h-5 w-5" />}
              title="서로이웃 신청 자동화"
              description="활동 중인 블로그에 서로이웃 신청을 보냅니다."
            >
              <div className="grid gap-5">
                <SelectedKeywordBadge keyword={selectedKeyword} />

                <div className="grid gap-4 md:grid-cols-2">
                  <NumberField label="신청할 이웃 수" value={requestCount} min={1} onChange={setRequestCount} suffix="명" />
                  <NumberField label="신청 간격" value={requestInterval} min={0} onChange={setRequestInterval} suffix="초" />
                </div>

                <div>
                  <Label>서로이웃 추가 그룹</Label>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {groups.map((group) => (
                      <button
                        key={group}
                        onClick={() => setSelectedGroup(group)}
                        className={`rounded-full border px-3 py-1.5 text-xs transition ${
                          selectedGroup === group
                            ? "border-emerald-700 bg-emerald-600 text-white"
                            : "border-zinc-300 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                        }`}
                      >
                        {group}
                      </button>
                    ))}
                  </div>
                  <div className="mt-3 flex gap-2">
                    <input
                      aria-label="새 서로이웃 그룹 이름"
                      value={newGroup}
                      onChange={(e) => setNewGroup(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") addGroup();
                      }}
                      placeholder="새 그룹 이름"
                      className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-emerald-500 dark:border-zinc-700 dark:bg-zinc-950"
                    />
                    <button onClick={addGroup} className="rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900">
                      추가
                    </button>
                    <button
                      onClick={() => removeGroup(selectedGroup)}
                      disabled={groups.length <= 1}
                      className="rounded-md border border-zinc-300 px-3 py-2 text-sm text-zinc-600 hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      선택 삭제
                    </button>
                  </div>
                </div>

                <CheckboxField
                  checked={requestHeaded}
                  onChange={setRequestHeaded}
                  accent="accent-emerald-600"
                  title="브라우저 화면 표시"
                  description="켜면 신청 과정을 직접 볼 수 있고, 끄면 백그라운드에서 진행됩니다."
                />

                {autoRunBox("neighbor-request", "accent-emerald-600", {
                  keyword: true,
                  extraNote:
                    "자동실행 직전에 키워드를 선정하며, 선정하지 못하면 이 패널에 저장한 키워드를 사용합니다. 그룹이 꽉 차면 여유 있는 다음 번호 그룹을 사용하고, 없으면 새로 만듭니다.",
                })}

                <TemplateListEditor
                  templates={requestMessages}
                  onAdd={(value) => setRequestMessages((prev) => (prev.includes(value) ? prev : [...prev, value]))}
                  onRemove={(index) => setRequestMessages((prev) => prev.filter((_, i) => i !== index))}
                  placeholder="새 신청 메시지 (여러 개 등록하면 랜덤 발송)"
                  countLabel="신청 메시지 (랜덤 발송)"
                  multiline
                />

                <div className="flex flex-col justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="text-sm">
                    <div className="font-semibold">수동 신청 계획</div>
                    <div className="mt-1 text-xs text-zinc-500">
                      키워드 `{selectedKeyword}` · 그룹 `{selectedGroup}` · 신청 성공 {targetRangeLabel(requestCount)}명 중 랜덤 목표 도달까지 반복 · 메시지 {requestMessages.length}종 랜덤
                      {status && ` · 오늘 잔여 한도 ${Math.max(0, status.dailyLimit - status.todayRequested)}명`}
                    </div>
                  </div>
                  <RunButton
                    running={request.running}
                    onStart={() => {
                      request.start({
                        keyword: selectedKeyword,
                        limit: requestCount,
                        intervalSeconds: requestInterval,
                        groupName: selectedGroup,
                        messages: requestMessages,
                        headed: requestHeaded,
                      });
                      refreshStatus();
                    }}
                    onCancel={request.cancel}
                    idleText="서로이웃 신청 시작"
                    runningText="서로이웃 신청 진행 중"
                    colorClass="bg-emerald-600"
                    {...disabledFor(request.running)}
                  />
                </div>
                {(request.running || request.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="성공"
                      done={requestProgress.requested}
                      target={requestCount}
                      plan={request.plan}
                      wait={request.wait}
                      barClass="bg-emerald-500"
                      stats={[
                        { label: "방문", value: requestHandled },
                        { label: "성공", value: requestProgress.requested, tone: "emerald" },
                        { label: "실패", value: requestProgress.failed, tone: "red" },
                        { label: "수락 대기", value: requestProgress.alreadyPending, tone: "amber" },
                        { label: "이미 이웃", value: requestProgress.alreadyNeighbor },
                        { label: "건너뜀", value: requestProgress.skipped },
                      ]}
                    />
                    <LogViewer title="신청 진행 로그" logs={request.logs} notice={request.notice} connection={request.connection} />
                  </div>
                )}
              </div>
            </Panel>
          </div>
          )}

          {activeTab === "roadmap" && (
            <div className="grid gap-6 lg:grid-cols-2 [&>section]:min-w-0">
              <Panel
                icon={<UserMinus className="h-5 w-5" />}
                title="서로이웃 취소 자동화"
                description="준비 중인 기능입니다. 실제 취소 자동화는 나중에 연결합니다."
              >
                <div className="grid gap-5">
                  <NumberField label="취소할 이웃 수" value={cancelCount} min={0} max={100} onChange={setCancelCount} suffix="명" />
                  <div className="flex flex-col justify-between gap-3 rounded-lg border border-dashed border-zinc-300 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                    <div className="text-sm">
                      <div className="font-semibold">로드맵에 보관됨</div>
                      <div className="mt-1 text-xs text-zinc-500">설정값만 미리 볼 수 있습니다. 현재는 실행되지 않습니다 · {cancelCount}명</div>
                    </div>
                    <button disabled className="cursor-not-allowed rounded-md bg-zinc-300 px-4 py-2 text-sm font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400" title="향후 지원 예정">
                      준비 중
                    </button>
                  </div>
                </div>
              </Panel>
            </div>
          )}

          {activeTab === "like" && (
          <div className="grid items-start gap-6 lg:grid-cols-2 [&>section]:min-w-0">
            <Panel
              icon={<Heart className="h-5 w-5" />}
              title="이웃 새 글 하트 자동화"
              description="이웃 새 글에 하트를 남깁니다. 최근 30일 이웃·검색 하트 처리 이력이 있는 글은 건너뜁니다."
            >
              <div className="grid gap-5">
                <div className="grid gap-4 md:grid-cols-2">
                  <NumberField label="누를 하트 수" value={likeTargetCount} min={1} onChange={setLikeTargetCount} suffix="개" />
                  <NumberField label="글 사이 간격" value={likeInterval} min={0} onChange={setLikeInterval} suffix="초" />
                </div>
                <CheckboxField
                  checked={likeHeaded}
                  onChange={setLikeHeaded}
                  accent="accent-pink-600"
                  title="브라우저 화면 표시"
                  description="이웃 새 글 하트 진행 과정을 직접 확인합니다."
                />
                {autoRunBox("neighbor-feed-like", "accent-pink-600")}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="text-sm">
                    <div className="font-semibold">수동 하트 계획</div>
                    <div className="mt-1 text-xs text-zinc-500">
                      목표 {targetRangeLabel(likeTargetCount)}개 중 랜덤 · 이웃 새 글 페이지 순회 · 글 사이 {intervalRangeLabel(likeInterval, INTERVAL_JITTER_MS)} 랜덤 간격
                    </div>
                  </div>
                  <RunButton
                    running={feedLike.running}
                    onStart={() => {
                      feedLike.start({ targetCount: likeTargetCount, intervalSeconds: likeInterval, headed: likeHeaded });
                      refreshStatus();
                    }}
                    onCancel={feedLike.cancel}
                    idleText="하트 시작"
                    runningText="하트 진행 중"
                    colorClass="bg-pink-600"
                    {...disabledFor(feedLike.running)}
                  />
                </div>
                {(feedLike.running || feedLike.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="하트"
                      done={likeProgress.liked}
                      target={likeTargetCount}
                      plan={feedLike.plan}
                      wait={feedLike.wait}
                      barClass="bg-pink-500"
                      stats={[
                        { label: "확인", value: likeHandled },
                        { label: "하트", value: likeProgress.liked, tone: "emerald" },
                        { label: "이미 하트", value: likeProgress.alreadyLiked, tone: "amber" },
                        { label: "건너뜀", value: likeProgress.skipped },
                        { label: "실패", value: likeProgress.failed, tone: "red" },
                      ]}
                    />
                    <LogViewer title="하트 진행 로그" logs={feedLike.logs} notice={feedLike.notice} connection={feedLike.connection} />
                  </div>
                )}
              </div>
            </Panel>

            <Panel
              icon={<Search className="h-5 w-5" />}
              title="검색 하트 자동화"
              description="검색 결과 글에 하트를 남깁니다. 최근 30일 이웃·검색 하트 처리 이력이 있는 글은 건너뜁니다."
            >
              <div className="grid gap-5">
                <SelectedKeywordBadge keyword={selectedKeyword} />

                <div className="grid gap-4 md:grid-cols-2">
                  <NumberField label="누를 하트 수" value={searchLikeTargetCount} min={1} onChange={setSearchLikeTargetCount} suffix="개" />
                  <NumberField label="글 사이 간격" value={searchLikeInterval} min={0} onChange={setSearchLikeInterval} suffix="초" />
                </div>
                <CheckboxField
                  checked={searchLikeHeaded}
                  onChange={setSearchLikeHeaded}
                  accent="accent-pink-600"
                  title="브라우저 화면 표시"
                  description="검색 하트 진행 과정을 직접 확인합니다."
                />
                {autoRunBox("neighbor-search-like", "accent-pink-600", {
                  keyword: true,
                  extraNote: "자동실행 직전에 키워드를 선정하며, 선정하지 못하면 이 패널에 저장한 키워드를 사용합니다.",
                })}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="text-sm">
                    <div className="font-semibold">수동 검색 하트 계획</div>
                    <div className="mt-1 text-xs text-zinc-500">
                      키워드 `{selectedKeyword}` · 목표 {targetRangeLabel(searchLikeTargetCount)}개 중 랜덤 · 글 사이 {intervalRangeLabel(searchLikeInterval, INTERVAL_JITTER_MS)} 랜덤 간격
                    </div>
                  </div>
                  <RunButton
                    running={searchLike.running}
                    onStart={() => {
                      searchLike.start({
                        keyword: selectedKeyword,
                        targetCount: searchLikeTargetCount,
                        intervalSeconds: searchLikeInterval,
                        headed: searchLikeHeaded,
                      });
                      refreshStatus();
                    }}
                    onCancel={searchLike.cancel}
                    idleText="하트 시작"
                    runningText="하트 진행 중"
                    colorClass="bg-pink-600"
                    {...disabledFor(searchLike.running)}
                  />
                </div>
                {(searchLike.running || searchLike.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="하트"
                      done={searchLikeProgress.liked}
                      target={searchLikeTargetCount}
                      plan={searchLike.plan}
                      wait={searchLike.wait}
                      barClass="bg-pink-500"
                      stats={[
                        { label: "확인", value: searchLikeHandled },
                        { label: "하트", value: searchLikeProgress.liked, tone: "emerald" },
                        { label: "이미하트", value: searchLikeProgress.alreadyLiked, tone: "amber" },
                        { label: "건너뜀", value: searchLikeProgress.skipped },
                        { label: "실패", value: searchLikeProgress.failed, tone: "red" },
                      ]}
                    />
                    <LogViewer title="검색 하트 진행 로그" logs={searchLike.logs} notice={searchLike.notice} connection={searchLike.connection} />
                  </div>
                )}
              </div>
            </Panel>
          </div>
          )}

          {activeTab === "comment" && (
          <div className="grid items-start gap-6">
            {/* 서로이웃 댓글·검색 댓글이 함께 쓰는 공용 문구 리스트. 편집기는 여기 한 곳만 둔다. */}
            <Panel
              icon={<MessageSquareText className="h-5 w-5" />}
              title="댓글 문구 리스트"
              description="서로이웃 댓글과 검색 댓글이 함께 사용합니다. AI 맞춤 댓글 생성에 실패했을 때 이 문구 중 하나를 무작위로 사용합니다."
            >
              <TemplateListEditor
                templates={commentTemplates}
                onAdd={(value) => setCommentTemplates((prev) => (prev.includes(value) ? prev : [...prev, value]))}
                onRemove={(index) => setCommentTemplates((prev) => prev.filter((_, i) => i !== index))}
                placeholder="새 댓글 문구"
                countLabel="댓글 문구 리스트"
              />
            </Panel>

          <div className="grid items-start gap-6 lg:grid-cols-2 [&>section]:min-w-0">
            <Panel
              icon={<MessageSquareText className="h-5 w-5" />}
              title="서로이웃 글 댓글 작성 자동화"
              description="서로이웃 최근 글에 댓글을 남깁니다."
            >
              <div className="grid gap-5">
                <div className="grid gap-4 md:grid-cols-2">
                  <NumberField label="목표 댓글 수" value={commentVisitCount} min={1} onChange={setCommentVisitCount} suffix="개" />
                  <NumberField label="이웃 사이 간격" value={commentInterval} min={0} onChange={setCommentInterval} suffix="초" />
                </div>

                <div>
                  <Label>댓글 대상 전략</Label>
                  <select
                    aria-label="댓글 대상 전략"
                    value={commentStrategy}
                    onChange={(e) => setCommentStrategy(e.target.value as "rotation" | "updated" | "added")}
                    className="mt-2 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:border-zinc-700 dark:bg-zinc-950"
                  >
                    <option value="rotation">전체 순회 (미방문·오래된 이웃 먼저)</option>
                    <option value="updated">업데이트순 (목록 상단부터)</option>
                    <option value="added">이웃추가순 (목록 상단부터)</option>
                  </select>
                  <p className="mt-2 text-xs text-zinc-500">
                    {commentStrategy === "rotation"
                      ? "이웃 명부를 모아 신규 이웃과 오래 방문하지 않은 이웃을 섞어 확인합니다. 명부 수집에 시간이 더 걸리며, 여러 날에 걸쳐 순회합니다."
                      : "네이버 이웃 목록 상단부터 확인합니다. 같은 이웃이 반복 선정되어 뒤쪽 이웃은 방문하지 못할 수 있습니다."}
                  </p>
                  {commentStrategy === "rotation" && (
                    <div className="mt-3">
                      <NumberField
                        label="신규 이웃 몫"
                        value={commentFreshShare}
                        min={0}
                        max={100}
                        onChange={setCommentFreshShare}
                        suffix="%"
                      />
                      <p className="mt-2 text-xs text-zinc-500">
                        목표 {commentVisitCount}개 기준 참고 배분: 신규 <b>{freshSlots}개</b>,{" "}
                        나머지 <b>{commentVisitCount - freshSlots}개</b>. 실제 댓글 배분은 후보와 처리 결과에 따라 달라집니다.
                        0%로 두면 오래된 미방문 이웃부터 확인합니다.
                      </p>
                    </div>
                  )}
                  {status?.commentRotation && status.commentRotation.roster > 0 && (
                    <div className="mt-2 rounded-md border border-zinc-200 bg-white p-3 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400">
                      <div>
                        순회 현황 — 이웃 {status.commentRotation.roster.toLocaleString()}명 중 미방문{" "}
                        <span className="font-semibold text-amber-600 dark:text-amber-500">
                          {status.commentRotation.neverVisited.toLocaleString()}명
                        </span>
                        , 최근 30일 방문 {status.commentRotation.visited30d.toLocaleString()}명
                      </div>
                      <div className="mt-1">
                        목표 {commentVisitCount}개 기준 단순 계산: 한 바퀴에 약{" "}
                        {Math.ceil(status.commentRotation.roster / Math.max(1, commentVisitCount))}일
                        {status.commentRotation.oldestVisitAt
                          ? ` · 가장 오래된 방문 ${status.commentRotation.oldestVisitAt.slice(0, 10)}`
                          : ""}
                      </div>
                      {commentStrategy === "rotation" && status.commentRotation.neverVisited > 0 && (
                        <div className="mt-1">
                          참고 계산: 오래된 미방문 {status.commentRotation.neverVisited.toLocaleString()}명 ·{" "}
                          {commentVisitCount - freshSlots}개/일 기준{" "}
                          {commentVisitCount - freshSlots > 0
                            ? `${Math.ceil(status.commentRotation.neverVisited / (commentVisitCount - freshSlots))}일`
                            : "—"}{" "}
                          (실제 기간은 후보와 처리 결과에 따라 달라집니다.)
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="grid gap-2 md:grid-cols-2">
                  <CheckboxField
                    checked={commentStrategy !== "rotation" && commentVisitAll}
                    onChange={setCommentVisitAll}
                    disabled={commentStrategy === "rotation"}
                    accent="accent-blue-600"
                    title="전체 방문"
                    description={
                      commentStrategy === "rotation"
                        ? "전체 순회에서는 사용할 수 없습니다. 목록 상단 전략에서만 동작합니다."
                        : "목표 수를 무시하고 수집된 이웃 전체(최대 500명)를 방문합니다. 댓글이 대량 등록되면 이용 제한 위험이 커질 수 있습니다."
                    }
                  />
                  <CheckboxField
                    checked={commentHeaded}
                    onChange={setCommentHeaded}
                    accent="accent-blue-600"
                    title="브라우저 화면 표시"
                    description="댓글 작성 과정을 직접 확인합니다."
                  />
                </div>

                <CheckboxField
                  checked={commentAi}
                  onChange={setCommentAi}
                  accent="accent-violet-600"
                  title="AI 맞춤 댓글"
                  description="글 내용을 읽고 그 글에 맞는 자연스러운 댓글을 생성합니다. 생성 실패 시 공용 문구 리스트를 사용합니다."
                />

                {autoRunBox("neighbor-comment", "accent-blue-600")}

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="text-sm">
                    <div className="font-semibold">수동 댓글 계획</div>
                    <div className="mt-1 text-xs text-zinc-500">
                      {commentStrategy !== "rotation" && commentVisitAll ? "전체 방문(목표 수 무시)" : `댓글 ${targetRangeLabel(commentVisitCount)}개 중 랜덤 목표`} ·{" "}
                      {commentStrategy === "rotation"
                        ? `전체 순회(참고 배분: 신규 ${freshSlots} / 나머지 ${commentVisitCount - freshSlots})`
                        : commentStrategy === "updated"
                          ? "업데이트순"
                          : "이웃추가순"}{" "}
                      ·{" "}
                      {commentAi ? "AI 맞춤 댓글" : "템플릿 랜덤"} · 이웃 사이 {intervalRangeLabel(commentInterval, INTERVAL_JITTER_MS)} 랜덤 간격
                    </div>
                    <div className="mt-1 text-xs text-zinc-500">
                      이웃·검색 댓글 작성 이력이 있는 글은 건너뜁니다. 네이버에서 직접 작성한 댓글은 이력에 포함되지 않습니다.
                    </div>
                    {commentStrategy !== "rotation" && commentVisitAll && (
                      <div className="mt-1 text-xs font-semibold text-amber-600 dark:text-amber-500">
                        전체 방문은 목표 수를 무시합니다. 댓글이 대량 등록되어 이용 제한 위험이 커질 수 있습니다.
                      </div>
                    )}
                    {!commentAi && (
                      <div className="mt-1 text-xs font-semibold text-amber-600 dark:text-amber-500">
                        ⚠ AI 맞춤 댓글이 꺼져 있어 아래 문구 {commentTemplates.length}개만 반복됩니다.
                      </div>
                    )}
                  </div>
                  <RunButton
                    running={comment.running}
                    onStart={() => {
                      comment.start({
                        ...commentStrategyParams(commentStrategy),
                        freshSharePercent: commentFreshShare,
                        visitCount: commentVisitCount,
                        visitAll: commentStrategy !== "rotation" && commentVisitAll,
                        commentTemplates,
                        aiComment: commentAi,
                        intervalSeconds: commentInterval,
                        headed: commentHeaded,
                      });
                      refreshStatus();
                    }}
                    onCancel={comment.cancel}
                    idleText="댓글 작성 시작"
                    runningText="댓글 작성 진행 중"
                    colorClass="bg-blue-600"
                    {...disabledFor(comment.running)}
                  />
                </div>
                {(comment.running || comment.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="댓글"
                      done={commentProgress.commented}
                      target={commentStrategy !== "rotation" && commentVisitAll ? Math.max(commentHandled, 1) : commentVisitCount}
                      plan={comment.plan}
                      wait={comment.wait}
                      barClass="bg-blue-500"
                      stats={[
                        { label: "방문", value: commentHandled },
                        { label: "댓글", value: commentProgress.commented, tone: "emerald" },
                        { label: "새 글 없음", value: commentProgress.noNewPost, tone: "amber" },
                        { label: "건너뜀", value: commentProgress.skipped },
                        { label: "실패", value: commentProgress.failed, tone: "red" },
                      ]}
                    />
                    <LogViewer title="댓글 진행 로그" logs={comment.logs} notice={comment.notice} connection={comment.connection} />
                  </div>
                )}
              </div>
            </Panel>

            <Panel
              icon={<Search className="h-5 w-5" />}
              title="검색 글 댓글 작성 자동화"
              description="이웃·검색 댓글 작성 이력이 있는 글과 최근 14일 검색 댓글을 남긴 블로그는 건너뜁니다."
            >
              <div className="grid gap-5">
                <SelectedKeywordBadge keyword={selectedKeyword} />

                <div className="grid gap-4 md:grid-cols-2">
                  <NumberField label="목표 댓글 수" value={searchCommentVisitCount} min={1} onChange={setSearchCommentVisitCount} suffix="개" />
                  <NumberField label="글 사이 간격" value={searchCommentInterval} min={0} onChange={setSearchCommentInterval} suffix="초" />
                </div>

                <CheckboxField
                  checked={searchCommentHeaded}
                  onChange={setSearchCommentHeaded}
                  accent="accent-blue-600"
                  title="브라우저 화면 표시"
                  description="검색 댓글 진행 과정을 직접 확인합니다."
                />

                <CheckboxField
                  checked={searchCommentAi}
                  onChange={setSearchCommentAi}
                  accent="accent-violet-600"
                  title="AI 맞춤 댓글"
                  description="글 내용을 읽고 그 글에 맞는 자연스러운 댓글을 생성합니다. 생성 실패 시 공용 문구 리스트를 사용합니다."
                />

                {autoRunBox("neighbor-search-comment", "accent-blue-600", {
                  keyword: true,
                  extraNote: "자동실행 직전에 키워드를 선정하며, 선정하지 못하면 이 패널에 저장한 키워드를 사용합니다.",
                })}

                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-950/60">
                  <div className="text-sm">
                    <div className="font-semibold">수동 검색 댓글 계획</div>
                    <div className="mt-1 text-xs text-zinc-500">
                      키워드 `{selectedKeyword}` · 댓글 {targetRangeLabel(searchCommentVisitCount)}개 중 랜덤 목표 도달까지 · {searchCommentAi ? "AI 맞춤 댓글" : "템플릿 랜덤"} · 글 사이{" "}
                      {intervalRangeLabel(searchCommentInterval, INTERVAL_JITTER_MS)} 랜덤 간격
                    </div>
                    {!searchCommentAi && (
                      <div className="mt-1 text-xs font-semibold text-amber-600 dark:text-amber-500">
                        ⚠ AI 맞춤 댓글이 꺼져 있어 공용 문구 리스트만 반복됩니다.
                      </div>
                    )}
                  </div>
                  <RunButton
                    running={searchComment.running}
                    onStart={() => {
                      searchComment.start({
                        keyword: selectedKeyword,
                        visitCount: searchCommentVisitCount,
                        commentTemplates,
                        aiComment: searchCommentAi,
                        intervalSeconds: searchCommentInterval,
                        headed: searchCommentHeaded,
                      });
                      refreshStatus();
                    }}
                    onCancel={searchComment.cancel}
                    idleText="댓글 작성 시작"
                    runningText="댓글 작성 진행 중"
                    colorClass="bg-blue-600"
                    {...disabledFor(searchComment.running)}
                  />
                </div>
                {(searchComment.running || searchComment.logs.length > 0) && (
                  <div>
                    <ProgressBoard
                      doneLabel="댓글"
                      done={searchCommentProgress.commented}
                      target={searchCommentVisitCount}
                      plan={searchComment.plan}
                      wait={searchComment.wait}
                      barClass="bg-blue-500"
                      stats={[
                        { label: "방문", value: searchCommentHandled },
                        { label: "댓글", value: searchCommentProgress.commented, tone: "emerald" },
                        { label: "건너뜀", value: searchCommentProgress.skipped },
                        { label: "실패", value: searchCommentProgress.failed, tone: "red" },
                      ]}
                    />
                    <LogViewer title="검색 댓글 진행 로그" logs={searchComment.logs} notice={searchComment.notice} connection={searchComment.connection} />
                  </div>
                )}
              </div>
            </Panel>
          </div>
          </div>
          )}
          </div>
        </section>
      </main>
    </div>
  );
}

function NeighborTabNav({ active, onChange }: { active: NeighborTab; onChange: (tab: NeighborTab) => void }) {
  function moveFocus(current: NeighborTab, key: string) {
    const index = NEIGHBOR_TABS.findIndex((tab) => tab.key === current);
    let nextIndex: number | null = null;
    if (key === "ArrowRight") nextIndex = (index + 1) % NEIGHBOR_TABS.length;
    if (key === "ArrowLeft") nextIndex = (index - 1 + NEIGHBOR_TABS.length) % NEIGHBOR_TABS.length;
    if (key === "Home") nextIndex = 0;
    if (key === "End") nextIndex = NEIGHBOR_TABS.length - 1;
    if (nextIndex === null) return;
    const next = NEIGHBOR_TABS[nextIndex];
    onChange(next.key);
    requestAnimationFrame(() => document.getElementById(`neighbor-tab-${next.key}`)?.focus());
  }

  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-2 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5" role="tablist" aria-label="이웃 자동화 기능">
        {NEIGHBOR_TABS.map((tab) => {
          const selected = active === tab.key;
          return (
            <button
              key={tab.key}
              id={`neighbor-tab-${tab.key}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`neighbor-panel-${tab.key}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => onChange(tab.key)}
              onKeyDown={(event) => {
                if (["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) {
                  event.preventDefault();
                  moveFocus(tab.key, event.key);
                }
              }}
              className={`rounded-xl px-3 py-3 text-left transition ${
                selected
                  ? "bg-zinc-900 text-white shadow-sm dark:bg-zinc-100 dark:text-zinc-950"
                  : "bg-zinc-50 text-zinc-600 hover:bg-zinc-100 dark:bg-zinc-950/60 dark:text-zinc-300 dark:hover:bg-zinc-800"
              }`}
            >
              <span className="block text-sm font-bold">{tab.label}</span>
              <span className={`mt-0.5 block text-[11px] ${selected ? "text-zinc-300 dark:text-zinc-600" : "text-zinc-400"}`}>{tab.description}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NeighborOverview({
  status,
  running,
  selectedKeyword,
  autoRunEnabled,
  logs,
}: {
  status: NeighborStatus | null;
  running: string | null;
  selectedKeyword: string;
  autoRunEnabled: number | null;
  logs: number;
}) {
  const stats = [
    { label: "선택 키워드", value: selectedKeyword || "-", desc: "신청·검색 하트·검색 댓글에 적용" },
    { label: "오늘 신청", value: status ? `${status.todayRequested}/${status.dailyLimit}` : "-", desc: "서로이웃 신청 성공 기준" },
    { label: "실행 상태", value: status?.runningLabel ?? "대기", desc: running || "현재 실행 중인 이웃 자동화 없음" },
    { label: "7일 하트", value: `${status?.activitySummary?.likes7d ?? 0}개`, desc: `이웃 ${status?.activitySummary?.feedLikes7d ?? 0} · 검색 ${status?.activitySummary?.searchLikes7d ?? 0}` },
    { label: "7일 댓글", value: `${status?.activitySummary?.comments7d ?? 0}개`, desc: `이웃 ${status?.activitySummary?.neighborComments7d ?? 0} · 검색 ${status?.activitySummary?.searchComments7d ?? 0}` },
    { label: "자동실행 ON", value: autoRunEnabled === null ? "확인 중" : `${autoRunEnabled}/5`, desc: `최근 화면 로그 ${logs}개` },
  ];
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
        {stats.map((item) => (
          <div key={item.label} className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
            <div className="text-xs font-semibold text-zinc-500">{item.label}</div>
            <div className="mt-2 truncate text-xl font-black tracking-tight text-zinc-950 dark:text-zinc-50">{item.value}</div>
            <div className="mt-2 text-[11px] leading-relaxed text-zinc-500">{item.desc}</div>
          </div>
        ))}
      </div>
      {status?.activitySummary && (status.activitySummary.failedComments7d > 0 || status.activitySummary.skippedComments7d > 0 || status.activitySummary.recentSkips.length > 0) && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          <div className="font-bold">최근 7일 댓글 제외/실패 요약</div>
          <div className="mt-1 text-xs opacity-80">스킵 {status.activitySummary.skippedComments7d}건 · 실패 {status.activitySummary.failedComments7d}건</div>
          {status.activitySummary.recentSkips.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {status.activitySummary.recentSkips.map((item) => (
                <span key={`${item.source}-${item.message}`} className="rounded bg-white/70 px-2 py-1 text-[11px] dark:bg-black/20">
                  {item.source === "search" ? "검색" : "이웃"} · {item.message} {item.count}건
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function likeLogFormatter(type: string, data: Record<string, unknown>): string | null {
  if (type === "start") {
    return data.keyword ? `'${data.keyword}' 검색 하트 시작: 목표 ${data.targetCount}개` : `하트 작업 시작: 목표 ${data.targetCount}개`;
  }
  if (type === "step") return `단계: ${data.message}`;
  if (type === "result") return `결과: ${statusLabel(String(data.status))} - ${data.message}`;
  if (type === "error") return `오류: ${data.message}`;
  if (type === "cancelled") return "진행 취소됨";
  if (type === "done") return "작업 완료";
  return null;
}

function commentLogFormatter(type: string, data: Record<string, unknown>): string | null {
  if (type === "start") return data.keyword ? `'${data.keyword}' 검색 댓글 시작` : "댓글 작업 시작";
  if (type === "step") return `단계: ${data.message}`;
  if (type === "candidate") return `후보 ${data.index}: ${data.blogId}`;
  if (type === "result") return `결과: ${statusLabel(String(data.status))} - ${data.message}`;
  if (type === "error") return `오류: ${data.message}`;
  if (type === "cancelled") return "진행 취소됨";
  if (type === "done") return "작업 완료";
  return null;
}

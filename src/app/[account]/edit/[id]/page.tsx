"use client";

import { accountHref, apiFetch, apiUrl, useAccount } from "@/lib/account-client";
import { use, useDeferredValue, useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { consumeSseResponse } from "@/lib/sse-client";
import { extractBodyIntro } from "@/lib/body-intro";
import type { ContentStudioSelection } from "@/lib/content-studio";
import type { SectionStructurePlan } from "@/lib/topic-universe";
import {
  ArrowLeft,
  Save,
  CheckCircle2,
  ImageIcon,
  X,
  RefreshCw,
} from "lucide-react";

interface DraftFull {
  id: number;
  topic_id: number;
  title: string;
  body_md: string;
  tags: string;
  meta_description: string;
  tistory_category: string;
  topic_title: string;
  keyword: string | null;
  topic_category: string;
  topic_status: string;
  quality_report: string | null;
  title_candidates: string | null;
  generation_choices: string | null;
  experience_metadata: ExperienceMetadata | null;
}

interface ExperienceMetadata {
  archetype: string;
  label: string;
  outcomeTone: string;
  introDirection: string;
  bodyMoments: string[];
  closingDirection: string;
  detailAxes: string[];
  avoidPhrases: string[];
  structure: {
    id: string;
    label: string;
    h2Count: number;
    quoteCount: number;
    preClosingChecklist: boolean;
    closingRequired: boolean;
    imageForEveryNonClosingH2: boolean;
    sectionPlan?: SectionStructurePlan;
  };
}

interface TitleCandidate {
  title: string;
  score: number;
  reason: string;
}

interface QualityReport {
  overallScore: number;
  titleScore: number;
  hookScore: number;
  safetyScore: number;
  readabilityScore: number;
  titleCandidates: TitleCandidate[];
  checks: { label: string; status: "good" | "warn" | "bad"; message: string }[];
  recommendations?: string[];
}

// 이미지 슬롯 — 대표(sectionIndex=-1) + 소제목별(0..).
interface BodyImageSection {
  sectionIndex: number;
  heading: string;
  imageUrl: string | null;
  status: "pending" | "done" | "failed";
  error?: string | null;
  modelUsed?: string | null;
  fallbackFrom?: string | null;
  quality?: { score: number; status: "good" | "warn" | "bad"; reasons: string[] } | null;
}

interface ImageQualityReport {
  overallScore: number;
  status: "good" | "warn" | "bad";
  items: { sectionIndex: number; score: number; status: "good" | "warn" | "bad"; reasons: string[] }[];
  recommendations: string[];
}

// 저장 대상 필드만 직렬화 — 마지막 저장본과 비교해 '저장 안 된 수정'을 판단한다.
function editableSnapshot(d: DraftFull): string {
  return JSON.stringify({
    title: d.title,
    body_md: d.body_md,
    tags: d.tags,
    meta_description: d.meta_description,
    tistory_category: d.tistory_category,
  });
}

export default function EditPage({ params }: { params: Promise<{ account: string; id: string }> }) {
  const { id } = use(params);
  const account = useAccount();
  const [draft, setDraft] = useState<DraftFull | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [zoomUrl, setZoomUrl] = useState<string | null>(null);
  const [images, setImages] = useState<BodyImageSection[] | null>(null);
  const [imageQuality, setImageQuality] = useState<ImageQualityReport | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [imgGenerating, setImgGenerating] = useState(false);
  const [imgRegen, setImgRegen] = useState<Set<number>>(new Set());
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  // 검토 완료 후 대시보드로 이동할 때는 저장을 마쳤으니 '나가기' 경고를 띄우지 않는다.
  const leavingRef = useRef(false);
  const deferredBody = useDeferredValue(draft?.body_md ?? "");
  const quality = parseQualityReport(draft?.quality_report);
  const generationChoices = parseGenerationChoices(draft?.generation_choices);

  useEffect(() => {
    apiFetch(`/api/drafts/${id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`초안 조회 실패: HTTP ${r.status}`);
        return r.json();
      })
      .then((d: DraftFull) => {
        setDraft(d);
        setSavedSnapshot(editableSnapshot(d));
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : String(err)));
    // 이미지(대표 + 소제목별) 조회
    apiFetch(`/api/drafts/${id}/body-images`, { method: "GET" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`이미지 조회 실패: HTTP ${r.status}`);
        return r.json();
      })
      .then((data: { sections: BodyImageSection[]; quality?: ImageQualityReport }) => {
        if (Array.isArray(data.sections)) setImages(data.sections);
        if (data.quality) setImageQuality(data.quality);
      })
      .catch((err) => setImageError(err instanceof Error ? err.message : String(err)));
  }, [id]);

  const editLocked = draft?.topic_status === "scheduled" || draft?.topic_status === "published";
  const dirty = !!draft && !editLocked && savedSnapshot !== null && editableSnapshot(draft) !== savedSnapshot;

  // 저장하지 않은 수정이 있으면 탭 닫기·새로고침 전에 브라우저 경고를 띄운다.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (leavingRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // 대표 + 소제목 이미지 전체 생성 (SSE)
  async function generateImages() {
    setImgGenerating(true);
    setImageError(null);
    try {
      const res = await apiFetch(`/api/drafts/${id}/thumbnails`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `이미지 생성 실패: HTTP ${res.status}`);
      }
      await consumeSseResponse(res, ({ type, data }) => {
        if (type === "image") {
          const image = data as BodyImageSection;
          setImages((prev) => {
            const list = prev ? [...prev] : [];
            const index = list.findIndex((section) => section.sectionIndex === image.sectionIndex);
            if (index >= 0) list[index] = { ...list[index], ...image };
            else list.push(image);
            return list.sort((a, b) => a.sectionIndex - b.sectionIndex);
          });
        } else if (type === "partial") {
          setImageError((data as { message?: string }).message ?? "일부 본문 이미지 생성에 실패했습니다.");
        } else if (type === "error") {
          throw new Error((data as { message?: string }).message ?? "이미지 생성에 실패했습니다.");
        }
      });
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImgGenerating(false);
      // 최종 상태 동기화
      apiFetch(`/api/drafts/${id}/body-images`)
        .then(async (r) => {
          if (!r.ok) throw new Error(`이미지 상태 동기화 실패: HTTP ${r.status}`);
          return r.json();
        })
        .then((data: { sections: BodyImageSection[]; quality?: ImageQualityReport }) => {
          if (Array.isArray(data.sections)) setImages(data.sections);
          if (data.quality) setImageQuality(data.quality);
        })
        .catch((err) => setImageError(err instanceof Error ? err.message : String(err)));
    }
  }

  async function regenerateImage(sectionIndex: number) {
    setImgRegen((prev) => new Set(prev).add(sectionIndex));
    setImageError(null);
    try {
      const res = await apiFetch(
        `/api/drafts/${id}/body-images/regenerate?section=${sectionIndex}`,
        { method: "POST" }
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `이미지 재생성 실패: HTTP ${res.status}`);
      }
      const updated = (await res.json()) as BodyImageSection;
      setImages((prev) =>
        (prev ?? []).map((s) =>
          s.sectionIndex === sectionIndex ? { ...s, ...updated } : s
        )
      );
    } catch (err) {
      setImageError(err instanceof Error ? err.message : String(err));
    } finally {
      setImgRegen((prev) => {
        const next = new Set(prev);
        next.delete(sectionIndex);
        return next;
      });
    }
  }

  async function save(silent = false): Promise<boolean> {
    if (!draft) return false;
    // 저장과 검토 완료(안에서 save(true)를 부름)가 겹쳐 PATCH가 두 번 나가지 않게 한다.
    if (!silent && (saving || completing)) return false;
    if (!silent) setSaving(true);
    setSaveError(null);
    const payload = editableSnapshot(draft);
    try {
      const res = await apiFetch(`/api/drafts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: payload,
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `저장 실패: HTTP ${res.status}`);
      }
      const data = (await res.json().catch(() => ({}))) as Partial<DraftFull>;
      if (data.quality_report || data.title_candidates || "experience_metadata" in data) {
        setDraft((prev) => prev ? {
          ...prev,
          quality_report: data.quality_report ?? prev.quality_report,
          title_candidates: data.title_candidates ?? prev.title_candidates,
          experience_metadata: data.experience_metadata === undefined ? prev.experience_metadata : data.experience_metadata,
        } : prev);
      }
      const imageRes = await apiFetch(`/api/drafts/${id}/body-images`, { method: "GET" });
      if (imageRes.ok) {
        const imageData = (await imageRes.json()) as { sections?: BodyImageSection[]; quality?: ImageQualityReport };
        if (Array.isArray(imageData.sections)) setImages(imageData.sections);
        if (imageData.quality) setImageQuality(imageData.quality);
      }
      setSavedSnapshot(payload);
      setSavedAt(new Date());
      return true;
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (!silent) setSaving(false);
    }
  }

  async function markReviewDone() {
    if (!draft) return;
    if (completing || saving) return;

    // 대표 이미지 미생성 가드 — 발행 시 맨 앞 이미지로 쓰임
    const rep = (images ?? []).find((s) => s.sectionIndex === -1);
    if (!rep || rep.status !== "done" || !rep.imageUrl) {
      setCompleteError("대표 이미지를 먼저 생성해주세요. (이미지 생성 버튼)");
      return;
    }

    const missingBodyImages = (images ?? []).filter(
      (s) => s.sectionIndex >= 0 && (s.status !== "done" || !s.imageUrl)
    );
    if (missingBodyImages.length > 0) {
      setCompleteError(`본문 이미지 ${missingBodyImages.length}개가 실패했거나 누락되었습니다. 먼저 이미지를 생성해주세요.`);
      return;
    }

    setCompleting(true);
    setCompleteError(null);
    try {
      const saved = await save(true);
      if (!saved) {
        // 실제 사유는 save()가 saveError로 보여준다 — 여기서 덮으면 무엇이 문제인지 안 보인다.
        setCompleting(false);
        return;
      }
      const res = await apiFetch(`/api/topics/${draft.topic_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; reasons?: string[] };
        throw new Error(data.reasons?.join(" ") ?? data.error ?? `상태 전환 실패: HTTP ${res.status}`);
      }
      // 전체 이동으로 대시보드의 클라이언트 주제 상태를 새로 받는다.
      leavingRef.current = true;
      window.location.href = accountHref(account);
    } catch (err) {
      setCompleteError(err instanceof Error ? err.message : String(err));
      setCompleting(false);
    }
  }


  if (loadError) {
    return <div className="p-8 text-red-600 dark:text-red-400">{loadError}</div>;
  }

  if (!draft) {
    return <div className="p-8 text-zinc-500">불러오는 중...</div>;
  }

  // 네이버에 예약 등록됐거나 발행된 글은 서버가 수정을 거부한다(409). 검토 완료는 이미 지난 단계라 버튼을 숨기고 이유를 보여준다.
  const locked = editLocked;

  return (
    <div className="flex min-h-screen flex-col bg-zinc-50 pb-24 dark:bg-zinc-950 sm:pb-0">
      <header className="sticky top-0 z-30 border-b bg-white/95 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/95">
        <div className="mx-auto flex max-w-[1600px] items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <Link
              href={accountHref(account)}
              onClick={(e) => {
                if (dirty && !confirm("저장하지 않은 수정이 있습니다. 저장하지 않고 나갈까요?")) e.preventDefault();
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
            >
              <ArrowLeft className="h-4 w-4" /> 홈으로
            </Link>
            <span className="text-xs text-zinc-400">|</span>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-zinc-500">{draft.topic_category}</div>
              <div className="hidden truncate text-[11px] text-zinc-400 sm:block">초안 {draft.id} · {draft.keyword ?? "키워드 없음"}</div>
            </div>
          </div>
          <div className={`hidden items-center gap-2 ${locked ? "" : "sm:flex"}`}>
            {dirty ? (
              <span className="text-[11px] text-amber-600 dark:text-amber-400">저장 안 된 수정 있음</span>
            ) : savedAt && (
              <span className="text-[11px] text-zinc-400">
                저장됨 {savedAt.toLocaleTimeString()}
              </span>
            )}
            <button
              onClick={() => save()}
              disabled={saving || completing}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <Save className="h-3.5 w-3.5" /> {saving ? "저장 중..." : "저장"}
            </button>
            <button
              onClick={markReviewDone}
              disabled={completing || saving}
              className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
              title="검토 완료로 표시 — 대시보드 '예약 등록' 버튼이 이 글을 네이버에 자동으로 예약 등록합니다."
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {completing ? "처리 중..." : "검토 완료"}
            </button>
          </div>
        </div>
        {(completeError || saveError || imageError) && (
          <div className="mx-auto max-w-[1600px] px-4 pb-3">
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200" role="alert">
              {completeError ?? saveError ?? imageError}
            </div>
          </div>
        )}
        {locked && (
          <div className="mx-auto max-w-[1600px] px-4 pb-3">
            <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-relaxed text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200" role="status">
              {draft.topic_status === "scheduled"
                ? "네이버에 예약 등록된 글이라 검토 완료·저장할 필요가 없습니다. 예약 시각에 자동 발행됩니다. 내용을 고치려면 네이버 블로그 글 관리의 예약 글에서 직접 수정하세요."
                : "이미 발행된 글이라 여기서는 수정할 수 없습니다. 내용을 고치려면 네이버 블로그에서 직접 수정하세요."}
            </div>
          </div>
        )}
      </header>

      <div className="border-b bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950">
        <div className="mx-auto grid max-w-[1600px] gap-4 px-4 py-4 xl:grid-cols-[minmax(0,1fr)_460px]">
          <div className="space-y-4">
            <SeoPanel draft={draft} onChange={(patch) => setDraft({ ...draft, ...patch })} />
            <ImagePanel
              sections={images}
              quality={imageQuality}
              generating={imgGenerating}
              regenerating={imgRegen}
              onGenerate={generateImages}
              onRegenerate={regenerateImage}
              onZoom={(url) => setZoomUrl(url)}
            />
          </div>
          <div className="space-y-4">
            <ExperiencePlanPanel metadata={draft.experience_metadata} />
            <StructurePlanPanel plan={draft.experience_metadata?.structure.sectionPlan} bodyMd={draft.body_md} />
            <GenerationChoicesPanel choices={generationChoices} draft={draft} />
            <QualityPanel
              report={quality}
              onUseTitle={(title) => setDraft({ ...draft, title })}
            />
          </div>
          {zoomUrl && <ImageLightbox url={zoomUrl} onClose={() => setZoomUrl(null)} />}
        </div>
      </div>

      <main className="mx-auto grid w-full max-w-[1600px] flex-1 grid-cols-1 gap-4 px-4 py-4 lg:grid-cols-2">
        <section className="min-h-[55vh] overflow-y-auto rounded-2xl border bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900 lg:max-h-[calc(100vh-420px)]">
          <div className="mb-4 flex items-center justify-between gap-3 border-b border-zinc-100 pb-3 dark:border-zinc-800">
            <h2 className="text-sm font-bold text-zinc-800 dark:text-zinc-100">미리보기</h2>
            <span className="text-[11px] text-zinc-400">네이버 발행 전 본문 흐름 확인</span>
          </div>
          <article className="prose prose-zinc max-w-none dark:prose-invert prose-headings:tracking-tight prose-pre:bg-zinc-100 dark:prose-pre:bg-zinc-800">
            <h1>{draft.title}</h1>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{deferredBody}</ReactMarkdown>
          </article>
        </section>

        <section className="min-h-[55vh] overflow-hidden rounded-2xl border bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900 lg:max-h-[calc(100vh-420px)]">
          <div className="flex items-center justify-between gap-3 border-b border-zinc-100 px-5 py-3 dark:border-zinc-800">
            <h2 className="text-sm font-bold text-zinc-800 dark:text-zinc-100">마크다운 편집</h2>
            <span className="text-[11px] text-zinc-400">저장 시 품질 체크 갱신</span>
          </div>
          <textarea
            aria-label="마크다운 본문"
            value={draft.body_md}
            onChange={(e) => setDraft({ ...draft, body_md: e.target.value })}
            className="min-h-[55vh] w-full resize-none bg-transparent p-5 font-mono text-sm leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-500 lg:h-[calc(100%-45px)] lg:min-h-0"
            spellCheck={false}
          />
        </section>
      </main>
      {!locked && <MobileActionBar
        saving={saving}
        completing={completing}
        savedAt={savedAt}
        onSave={() => save()}
        onComplete={markReviewDone}
      />}
    </div>
  );
}

function SeoPanel({ draft, onChange }: { draft: DraftFull; onChange: (patch: Partial<DraftFull>) => void }) {
  const metaLength = draft.meta_description?.length ?? 0;
  const tagCount = draft.tags ? draft.tags.split(",").map((tag) => tag.trim()).filter(Boolean).length : 0;
  return (
    <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">SEO와 발행 정보</h2>
          <p className="mt-1 text-xs text-zinc-500">제목, 설명, 태그를 한 번에 확인합니다.</p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px] text-zinc-500">
          <span className="rounded bg-zinc-100 px-2 py-1 dark:bg-zinc-800">메타 {metaLength}자</span>
          <span className="rounded bg-zinc-100 px-2 py-1 dark:bg-zinc-800">태그 {tagCount}개</span>
        </div>
      </div>
      <div className="grid gap-3">
        <label className="grid gap-1.5">
          <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">제목</span>
          <input
            value={draft.title}
            onChange={(e) => onChange({ title: e.target.value })}
            placeholder="제목"
            className="rounded-xl border border-zinc-200 bg-white px-3 py-3 text-xl font-black tracking-tight outline-none focus:border-emerald-400 dark:border-zinc-700 dark:bg-zinc-950"
          />
        </label>
        <label className="grid gap-1.5">
          <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">글 요약 메모</span>
          <textarea
            value={draft.meta_description}
            onChange={(e) => onChange({ meta_description: e.target.value })}
            placeholder="검토용 글 요약 (네이버 발행에는 전달되지 않음)"
            rows={2}
            className="resize-none rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm leading-relaxed outline-none focus:border-emerald-400 dark:border-zinc-700 dark:bg-zinc-950"
          />
        </label>
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_260px]">
          <label className="grid gap-1.5">
            <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">태그</span>
            <input
              value={draft.tags}
              onChange={(e) => onChange({ tags: e.target.value })}
              placeholder="태그1,태그2,태그3"
              className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-400 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </label>
          <label className="grid gap-1.5">
            <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">카테고리</span>
            <input
              value={draft.tistory_category}
              onChange={(e) => onChange({ tistory_category: e.target.value })}
              placeholder="카테고리"
              className="rounded-xl border border-zinc-200 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-400 dark:border-zinc-700 dark:bg-zinc-950"
            />
          </label>
        </div>
      </div>
    </section>
  );
}

function parseQualityReport(raw: string | null | undefined): QualityReport | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as QualityReport;
    return parsed && Array.isArray(parsed.checks) ? parsed : null;
  } catch {
    return null;
  }
}

function parseGenerationChoices(raw: string | null | undefined): ContentStudioSelection | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ContentStudioSelection> | null;
    if (
      !parsed || parsed.schemaVersion !== 1 || typeof parsed.model !== "string" ||
      typeof parsed.fallback !== "boolean" || !Array.isArray(parsed.titles) || !Array.isArray(parsed.intros) ||
      !parsed.titles.every((candidate) => candidate && typeof candidate.id === "string" && typeof candidate.text === "string" && typeof candidate.archetype === "string" && typeof candidate.score === "number" && Array.isArray(candidate.reasons)) ||
      !parsed.intros.every((candidate) => candidate && typeof candidate.id === "string" && typeof candidate.assembled === "string" && typeof candidate.archetype === "string" && typeof candidate.score === "number" && Array.isArray(candidate.reasons)) ||
      typeof parsed.selectedTitleId !== "string" || typeof parsed.selectedTitle !== "string" ||
      typeof parsed.selectedTitleArchetype !== "string" || typeof parsed.selectedIntroId !== "string" ||
      typeof parsed.selectedIntro !== "string" || typeof parsed.selectedIntroArchetype !== "string" ||
      (parsed.fallbackReason !== null && typeof parsed.fallbackReason !== "string")
    ) return null;
    return parsed as ContentStudioSelection;
  } catch {
    return null;
  }
}

function scoreTone(score: number): string {
  if (score >= 80) return "text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-950";
  if (score >= 60) return "text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-950";
  return "text-red-700 bg-red-50 dark:text-red-300 dark:bg-red-950";
}

function checkTone(status: "good" | "warn" | "bad"): string {
  if (status === "good") return "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200";
  if (status === "warn") return "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200";
  return "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200";
}

function ExperiencePlanPanel({ metadata }: { metadata: ExperienceMetadata | null }) {
  if (!metadata) return null;
  const structure = metadata.structure;
  return (
    <aside className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">경험 구성</h2>
          <p className="mt-1 text-xs text-zinc-500">Blueprint에서 확정된 읽기 전용 작성 계약입니다.</p>
        </div>
        <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
          {metadata.label} · {metadata.outcomeTone}
        </span>
      </div>
      <dl className="grid gap-3 text-xs sm:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
        <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
          <dt className="mb-1 font-bold text-zinc-500">도입 방향</dt>
          <dd className="leading-relaxed text-zinc-700 dark:text-zinc-300">{metadata.introDirection}</dd>
        </div>
        <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
          <dt className="mb-1 font-bold text-zinc-500">본문 장면 2개</dt>
          <dd className="space-y-1 leading-relaxed text-zinc-700 dark:text-zinc-300">
            {metadata.bodyMoments.slice(0, 2).map((moment, index) => <div key={moment}>{index + 1}. {moment}</div>)}
          </dd>
        </div>
        <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
          <dt className="mb-1 font-bold text-zinc-500">마무리 방향</dt>
          <dd className="leading-relaxed text-zinc-700 dark:text-zinc-300">{metadata.closingDirection}</dd>
        </div>
        <div className="rounded-xl bg-zinc-50 p-3 dark:bg-zinc-950">
          <dt className="mb-1 font-bold text-zinc-500">피할 표현</dt>
          <dd className="leading-relaxed text-zinc-700 dark:text-zinc-300">{metadata.avoidPhrases.join(" / ")}</dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300">
        <span className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">{structure.label}</span>
        <span className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">H2 {structure.h2Count}개</span>
        <span className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">quote {structure.quoteCount}개</span>
        <span className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">체크리스트 {structure.preClosingChecklist ? "필수" : "선택"}</span>
        <span className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">마무리 {structure.closingRequired ? "필수" : "선택"}</span>
        <span className="rounded-md border border-zinc-200 px-2 py-1 dark:border-zinc-700">비마무리 이미지 {structure.imageForEveryNonClosingH2 ? structure.h2Count - 1 : 0}장</span>
      </div>
    </aside>
  );
}

function StructurePlanPanel({ plan, bodyMd }: { plan: SectionStructurePlan | undefined; bodyMd: string }) {
  if (!plan) return null;
  const actualHeadings = [...bodyMd.matchAll(/^##\s+(.+)$/gm)].map((match) => match[1].trim());
  // 계획의 H2 제목은 역할 예시라 본문 소제목은 주제에 맞게 달라진다 — 섹션 수나 마무리 위치가 바뀌었을 때만 편집으로 본다.
  const edited = actualHeadings.length !== plan.sections.length || actualHeadings.at(-1) !== plan.sections.at(-1)?.heading;
  return (
    <aside className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">H2 구조 계획</h2>
          <p className="mt-1 text-xs text-zinc-500">경험·인용구·이미지 역할을 섹션별로 조립한 읽기 전용 계약입니다.</p>
        </div>
        <div className="flex gap-1.5 text-[11px]">
          <span className="rounded-full bg-zinc-100 px-2.5 py-1 font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">{plan.archetypeId}</span>
          {edited && <span className="rounded-full bg-blue-50 px-2.5 py-1 font-bold text-blue-700 dark:bg-blue-950 dark:text-blue-300">구조 편집됨</span>}
        </div>
      </div>
      <ol className="space-y-2">
        {plan.sections.map((section) => (
          <li key={`${section.index}:${section.heading}`} className="rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-xs dark:border-zinc-800 dark:bg-zinc-950">
            <div className="flex items-start gap-2">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-zinc-200 text-[10px] font-black text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">{section.index + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="font-bold text-zinc-800 dark:text-zinc-100">## {actualHeadings[section.index] ?? section.heading}</div>
                {actualHeadings[section.index] && actualHeadings[section.index] !== section.heading && (
                  <p className="mt-0.5 text-[11px] text-zinc-400">역할 예시: {section.heading}</p>
                )}
                <p className="mt-1 leading-relaxed text-zinc-500 dark:text-zinc-400">{section.purpose}</p>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5 text-[10px] text-zinc-600 dark:text-zinc-300">
              <span className="rounded border border-zinc-200 px-1.5 py-0.5 dark:border-zinc-700">{section.phase}</span>
              <span className="rounded border border-zinc-200 px-1.5 py-0.5 dark:border-zinc-700">quote {section.quoteCount}</span>
              {section.experienceMoment && <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">경험 장면</span>}
              {section.checklist && <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-amber-700 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">체크리스트</span>}
              {section.imageRole && <span className="rounded border border-zinc-200 px-1.5 py-0.5 dark:border-zinc-700">이미지 {section.imageRole}</span>}
            </div>
          </li>
        ))}
      </ol>
    </aside>
  );
}

function GenerationChoicesPanel({ choices, draft }: { choices: ContentStudioSelection | null; draft: DraftFull }) {
  if (!choices) return null;
  const selectedTitle = choices.titles.find((candidate) => candidate.id === choices.selectedTitleId);
  const selectedIntro = choices.intros.find((candidate) => candidate.id === choices.selectedIntroId);
  const currentIntro = extractBodyIntro(draft.body_md);
  const editedAfterGeneration = draft.title !== choices.selectedTitle || currentIntro?.trim() !== choices.selectedIntro.trim();

  return (
    <aside className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">Content Studio 선택</h2>
          <p className="mt-1 text-xs text-zinc-500">생성 시 확정된 제목과 도입 후보 기록입니다.</p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px]">
          <span className="rounded-full bg-zinc-100 px-2.5 py-1 font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">{choices.model}</span>
          {choices.fallback && <span className="rounded-full bg-amber-50 px-2.5 py-1 font-bold text-amber-700 dark:bg-amber-950 dark:text-amber-300">fallback</span>}
          {editedAfterGeneration && <span className="rounded-full bg-blue-50 px-2.5 py-1 font-bold text-blue-700 dark:bg-blue-950 dark:text-blue-300">생성 후 편집됨</span>}
        </div>
      </div>
      {choices.fallback && choices.fallbackReason && (
        <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          fallback 사유: {choices.fallbackReason}
        </p>
      )}
      <div className="grid gap-3 text-xs">
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-900 dark:bg-emerald-950/40">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="font-bold text-emerald-800 dark:text-emerald-200">선택 제목 · {choices.selectedTitleArchetype}</span>
            {selectedTitle && <span className="font-black text-emerald-700 dark:text-emerald-300">{selectedTitle.score}점</span>}
          </div>
          <p className="font-semibold leading-relaxed text-zinc-800 dark:text-zinc-100">{choices.selectedTitle}</p>
          {selectedTitle && <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-500">{selectedTitle.reasons.join(" / ") || "점수 사유 없음"}</p>}
        </div>
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3 dark:border-emerald-900 dark:bg-emerald-950/40">
          <div className="mb-1 font-bold text-emerald-800 dark:text-emerald-200">선택 도입 · {choices.selectedIntroArchetype}</div>
          <p className="line-clamp-4 whitespace-pre-line leading-relaxed text-zinc-700 dark:text-zinc-300">{selectedIntro?.assembled ?? choices.selectedIntro}</p>
        </div>
      </div>
      <div className="mt-3 space-y-2">
        <details className="rounded-xl border border-zinc-200 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950">
          <summary className="cursor-pointer px-3 py-2 text-xs font-bold text-zinc-700 dark:text-zinc-200">전체 제목 후보 {choices.titles.length}개</summary>
          <div className="space-y-1.5 border-t border-zinc-200 p-2 dark:border-zinc-800">
            {choices.titles.map((candidate) => {
              const selected = candidate.id === choices.selectedTitleId;
              return <div key={candidate.id} className={`rounded-lg border px-2.5 py-2 text-[11px] ${selected ? "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100" : "border-zinc-200 bg-white text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"}`}>
                <div className="flex justify-between gap-2"><span className="font-semibold">{candidate.text}</span><span className="shrink-0 font-bold">{candidate.score}</span></div>
                <div className="mt-1 text-zinc-400">{candidate.archetype}{selected ? " · 선택됨" : ""} · {candidate.reasons.join(" / ") || "점수 사유 없음"}</div>
              </div>;
            })}
          </div>
        </details>
        <details className="rounded-xl border border-zinc-200 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-950">
          <summary className="cursor-pointer px-3 py-2 text-xs font-bold text-zinc-700 dark:text-zinc-200">전체 도입 후보 {choices.intros.length}개</summary>
          <div className="space-y-1.5 border-t border-zinc-200 p-2 dark:border-zinc-800">
            {choices.intros.map((candidate) => {
              const selected = candidate.id === choices.selectedIntroId;
              return <div key={candidate.id} className={`rounded-lg border px-2.5 py-2 text-[11px] ${selected ? "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100" : "border-zinc-200 bg-white text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"}`}>
                <div className="mb-1 flex justify-between gap-2"><span className="font-bold">{candidate.archetype}{selected ? " · 선택됨" : ""}</span><span className="font-bold">{candidate.score}</span></div>
                <p className="whitespace-pre-line leading-relaxed">{candidate.assembled}</p>
              </div>;
            })}
          </div>
        </details>
      </div>
    </aside>
  );
}

function QualityPanel({ report, onUseTitle }: { report: QualityReport | null; onUseTitle: (title: string) => void }) {
  if (!report) return null;
  return (
    <aside className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">품질 체크</h2>
          <p className="mt-1 text-xs text-zinc-500">저장할 때마다 자동 갱신됩니다.</p>
        </div>
        <span className={`rounded-full px-3 py-1 text-sm font-black ${scoreTone(report.overallScore)}`}>종합 {report.overallScore}</span>
      </div>
      <div className="mb-3 grid grid-cols-4 gap-1.5 text-center text-[11px]">
        <div className="rounded-lg bg-zinc-50 px-2 py-2 dark:bg-zinc-950"><div className="font-bold">{report.titleScore}</div><div className="text-zinc-500">제목</div></div>
        <div className="rounded-lg bg-zinc-50 px-2 py-2 dark:bg-zinc-950"><div className="font-bold">{report.hookScore}</div><div className="text-zinc-500">후킹</div></div>
        <div className="rounded-lg bg-zinc-50 px-2 py-2 dark:bg-zinc-950"><div className="font-bold">{report.safetyScore}</div><div className="text-zinc-500">안전</div></div>
        <div className="rounded-lg bg-zinc-50 px-2 py-2 dark:bg-zinc-950"><div className="font-bold">{report.readabilityScore}</div><div className="text-zinc-500">가독성</div></div>
      </div>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {report.checks.map((check) => (
          <span key={check.label} className={`rounded-md border px-2 py-1 text-[11px] ${checkTone(check.status)}`} title={check.message}>
            {check.label}: {check.message}
          </span>
        ))}
      </div>
      {report.recommendations && report.recommendations.length > 0 && (
        <div className="mb-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <div className="mb-1 font-semibold">개선 제안</div>
          {report.recommendations.map((item) => (
            <div key={item}>- {item}</div>
          ))}
        </div>
      )}
      {report.titleCandidates.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {report.titleCandidates.slice(0, 5).map((candidate) => (
            <button
              key={candidate.title}
              type="button"
              onClick={() => onUseTitle(candidate.title)}
              className="rounded-md border border-zinc-200 bg-white px-2 py-1 text-left text-[11px] text-zinc-700 hover:border-emerald-300 hover:bg-emerald-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-emerald-950"
              title={`${candidate.score}점 · ${candidate.reason}`}
            >
              {candidate.title} <span className="text-zinc-400">{candidate.score}</span>
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}

// 이미지 패널 — 대표(sectionIndex=-1) + 소제목별 이미지 나열 + 전체 생성/개별 재생성.
function ImagePanel({
  sections,
  quality,
  generating,
  regenerating,
  onGenerate,
  onRegenerate,
  onZoom,
}: {
  sections: BodyImageSection[] | null;
  quality: ImageQualityReport | null;
  generating: boolean;
  regenerating: Set<number>;
  onGenerate: () => void;
  onRegenerate: (sectionIndex: number) => void;
  onZoom: (url: string) => void;
}) {
  const list = sections ?? [];
  const doneCount = list.filter((s) => s.status === "done" && s.imageUrl).length;
  const failedCount = list.filter((s) => s.status === "failed").length;
  const missingCount = list.filter((s) => s.status !== "done" || !s.imageUrl).length;
  const hasExistingImages = doneCount > 0;
  const qualityByIndex = new Map((quality?.items ?? []).map((item) => [item.sectionIndex, item]));

  return (
    <section className="rounded-2xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        <div className="rounded-lg bg-zinc-100 p-2 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
          <ImageIcon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-bold text-zinc-900 dark:text-zinc-50">이미지</div>
          <div className="text-xs text-zinc-500">
            대표 1장 + 마무리를 제외한 소제목별 1장 · {doneCount}/{list.length}장 준비됨
            {failedCount > 0 && ` · 실패 ${failedCount}`}
            {missingCount > 0 && ` · 누락 ${missingCount}`}
            {quality && ` · 품질 ${quality.overallScore}`}
          </div>
        </div>
        <button
          onClick={onGenerate}
          disabled={generating}
          className="inline-flex items-center gap-1 rounded-lg bg-zinc-900 px-3 py-2 text-xs font-semibold text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
        >
          <RefreshCw className={`h-3 w-3 ${generating ? "animate-spin" : ""}`} />
          {generating ? "생성 중" : hasExistingImages ? "전체 다시 생성" : "이미지 생성"}
        </button>
      </div>
      {list.length === 0 ? (
        <p className="rounded-xl border border-dashed border-zinc-300 py-8 text-center text-sm text-zinc-400 dark:border-zinc-700">
          아직 이미지가 없습니다. &apos;이미지 생성&apos;을 눌러주세요.
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
          {list.map((s) => {
            const busy = regenerating.has(s.sectionIndex) || (generating && s.status !== "done");
            const isRep = s.sectionIndex === -1;
            const q = qualityByIndex.get(s.sectionIndex);
            return (
              <div key={s.sectionIndex} className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-zinc-100 bg-zinc-50 p-2 dark:border-zinc-800 dark:bg-zinc-950/60">
                <div
                  className={`relative aspect-square overflow-hidden rounded-md border bg-zinc-100 dark:bg-zinc-800 ${
                    isRep
                      ? "border-emerald-400 dark:border-emerald-600"
                      : "border-zinc-200 dark:border-zinc-700"
                  }`}
                >
                  {s.imageUrl && s.status === "done" ? (
                    <button
                      type="button"
                      onClick={() => onZoom(s.imageUrl!)}
                      className="group h-full w-full"
                      title="확대"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={apiUrl(s.imageUrl)}
                        alt={s.heading}
                        className="h-full w-full object-cover transition group-hover:brightness-90"
                      />
                    </button>
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-center text-[11px] text-zinc-400">
                      {busy ? "생성 중…" : s.status === "failed" ? "생성 실패" : "이미지 없음"}
                    </div>
                  )}
                  {busy && (
                    <div className="absolute inset-0 flex items-center justify-center bg-white/60 dark:bg-black/50">
                      <RefreshCw className="h-5 w-5 animate-spin text-zinc-600 dark:text-zinc-300" />
                    </div>
                  )}
                  {isRep && (
                    <span className="absolute left-1 top-1 rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      대표
                    </span>
                  )}
                  {q && (
                    <span className={`absolute right-1 top-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-white ${q.status === "good" ? "bg-emerald-600" : q.status === "warn" ? "bg-amber-600" : "bg-red-600"}`} title={q.reasons.join(" / ")}>
                      {q.score}
                    </span>
                  )}
                  {s.status === "done" && s.modelUsed && (
                    <span
                      className={`absolute bottom-1 right-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-white shadow ${
                        s.fallbackFrom ? "bg-orange-600" : "bg-blue-600"
                      }`}
                      title={
                        s.fallbackFrom
                          ? `${s.fallbackFrom} 실패 후 ${s.modelUsed}로 생성됨`
                          : `${s.modelUsed}로 생성됨`
                      }
                    >
                      {modelLabel(s.modelUsed)}{s.fallbackFrom ? " fallback" : ""}
                    </span>
                  )}
                </div>
                <div
                  className="truncate text-[11px] font-medium text-zinc-600 dark:text-zinc-400"
                  title={isRep ? "대표 이미지 (제목 자막 포함)" : s.heading}
                >
                  {isRep ? "대표 이미지" : s.heading}
                </div>
                <button
                  type="button"
                  onClick={() => onRegenerate(s.sectionIndex)}
                  disabled={busy}
                  className="inline-flex items-center justify-center gap-1 rounded-lg border border-zinc-300 bg-white px-2 py-1.5 text-[11px] hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
                >
                  <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                  {busy ? "생성 중" : "다시 생성"}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function MobileActionBar({
  saving,
  completing,
  savedAt,
  onSave,
  onComplete,
}: {
  saving: boolean;
  completing: boolean;
  savedAt: Date | null;
  onSave: () => void;
  onComplete: () => void;
}) {
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t border-zinc-200 bg-white/95 px-4 py-3 shadow-2xl backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/95 sm:hidden">
      <div className="mb-2 min-h-4 text-center text-[11px] text-zinc-400" role="status" aria-live="polite">
        {savedAt ? `저장됨 ${savedAt.toLocaleTimeString()}` : "검토 완료를 누르면 저장도 함께 됩니다."}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={onSave}
          disabled={saving || completing}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3 py-3 text-sm font-semibold text-zinc-800 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
        >
          <Save className="h-4 w-4" /> {saving ? "저장 중" : "저장"}
        </button>
        <button
          type="button"
          onClick={onComplete}
          disabled={completing || saving}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-3 text-sm font-semibold text-white disabled:opacity-50"
        >
          <CheckCircle2 className="h-4 w-4" /> {completing ? "처리 중" : "검토 완료"}
        </button>
      </div>
    </div>
  );
}

function modelLabel(model: string): string {
  return model.replace(/^gpt-image-/, "image-");
}

function ImageLightbox({ url, onClose }: { url: string; onClose: () => void }) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeLightbox = useEffectEvent(onClose);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeLightbox();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      previousFocus?.focus();
    };
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-8"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="생성 이미지 확대 보기"
    >
      <div className="relative max-h-full max-w-3xl" onClick={(e) => e.stopPropagation()}>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onClose}
          aria-label="확대 이미지 닫기"
          className="absolute -right-3 -top-3 rounded-full bg-white p-1.5 text-zinc-900 shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
        >
          <X className="h-4 w-4" />
        </button>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={apiUrl(url)} alt="확대된 생성 이미지" className="max-h-[80vh] rounded-lg object-contain" />
      </div>
    </div>
  );
}

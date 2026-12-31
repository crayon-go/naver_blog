// 네이버 자동 발행 CLI 테스트.
//
// 사용법:
//   tsx scripts/naver-publish.ts --draft 12 --mode draft           # 임시저장만
//   tsx scripts/naver-publish.ts --draft 12 --mode now --headed --stop  # 발행 패널까지 열고 멈춤
//   tsx scripts/naver-publish.ts --draft 12 --mode reserve --at "2026-05-18 08:30" --dry-run
//   tsx scripts/naver-publish.ts --draft 12 --check-only           # 브라우저 실행 없이 입력만 점검
//   tsx scripts/naver-publish.ts --draft 12 --mode reserve --at "2026-05-18 08:30"
//
// 옵션:
//   --draft N      drafts.id (필수)
//   --mode X       draft|now|reserve (기본: draft)
//   --at "..."     예약 시각 (YYYY-MM-DD HH:mm) — reserve 모드 필수
//   --headed       브라우저 화면 띄움
//   --stop         now/reserve 최종 제출 생략 (draft는 실제 임시저장)
//   --dry-run      사전 점검 후 --stop과 동일하게 실행
//   --check-only   브라우저 실행 없이 로컬 입력/파일 점검 (DB 초기화는 수행)
//   --affiliate    예약 발행과 같은 쇼핑 상품 링크(쿠팡파트너스 1개 + 글 맨 위 대가성 문구)를 넣는다
//   --title "..."  제목을 바꿔 올린다(시험 글 표시용)
//   --help         도움말

import "./_account-arg";
import { withNaverCliLock } from "./_naver-cli-lock";
import { db } from "../src/lib/db";
import { blogName, requireBlogId } from "../src/lib/blog-identity";
import { prepareChecklistCard } from "../src/lib/checklist-card";
import { draftImageSlots, draftUsesProductSlots } from "../src/lib/content-track-store";
import { currentAccountKeyOrNull } from "../src/lib/account-context";
import type { BodyImagesPayload } from "../src/lib/db";
import { mdToHtml, bodyImageHeadings } from "../src/lib/markdown";
import { resolveNaverCategoryNo } from "../src/lib/naver-categories";
import { selectRelatedPosts } from "../src/lib/related-posts";
import { publishToNaver, type NaverPublishInput } from "../src/lib/naver-publisher";
import { ensureNaverSession } from "../src/lib/ensure-naver-session";
import { buildBodyBlocks, relatedIntroFor, resolveRepresentativePath } from "../src/lib/naver-worker";
import { ensureDisclosureBanner } from "../src/lib/disclosure-banner";
import { AFFILIATE_DISCLOSURE, prepareAffiliateLinks, type AffiliatePick } from "../src/lib/affiliate-links";
import { extractBodyHeadings } from "../src/lib/markdown";
import { sessionPath } from "../src/lib/data-path";
import fs from "node:fs";

interface CliArgs {
  draft: number;
  mode: "draft" | "now" | "reserve";
  at?: string;
  headed: boolean;
  stop: boolean;
  dryRun: boolean;
  checkOnly: boolean;
  affiliate: boolean;
  title?: string;
}

interface CheckItem {
  label: string;
  status: "ok" | "warn" | "down";
  detail: string;
}

function parseArgs(): CliArgs {
  const argv = process.argv.slice(2);
  const out: Partial<CliArgs> = {
    headed: false,
    stop: false,
    dryRun: false,
    checkOnly: false,
    affiliate: false,
    mode: "draft",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      case "--draft":
        out.draft = Number(argv[++i]);
        break;
      case "--mode":
        out.mode = argv[++i] as CliArgs["mode"];
        break;
      case "--at":
        out.at = argv[++i];
        break;
      case "--headed":
        out.headed = true;
        break;
      case "--stop":
        out.stop = true;
        break;
      case "--dry-run":
        out.dryRun = true;
        out.stop = true;
        break;
      case "--check-only":
        out.checkOnly = true;
        break;
      case "--affiliate":
        out.affiliate = true;
        break;
      case "--title":
        out.title = argv[++i];
        break;
      default:
        console.error("unknown arg:", a);
        process.exit(1);
    }
  }
  if (!out.draft) {
    console.error("--draft N 필수");
    process.exit(1);
  }
  if (out.mode === "reserve" && !out.at) {
    console.error("--mode reserve 일 때 --at \"YYYY-MM-DD HH:mm\" 필수");
    process.exit(1);
  }
  return out as CliArgs;
}

function printHelp() {
  console.log(`사용법:\n` +
    `  npm run naver:publish -- --draft N --mode draft\n` +
    `  npm run naver:publish -- --draft N --mode reserve --at "YYYY-MM-DD HH:mm" --dry-run --headed\n` +
    `  npm run naver:publish -- --draft N --check-only\n\n` +
    `옵션:\n` +
    `  --draft N       drafts.id (필수)\n` +
    `  --mode X        draft|now|reserve (기본: draft)\n` +
    `  --at "..."      예약 시각. reserve 모드 필수\n` +
    `  --headed        브라우저 화면 띄움\n` +
    `  --stop          now/reserve 최종 제출 생략 (draft는 실제 임시저장)\n` +
    `  --dry-run       사전 점검 후 --stop과 동일하게 실행\n` +
    `  --check-only    브라우저 없이 로컬 입력/파일 점검 (DB 초기화는 수행)\n` +
    `  --affiliate     쇼핑 상품 링크 1개 + 글 맨 위 대가성 문구(예약 발행과 같은 준비)\n` +
    `  --title "..."   제목을 바꿔 올린다(시험 글 표시용)\n` +
    `  --help          도움말`);
}

async function main() {
  const args = parseArgs();
  const conn = db();
  const checks: CheckItem[] = [];
  const sessionFile = sessionPath("naver.json");
  checks.push({
    label: "네이버 세션",
    status: fs.existsSync(sessionFile) ? "ok" : "down",
    detail: fs.existsSync(sessionFile)
      ? `${sessionFile} 확인됨`
      : "세션 없음. npm run naver:login 실행 필요",
  });

  const draft = conn
    .prepare(
      `SELECT d.id, d.title, d.body_md, d.tags, t.category as topic_category
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(args.draft) as
    | {
        id: number;
        title: string;
        body_md: string;
        tags: string;
        topic_category: string;
      }
    | undefined;

  if (!draft) {
    console.error(`drafts.id=${args.draft} 없음.`);
    process.exit(1);
  }

  checks.push({
    label: "초안",
    status: draft.title && draft.body_md ? "ok" : "down",
    detail: `draft=${draft.id}, title=${draft.title ? "있음" : "없음"}, body=${draft.body_md ? "있음" : "없음"}`,
  });

  // 이미지(대표 + 본문)는 draft_body_images에 통합 저장.
  const bodyImagesRow = conn
    .prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?")
    .get(draft.id) as { payload: string } | undefined;
  const bodyImagesPayload = bodyImagesRow?.payload ?? null;

  let categoryNo = 0;
  let matched = false;
  let reason = "";
  try {
    const resolved = resolveNaverCategoryNo(draft.topic_category);
    categoryNo = resolved.categoryNo;
    matched = resolved.matched;
    reason = resolved.reason;
    // 매핑 실패는 warn이 아니라 down — 기본 카테고리로 조용히 발행되면 잘못된 곳에 글이 쌓인다.
    checks.push({
      label: "카테고리",
      status: matched ? "ok" : "down",
      detail: matched
        ? `"${draft.topic_category}" → ${categoryNo} (${reason})`
        : `"${draft.topic_category}" 매핑 없음 → 기본 카테고리로 갈 위험. 네이버에 카테고리를 만든 뒤 \`npm run naver:categories\` 실행 필요.`,
    });
  } catch (err) {
    checks.push({
      label: "카테고리",
      status: "down",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 글 끝에 같은 카테고리 발행글 링크 주소만 1개 추가(내용이 가까운 글이 없으면 생략).
  // 마크다운 블록 ❌ — URL 주소만(publishToNaver의 relatedUrls). CLI는 사용 횟수 카운트 갱신 안 함.
  const relatedUrls = selectRelatedPosts(draft.topic_category, draft.id).map((p) => p.url);
  const bodyMd = draft.body_md ?? "";
  const html = mdToHtml(bodyMd);
  const tags = (draft.tags ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  // 대표·본문 필수 이미지 파일을 검증하고 발행 블록을 구성한다. 누락 시 중단한다.
  // 홈판 갈래 글은 상품 자리가 없다(content-track.ts) — 체크리스트 카드·상품 준비가 예약 발행과 같은 답을 쓴다.
  const productSlots = draftUsesProductSlots(draft.id);
  const checklistCard = await prepareChecklistCard(draft.id, bodyMd, {
    title: "한눈에 보는 체크리스트", footer: blogName(), accountKey: currentAccountKeyOrNull(), productSlots,
  });
  const title = args.title?.trim() || draft.title;
  // --affiliate: 예약 발행(naver-worker)과 같은 상품 준비 — 검색·링크 생성까지 실제로 한다(점검만이면 건너뜀).
  let picks: AffiliatePick[] = [];
  if (args.affiliate && !args.checkOnly && productSlots) {
    const prepared = (await prepareAffiliateLinks([{ draftId: draft.id, title, category: draft.topic_category, bodyMd }])).get(draft.id);
    if (Array.isArray(prepared)) picks = prepared;
    checks.push({
      label: "상품 링크",
      status: picks.length ? "ok" : "warn",
      detail: picks.length ? picks.map((pick) => `${pick.keyword} → ${pick.productName.slice(0, 30)} ${pick.url}${pick.backup ? ` (예비: ${pick.backup.productName.slice(0, 20)})` : ""}`).join(" | ") : `상품 없이 진행: ${prepared instanceof Error ? prepared.message : "결과 없음"}`,
    });
  }
  // 예약 발행(naver-worker)과 같이 대가성 문구는 배너 이미지로(표지가 있을 때). PUBLISH_TEXT_DISCLOSURE=1이면 예전 글자 문구.
  const bannerPath = picks.length && !process.env.PUBLISH_TEXT_DISCLOSURE ? await ensureDisclosureBanner(AFFILIATE_DISCLOSURE) : null;
  const bodyBlocks = buildBodyBlocks(bodyMd, bodyImagesPayload, undefined, picks, "card", checklistCard, bannerPath, "classic", [], draftImageSlots(draft.id));
  const bannerUsed = Boolean(bodyBlocks?.[0]?.after?.some((ins) => ins.type === "image" && ins.role === "disclosure"));
  // 통짜 폴백일 때만 대표이미지를 맨 앞에 삽입.
  const thumbPath = bodyBlocks ? undefined : resolveRepresentativePath(bodyImagesPayload);
  const imageCheck = inspectImages(draft.body_md ?? "", bodyImagesPayload, productSlots);
  checks.push({
    label: "이미지",
    status: imageCheck.representativeReady
      ? imageCheck.missingBody > 0 || imageCheck.failed > 0
        ? "warn"
        : "ok"
      : "down",
    detail: imageCheck.representativeReady
      ? `대표 OK, 본문 ${imageCheck.doneBody}/${imageCheck.expectedBody}, 실패 ${imageCheck.failed}`
      : "대표 이미지 누락",
  });

  const scheduledAt = args.at ? parseScheduleAt(args.at) : undefined;
  if (args.mode === "reserve") {
    checks.push({
      label: "예약 시각",
      status: scheduledAt && !Number.isNaN(scheduledAt.getTime()) ? "ok" : "down",
      detail: scheduledAt && !Number.isNaN(scheduledAt.getTime())
        ? scheduledAt.toLocaleString("ko-KR")
        : `잘못된 예약 시각: ${args.at}`,
    });
  }

  const htmlLength = html.length;
  checks.push({
    label: "본문 변환",
    status: htmlLength > 0 ? "ok" : "down",
    detail: `HTML ${htmlLength.toLocaleString()}자, ${bodyBlocks?.length ?? 0}개 블록`,
  });

  printChecks(checks);
  const hasDown = checks.some((c) => c.status === "down");
  if (hasDown || args.checkOnly) {
    if (args.checkOnly && !hasDown) {
      console.log("\n[check-only] 로컬 입력 점검 완료. 브라우저는 실행하지 않았습니다.");
      return;
    }
    process.exit(hasDown ? 1 : 0);
  }

  console.log(`[publish] draft=${draft.id} title="${title}"`);
  console.log(`[publish] category="${draft.topic_category}" → ${categoryNo} (${reason}) matched=${matched}`);
  console.log(`[publish] body images=${bodyBlocks ? "있음(블록 발행)" : "없음(통짜)"}`);
  if (args.dryRun) {
    console.log("[publish] dry-run: now/reserve는 최종 제출을 생략합니다. draft 모드는 실제 임시저장됩니다.");
  }

  const input: NaverPublishInput = {
    blogId: requireBlogId(),
    title,
    bodyHtml: html,
    bodyBlocks: bodyBlocks ?? undefined,
    tags,
    categoryNo,
    thumbnailFilePath: thumbPath,
    relatedUrls,
    relatedIntro: relatedUrls.length ? relatedIntroFor(draft.id) : undefined,
    affiliateCards: picks.length ? picks.map((pick) => ({ lead: pick.lead, url: pick.url })) : undefined,
    verifyBody: picks.length
      ? {
        headings: extractBodyHeadings(bodyMd).map((heading) => heading.heading),
        links: [],
        minCards: picks.length + relatedUrls.length,
        disclosure: bannerUsed ? undefined : AFFILIATE_DISCLOSURE,
        disclosureBanner: bannerUsed || undefined,
        leads: picks.map((pick) => pick.lead),
      }
      : undefined,
    visibility: "전체공개",
    mode: args.mode,
    scheduledAt,
    headed: args.headed,
    stopBeforeFinalSubmit: args.stop,
    // --stop/--dry-run 점검: 최종 버튼 전 에디터 본문의 카드 수·카드 위에 남은 상품 주소 줄을 보여 준다.
    inspectBeforeStop: args.stop
      ? async (page) => {
        const seen = await page.evaluate(() => ({
          cards: [...document.querySelectorAll("[class*='oglink']")].filter((el) => /(^|\s)se-component(\s|$)/.test(el.className)).length,
          bareProductUrls: [...document.querySelectorAll(".se-text-paragraph")]
            .map((el) => (el.textContent ?? "").trim())
            .filter((text) => /^https?:\/\/(link\.coupang\.com|naver\.me)\//.test(text)),
        }));
        const around = await page.evaluate(() => {
          const paras = [...document.querySelectorAll(".se-text-paragraph")];
          const i = paras.findIndex((el) => /^https?:\/\/link\.coupang\.com\//.test((el.textContent ?? "").trim()));
          return i < 0 ? [] : paras.slice(Math.max(0, i - 2), i + 2).map((el) => JSON.stringify(el.textContent ?? "") + " comp=" + (el.closest(".se-component")?.id ?? "?"));
        });
        // 대가성 배너·대표 이미지·관련글 안내 줄 상태(2026-11-19).
        const top = await page.evaluate(() => {
          const images = [...document.querySelectorAll(".se-component.se-image")];
          const paras = [...document.querySelectorAll(".se-text-paragraph")].map((el) => (el.textContent ?? "").replace(/[\u200b\ufeff]/g, "").trim()).filter(Boolean);
          return {
            images: images.length,
            representative: images.findIndex((el) => el.querySelector("button.se-set-rep-image-button.se-is-selected")),
            aiMarks: images.map((el) => Boolean(el.querySelector("button.se-set-ai-mark-button-toggle.se-is-selected"))),
            // 화면에 보이는 폭(px) — 배너가 본문 사진보다 크게 뜨지 않는지(2026-11-23).
            widths: images.slice(0, 4).map((el) => Math.round(el.querySelector("img")?.getBoundingClientRect().width ?? 0)),
            // 크기 방식: content-fit(문서 너비)·content-normal(보통) + 저장될 최대 폭
            layouts: images.slice(0, 4).map((el) => {
              const content = el.querySelector(".se-component-content")?.className.match(/se-component-content-(\w+)/)?.[1] ?? "?";
              const max = (el.querySelector(".se-section-image") as HTMLElement | null)?.style.maxWidth || "-";
              return `${content}(${max})`;
            }),
            firstParagraph: paras[0]?.slice(0, 40) ?? "",
            tail: paras.slice(-9).map((text) => text.slice(0, 44)),
          };
        });
        console.log(`[inspect] 배너 사용=${bannerUsed} · 이미지 ${top.images}장 · 대표=${top.representative + 1}번째 · AI 표시=${top.aiMarks.map((on) => (on ? "O" : "x")).join("")} · 폭(앞 4장)=${top.widths.join("/")}px · 방식=${top.layouts.join(" ")}`);
        console.log(`[inspect] 첫 글자 문단: ${top.firstParagraph}`);
        console.log(`[inspect] 끝 문단들:\n   ${top.tail.join("\n   ")}`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.locator(".se-component.se-image").first().scrollIntoViewIfNeeded().catch(() => {});
        await page.screenshot({ path: "/tmp/reader-view/editor-top.png" }).catch(() => {});
        if (process.env.PUBLISH_DEBUG) {
          console.log(around.join("\n"));
          // 첫 상품 카드(소개 문장 다음 카드) 주변 스크린샷
          const lead = picks[0]?.lead.replace(/\s+/g, "") ?? "";
          const box = await page.evaluate((target) => {
            const para = [...document.querySelectorAll(".se-text-paragraph")].find((el) => (el.textContent ?? "").replace(/[\s\u200b\ufeff]+/g, "") === target);
            const comp = para?.closest(".se-component");
            const next = comp?.nextElementSibling;
            if (!para || !next) return null;
            para.scrollIntoView({ block: "start" });
            const a = para.getBoundingClientRect();
            const b = next.getBoundingClientRect();
            return { x: Math.min(a.left, b.left), y: a.top - 10, width: Math.max(a.right, b.right) - Math.min(a.left, b.left), height: b.bottom - a.top + 20 };
          }, lead);
          if (box) await page.screenshot({ path: "/tmp/cp_trial/card.png", clip: box });
        }
        console.log(`[publish] 점검: 카드 ${seen.cards}개, 카드 위 상품 주소 줄 ${seen.bareProductUrls.length}개${seen.bareProductUrls.length ? ` (${seen.bareProductUrls.join(", ")})` : ""}`);
      }
      : undefined,
  };

  // 대시보드 발행과 같은 세션 보증 — 세션 파일이 다른 네이버 계정이면 인증 쿠키만 지우고 이 블로그
  // 계정으로 다시 로그인한다. 확인 없이 발행하면 다른 계정 이름으로 글이 올라갈 수 있다.
  const session = await ensureNaverSession({ onStep: (m) => console.log(`[publish] ${m}`) });
  if (!session.ok) {
    console.error(`[publish] ${session.message}`);
    process.exit(1);
  }

  const result = await publishToNaver(input);
  console.log("[publish] result:", JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}

function parseScheduleAt(value: string): Date {
  return new Date(value.replace(" ", "T") + (value.length === 16 ? ":00" : ""));
}

function printChecks(checks: CheckItem[]) {
  console.log("[preflight]");
  for (const check of checks) {
    const mark = check.status === "ok" ? "✓" : check.status === "warn" ? "!" : "✗";
    console.log(`  ${mark} ${check.label}: ${check.detail}`);
  }
}

function inspectImages(bodyMd: string, payload: string | null, productSlots = true) {
  const headings = bodyImageHeadings(bodyMd, { productSlots });
  const expectedBody = headings.length;
  let images: BodyImagesPayload["images"] = [];
  if (payload) {
    try {
      images = (JSON.parse(payload) as BodyImagesPayload).images ?? [];
    } catch {
      images = [];
    }
  }
  const representativeReady = images.some(
    (img) => img.sectionIndex === -1 && img.status === "done" && img.imageUrl
  );
  let doneBody = 0;
  let failed = 0;
  for (const h of headings) {
    const img = images.find((item) => item.sectionIndex === h.sectionIndex);
    if (img?.status === "done" && img.imageUrl) doneBody++;
    if (img?.status === "failed") failed++;
  }
  return {
    representativeReady,
    expectedBody,
    doneBody,
    missingBody: Math.max(0, expectedBody - doneBody),
    failed,
  };
}

withNaverCliLock("naver-publish", "터미널 발행", main).catch((e) => {
  console.error(e);
  process.exit(1);
});

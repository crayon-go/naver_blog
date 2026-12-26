// 네이버 블로그 자동 발행 모듈.
//
// 책임:
//   - storageState로 컨텍스트 복원 → PostWriteForm 진입
//   - 제목 / 본문(HTML paste) / 대표 이미지 / 카테고리 / 태그 / 공개설정 / 예약시각 입력
//   - 임시저장 또는 최종 발행
//
// 사용 예 (CLI 테스트):
//   tsx scripts/naver-publish.ts --draft 12 --dry-run
//
// 호출자 (Next.js 라우트)는 publishToNaver()를 직접 호출해 결과 URL을 받는다.
//
// 셀렉터 anchor (probe로 검증된 것):
//   - 제목: ".se-section-documentTitle .se-text-paragraph"
//   - 본문: ".se-section-text .se-text-paragraph"
//   - (2026-09-09) 네이버가 에디터를 재배포하면 CSS 모듈 해시(예: publish_btn__m9KHH → publish_btn__v_kS9)가
//     전부 바뀐다. 기본 이름은 유지되므로 셀렉터는 해시를 박지 않고 [class*="base__"] 접두 매칭으로 쓴다.
//     09-09 예약 12건 중 3건이 "publish_btn__m9KHH 없음"으로 실패하고 서킷브레이커가 배치를 끊었다.
//   - 임시저장: "button[class*='save_btn__']"
//   - 발행 패널 토글: "[class*='publish_btn_area__'] > div:nth-child(2)"
//   - 카테고리 펼치기: "[class*='option_category__'] button"
//   - 공개/예약 라디오: "label[class*='radio_label__']" (text 매칭)
//   - 태그: "input[class*='tag_input__']"
//   - 최종 발행: "button[class*='confirm_btn__']"

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { attachNaverActivityLog } from "./naver-activity-log";
import { chromiumLaunchOptions, desktopContextOptions, newContextOrClose } from "./browser-ua";
import fs from "node:fs/promises";
import { normalizeNaverTags } from "./tags";
import { sessionPath } from "./data-path";
import { saveSessionState } from "./naver-session";


// 기본 묶음(motion2d_01, 빨강·초록·노랑 캐릭터) — 캐릭터 묶음 탭을 못 찾을 때만 쓴다.
const STICKER_ALLOWED_INDEXES = [0, 1, 4, 5, 6, 7, 8, 9, 10, 15, 17, 18, 23];

// 캐릭터 스티커 묶음(스티커 패널 탭, se-tab-button 텍스트)과 건강 글에 안 어울려 빼는 칸(행 우선, 3열) — 2026-10-23 probe.
// 글마다 두 묶음을 골라 번갈아 쓴다(사용자: 기본 빨강·초록·노랑 말고 옆으로 넘기면 나오는 귀여운 캐릭터를 적극 활용).
export const CHARACTER_STICKER_PACKS: Record<string, { exclude: number[] }> = {
  cafe_004: { exclude: [7, 11, 16, 17, 18, 20] }, // 여우·곰 — NO NO·SORRY·STRESSED·우는·화난·물음표 제외
  cafe_005: { exclude: [] }, // 응원 문구 캐릭터(건강이 최고!·힘내요·토닥토닥…)
  cafe_001: { exclude: [] }, // 하얀 고양이
  cafe_002: { exclude: [9] }, // 곰·고양이 문구(화이팅!·잘했어!…) — 우는 얼굴 제외
  clip_001: { exclude: [4, 5] }, // 분홍 강아지 — 슬퍼요·불꽃 제외
};

export interface StickerPlan {
  packs: string[];
  used: Map<string, Set<number>>;
  next: number;
}

export function createStickerPlan(random: () => number = Math.random): StickerPlan {
  const names = Object.keys(CHARACTER_STICKER_PACKS);
  const first = names[Math.floor(random() * names.length)];
  const rest = names.filter((name) => name !== first);
  return { packs: [first, rest[Math.floor(random() * rest.length)]], used: new Map(), next: 0 };
}

/** 묶음 안에서 아직 안 쓴 칸(제외 칸 빼고). 다 썼으면 제외 칸만 빼고 다시. */
export function pickPackStickerIndex(pack: string, count: number, used: ReadonlySet<number> = new Set(), random: () => number = Math.random): number {
  const exclude = new Set(CHARACTER_STICKER_PACKS[pack]?.exclude ?? []);
  const allowed = Array.from({ length: count }, (_, i) => i).filter((i) => !exclude.has(i));
  const fresh = allowed.filter((i) => !used.has(i));
  const candidates = fresh.length > 0 ? fresh : allowed.length > 0 ? allowed : [0];
  return candidates[Math.floor(random() * candidates.length)];
}

// 본문 블록 — 블록 HTML을 paste한 뒤, 블록 끝(caret 위치)에 부가요소를 순서대로 삽입.
// after 배열 순서대로 스티커/이미지를 넣는다. (예: 인사말 블록 뒤 → 스티커 → 대표이미지)
// 블록 분할 발행(bodyBlocks)으로 소제목·인사말 사이사이에 사진·스티커를 배치한다.
export type BlockInsert =
  | { type: "sticker" }
  // role "disclosure": 글 맨 위 대가성 문구 배너(disclosure-banner.ts) — AI 활용 표시·크기 조정을 하지 않고,
  // 이 배너가 있으면 발행기가 바로 다음 이미지(표지)를 대표 이미지로 다시 지정한다.
  | { type: "image"; filePath: string; role?: "disclosure" };

export interface BodyBlockInput {
  html: string;
  // 블록 paste 후 이 순서대로 삽입. (구버전 imageFilePath 대체)
  after?: BlockInsert[];
}

export interface NaverPublishInput {
  blogId: string;
  title: string;
  bodyHtml: string;       // 본문 HTML (마크다운→HTML 변환된 결과). bodyBlocks가 있으면 무시됨.
  // 본문을 블록 단위로 paste하면서 각 블록 끝에 본문 이미지를 삽입. 없으면 bodyHtml 통짜 paste.
  bodyBlocks?: BodyBlockInput[];
  tags: string[];         // 태그 (최대 10개; 본문 길이 영향 ❌)
  categoryNo: number;     // 카테고리 번호 (loadNaverCategoryMap → resolveNaverCategoryNo로 결정)
  thumbnailFilePath?: string;  // 대표이미지로 쓸 로컬 파일 경로 (jpg/png)
  visibility?: "전체공개" | "이웃공개" | "서로이웃공개" | "비공개"; // default: 전체공개
  // 'draft'  : 임시저장만 (발행 ❌)
  // 'now'    : 즉시 발행
  // 'reserve': 예약 발행 — scheduledAt 필수 (Date)
  mode: "draft" | "now" | "reserve";
  scheduledAt?: Date;
  // 본문 끝에 붙일 관련글 URL 목록. 각 URL을 타이핑+Enter → 네이버가 썸네일 카드로 변환(가운데 정렬).
  // 비어있으면 아무것도 안 붙인다. (마크다운 블록 ❌ — 링크 주소만)
  relatedUrls?: string[];
  // 관련글 카드 위에 넣을 안내 한 줄("함께 보면 좋은 글"). 주소·카드만 덩그러니 나오지 않게(2026-11-19). 없으면 생략.
  relatedIntro?: string;
  // 글 맨 마지막 한 줄(관련글 링크보다 뒤). 대가성 문구는 11-05부터 글 맨 위 블록이라(naver-worker) 지금은 쓰지 않는다.
  // 본문 모양 — 'news'(2026-12 개편 형식)면 본문 가운데 정렬을 걸지 않는다(문단 style의 왼쪽 정렬을 그대로 둔다).
  layout?: "classic" | "news";
  closingNote?: string;
  // 쇼핑 상품 카드(쿠팡파트너스 단축 URL) — 본문을 다 붙여 넣은 뒤 소개 문장(lead) 바로 아래에 주소를 쳐서 카드로 바꾼다.
  affiliateCards?: { lead: string; url: string }[];
  // 발행 패널을 열기 전 본문 검사 — 원고의 소제목·링크 주소(·카드 수)가 에디터에 다 있어야 한다. 빠지면 던진다
  // (최종 버튼 전이라 worker가 에디터를 새로 열어 다시 입력한다). disclosure는 본문 첫 문단이어야 한다.
  // links: 글자 링크로 넣은 상품 주소만 — 에디터의 카드(oglink)는 주소를 DOM에 남기지 않아, 카드 위 주소 줄을 지우면
  // 주소로는 확인할 수 없다(11-11 실측). 카드 상품은 minCards(카드 수)와 leads(소개 문장)로 확인한다.
  // leads: 상품 소개 문장 — 카드 위 주소 줄을 지울 때 소개 문장까지 지워지지 않았는지 본다.
  // disclosureBanner: 문구를 배너 이미지로 넣은 글 — 본문 맨 앞이 그 이미지이고 대표 이미지가 표지(둘째 이미지)인지 본다.
  verifyBody?: { headings: string[]; links: string[]; minCards?: number; disclosure?: string; disclosureBanner?: boolean; leads?: string[] };
  // 디버그: headed=true면 화면 띄움
  headed?: boolean;
  // 1단계 안전장치: 최종 '발행' 버튼은 누르지 않고 패널 열린 상태에서 멈춤.
  // CLI에서 dry-run 검증할 때 true로.
  stopBeforeFinalSubmit?: boolean;
  // stopBeforeFinalSubmit일 때만 쓰인다. 발행 경로에서는 부르지 않는다.
  inspectBeforeStop?: (page: Page) => Promise<void>;
  onStep?: (step: string) => void;
}

export interface NaverPublishResult {
  ok: boolean;
  // 'draft' 모드: 임시저장 성공 시 true
  // 'now' / 'reserve': 실제 발행 성공 시 ok=true + url(post URL)
  url?: string;
  // 디버그용 — 마지막 도달 단계
  lastStep: string;
  error?: string;
  // 최종 '발행' 버튼을 누른 뒤에 오류가 났다 — 네이버에 이미 반영됐을 수 있어 실패로 돌리지 않는다.
  // worker가 '확인 필요'(submitted_unverified)로 기록하고, 사용자가 네이버에서 확인한다.
  unverified?: boolean;
  // 카드로 못 넣은 상품 — worker가 다시 입력할 때 이 상품만 글자 링크로 바꾼다(나머지 카드는 그대로).
  affiliateCardMisses?: AffiliateCardMiss[];
}

// lead-not-found: 소개 문장 문단을 못 찾아 주소를 못 쳤다 / no-card: 주소는 쳤지만 12초 안에 카드로 안 바뀌었다.
export interface AffiliateCardMiss {
  url: string;
  reason: "lead-not-found" | "no-card";
}

export async function publishToNaver(input: NaverPublishInput): Promise<NaverPublishResult> {
  const sessionExists = await fs.stat(sessionPath("naver.json")).catch(() => null);
  if (!sessionExists) {
    return {
      ok: false,
      lastStep: "preflight",
      error: `세션 없음: ${sessionPath("naver.json")}. \`npm run naver:login\` 실행 필요.`,
    };
  }

  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: sessionPath("naver.json"),
    // 공통 데스크톱 지문(1440×1100 — 날짜 캘린더 팝오버가 하단으로 잘리지 않을 높이).
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "publisher" });

  let lastStep = "navigate";
  let clickedFinal = false;
  const cardMisses: AffiliateCardMiss[] = [];
  const step = (value: string) => {
    lastStep = value;
    input.onStep?.(value);
  };

  try {
    const page = await context.newPage();
    // 브라우저 경고창은 리스너가 없을 때처럼 닫되, 최종 버튼 뒤에 뜬 것은 내용을 남겨 '확인 필요'로 돌린다.
    // (리스너가 있으면 Playwright가 자동으로 닫지 않으므로 여기서 직접 닫는다.)
    const finalDialog: { message: string | null } = { message: null };
    page.on("dialog", (dialog) => {
      if (clickedFinal && finalDialog.message === null) finalDialog.message = dialog.message() || "(내용 없음)";
      dialog.dismiss().catch(() => {});
    });
    step("navigate");
    await page.goto(
      `https://blog.naver.com/PostWriteForm.naver?blogId=${input.blogId}`,
      { waitUntil: "domcontentloaded", timeout: 60_000 }
    );
    // 에디터 로드까지 충분히 대기
    await page.waitForTimeout(8_000);

    // 세션 만료 검사 — nidlogin으로 리다이렉트됐으면 publisher가 진행할 수 없다.
    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error(
        "네이버 세션이 만료됐습니다. `npm run naver:login`으로 다시 로그인해주세요."
      );
    }

    step("dismiss-help-dim");
    await dismissHelpDim(page);

    step("fill-title");
    await fillTitle(page, input.title);

    if (input.layout !== "news") {
      step("set-body-align-center");
      await setEditorAlignCenter(page);
    }

    step("fill-body");
    if (input.bodyBlocks && input.bodyBlocks.length > 0) {
      // 블록 분할 발행: 블록 paste → 각 블록 뒤에 스티커/이미지 삽입.
      // (대표이미지·스티커도 bodyBlocks.after로 들어오므로 별도 삽입 안 함)
      await fillBodyBlocks(page, input.bodyBlocks, step, input.layout ?? "classic");
      // 상품 카드는 본문을 다 넣은 뒤에 넣는다. 카드 변환을 기다리는 동안 뒤에 아무것도 입력하지 않아야
      // 변환이 늦을 때 뒤이은 소제목까지 지워지는 일이 없다(2026-10-23 사고).
      for (const [i, card] of (input.affiliateCards ?? []).entries()) {
        step(`insert-affiliate-card:${i + 1}`);
        const outcome = await insertCardAfterLead(page, card.lead, card.url);
        if (outcome !== "ok") cardMisses.push({ url: card.url, reason: outcome });
      }
    } else {
      await fillBodyHtml(page, input.bodyHtml);
      // 통짜 paste 경로에서만 대표이미지를 맨 앞에 삽입(하위호환).
      if (input.thumbnailFilePath) {
        step("insert-cover-image");
        await insertCoverImage(page, input.thumbnailFilePath);
      }
    }

    // 모든 이미지 삽입 후, 각 이미지 크기를 맞추고 "AI 활용" 표시를 AI_MARK_IMAGES대로 맞춘다(12-05부터 끔).
    // 대가성 문구 배너(맨 앞 이미지)는 AI 사진이 아니고 크기도 그대로 둔다 — 원본을 사진 폭보다 좁게 만들어 두면 에디터가
    // '보통' 크기로 잡는다(disclosure-banner.ts, 2026-11-23 실측: 640px 배너 normal(640px), 900px 배너는 문서 너비).
    const bannerUsed = Boolean(input.bodyBlocks?.some((block) => block.after?.some((ins) => ins.type === "image" && ins.role === "disclosure")));
    step("prepare-images");
    await prepareBodyImages(page, bannerUsed ? 1 : 0);
    // 네이버는 첫 이미지를 대표(목록·피드 썸네일)로 잡는다 — 배너가 맨 앞이면 표지(둘째 이미지)를 대표로 다시 지정한다.
    // 못 하면 여기서 멈춘다: worker가 글자 문구 방식으로 다시 입력한다(배너가 썸네일인 글이 올라가면 안 된다).
    if (bannerUsed) {
      step("set-representative");
      if (!(await setRepresentativeImage(page, 1))) throw new Error("대표 이미지를 표지로 지정하지 못했습니다(대가성 배너 사용 글).");
    }

    // 본문 끝에 관련글 링크 주소만 추가(있으면). 마크다운 블록 ❌ — URL 3개 가운데 정렬.
    const relatedUrls = (input.relatedUrls ?? []).filter((u) => u && u.trim());
    if (relatedUrls.length > 0) {
      step("focus-body-end");
      const paraCount = await page
        .evaluate(() => document.querySelectorAll(".se-section-text .se-text-paragraph").length)
        .catch(() => 0);
      await focusBodyEnd(page, paraCount);
      step("type-related-urls");
      await typeRelatedUrls(page, relatedUrls, input.relatedIntro?.trim());
    }

    if (input.closingNote?.trim()) {
      if (relatedUrls.length === 0) {
        step("focus-body-end");
        const paraCount = await page
          .evaluate(() => document.querySelectorAll(".se-section-text .se-text-paragraph").length)
          .catch(() => 0);
        await focusBodyEnd(page, paraCount);
      }
      step("type-closing-note");
      await typeClosingNote(page, input.closingNote.trim());
    }

    if (input.verifyBody) {
      step("verify-body");
      await verifyEditorBody(page, input.verifyBody, input.closingNote?.trim());
    }

    step("verify-title");
    await verifyTitle(page, input.title);

    if (input.mode === "draft") {
      step("save-draft");
      // 도움말 패널이 다시 떴을 수 있으니 한 번 더 정리하고 click
      await dismissHelpDim(page);
      await safeClick(page, "button[class*='save_btn__']", 8_000);
      // '임시저장 완료' 토스트 또는 dialog 대기
      await page.waitForTimeout(2_500);
      await saveSessionState(context).catch(() => {}); // 갱신된 세션 저장
      await browser.close();
      return { ok: true, lastStep };
    }

    // 발행/예약 흐름 — 패널 열기
    step("open-publish-panel");
    await openPublishPanel(page);

    step("set-category");
    await setCategory(page, input.categoryNo);

    step("set-visibility");
    await setVisibility(page, input.visibility ?? "전체공개");

    // 공감 버튼은 계정에 저장된 기본값을 따라간다 — 차곡이는 그 값이 꺼져 있어 글 300건의 공감이 전부 숨었다(2026-12-26).
    // 못 켜도 발행은 계속한다.
    step("allow-sympathy");
    if (!(await allowSympathy(page))) console.warn("[naver-publisher] '공감허용'을 켜지 못했습니다 — 계정 기본값대로 발행합니다.");

    // 태그를 예약시각 입력보다 먼저 처리한다.
    // 이유: jQuery UI datepicker가 외부 클릭 시 함께 발행 패널을 닫아버리는 경우가 있어,
    // 시각 입력을 마지막에 두면 패널이 닫힌 상태로 다음 단계가 실패한다.
    if (input.tags.length > 0) {
      step("set-tags");
      await setTags(page, input.tags);
    }

    if (input.mode === "reserve") {
      if (!input.scheduledAt) throw new Error("reserve 모드인데 scheduledAt 누락");
      step("set-reserve-time");
      await setReserveTime(page, input.scheduledAt);

      // Reopening here can reset the validated date/time to immediate publishing.
      step("ensure-panel-after-reserve");
      if (!(await reserveWidgetReady(page))) throw new Error("예약 입력 화면이 닫혔습니다. 설정 유실을 막기 위해 발행을 중단합니다.");
    } else {
      step("set-mode-now");
      await selectRadioByText(page, "현재");
    }

    if (input.stopBeforeFinalSubmit) {
      step("stop-before-final");
      // 점검 스크립트용 — 최종 버튼 앞 상태의 에디터를 들여다본다(카드 변환 확인·스크린샷 등).
      if (input.inspectBeforeStop) await input.inspectBeforeStop(page).catch((e) => console.warn("[publisher] 점검 훅 실패:", e));
      // 5초 헤드 모드면 사용자 검증 대기
      if (input.headed) await page.waitForTimeout(5_000);
      // 세션 갱신 (가능한 한 오래 살리기)
      await saveSessionState(context).catch(() => {});
      await browser.close();
      return { ok: true, lastStep };
    }

    step("click-final-publish");
    // 클릭 직전에 세운다 — 클릭 도중 예외(전달은 됐는데 대기에서 시간 초과 등)도 '확인 필요'로 보내야
    // 'failed'를 "네이버에 없음"으로 믿고 바로 다시 배정할 수 있다.
    clickedFinal = true;
    await page.click("button[class*='confirm_btn__']", { timeout: 8000 });

    // 발행 후 URL 변경 또는 alert 대기.
    // 예약 발행은 글 URL로 이동하지 않는 경우가 많아 30초 URL 대기가 거의 순수 지연이 된다.
    step("wait-post-url");
    let resultUrl: string | undefined;
    if (input.mode === "reserve") {
      await page.waitForTimeout(4_000);
    } else {
      try {
        await page.waitForURL((u) => /PostView\.naver|PostList\.naver|blog\.naver\.com\/[^/]+\/\d+/.test(u.toString()), {
          timeout: 30_000,
        });
        resultUrl = page.url();
      } catch {
        // 일부 흐름은 URL이 안 바뀌고 toast만 뜨는 경우도 있음 — 그래도 ok로 본다
        resultUrl = undefined;
      }
    }

    await saveSessionState(context).catch(() => {});
    await browser.close();
    if (finalDialog.message !== null) {
      return { ok: true, unverified: true, lastStep, error: `발행 버튼을 누른 뒤 네이버 경고창: ${finalDialog.message}` };
    }
    return { ok: true, lastStep, url: resultUrl };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await browser.close();
    } catch {
      // ignore
    }
    if (clickedFinal) return { ok: true, unverified: true, lastStep, error: `발행 버튼을 누른 뒤 오류: ${msg}` };
    return { ok: false, lastStep, error: msg, affiliateCardMisses: cardMisses.length ? cardMisses : undefined };
  }
}

// ====== 내부 헬퍼 ======

async function dismissHelpDim(page: Page) {
  // 1) '작성 중인 글이 있습니다 — 이어쓰기 / 취소' 모달은 항상 '취소'를 누른다.
  //    같은 모달에 '이어쓰기' 버튼이 있어 클래스만으로 잡으면 잘못 누를 위험.
  //    텍스트가 정확히 '취소'인 버튼을 우선 매칭.
  await dismissResumeModal(page);

  // 2) 그 외 일반 alert/도움말 popup의 닫기/취소 버튼 시도
  for (let i = 0; i < 2; i++) {
    const generic = await page.$(
      'button.se-popup-button-cancel:not(.se-popup-button-confirm), button:has-text("닫기")'
    );
    if (!generic) break;
    await generic.click({ timeout: 1000 }).catch(() => {});
    await page.waitForTimeout(300);
  }

  // 2) 도움말 패널 (<h1 class="se-help-title">도움말</h1>) — 첫 진입 시 자동 노출.
  //    여러 패턴의 닫기 버튼을 시도.
  const helpCloseSelectors = [
    "button.se-help-panel-close-button",
    'button[aria-label*="도움말"][aria-label*="닫기"]',
    ".se-help-panel button[aria-label*=\"닫기\"]",
    ".se-help-panel .se-help-panel-close",
    // 우상단 X 버튼
    ".se-help-panel button.se-popup-button",
  ];
  for (const sel of helpCloseSelectors) {
    const btn = await page.$(sel);
    if (btn) {
      await btn.click({ timeout: 1000, force: true }).catch(() => {});
      await page.waitForTimeout(400);
    }
  }

  // 3) 그래도 도움말이 남아있으면 DOM에서 강제로 hidden 처리.
  await page
    .evaluate(() => {
      const titles = document.querySelectorAll(".se-help-title");
      titles.forEach((t) => {
        // 가장 가까운 panel/popup wrapper를 찾아 display: none
        let cur: Element | null = t;
        for (let i = 0; i < 6 && cur; i++) {
          const cls = (cur.getAttribute("class") || "").toLowerCase();
          if (
            /help-panel|help_panel|popup|layer|se-popup/.test(cls)
          ) {
            (cur as HTMLElement).style.display = "none";
            return;
          }
          cur = cur.parentElement;
        }
      });
      // dim도 강제 제거 (포인터 차단 해제)
      document
        .querySelectorAll(".se-popup-dim, .se-popup-dim-white")
        .forEach((d) => ((d as HTMLElement).style.display = "none"));
    })
    .catch(() => {});

  await page.waitForTimeout(200);
}

// '작성 중인 글이 있습니다' 모달을 끝까지 닫는다.
// 텍스트가 정확히 '취소'인 버튼만 클릭 — '이어쓰기'를 잘못 누르면 이전 임시글로 덮어써짐.
async function dismissResumeModal(page: Page) {
  // 모달이 닫힐 때까지 최대 5초 동안 polling.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    // 모달 시그니처: se-popup 안에 '작성 중', '이어쓰기' 둘 중 하나라도 보이는 popup.
    const modalVisible = await page.evaluate(() => {
      const popups = Array.from(document.querySelectorAll(".se-popup, .se-popup-alert"));
      return popups.some((p) => {
        const t = (p.textContent || "");
        const visible = (p as HTMLElement).offsetParent !== null;
        return visible && (/작성\s*중/.test(t) || /이어쓰기/.test(t));
      });
    });

    if (!modalVisible) return;

    // '취소' 텍스트 버튼만 골라 클릭(실제 마우스 클릭 우선).
    const cancelPlan = await page.evaluate((): ClickPlan => {
      const buttons = Array.from(
        document.querySelectorAll(".se-popup button, .se-popup-alert button")
      ) as HTMLButtonElement[];
      const cancel = buttons.find((b) => (b.textContent || "").trim() === "취소");
      if (!cancel) return false;
      const r = cancel.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      cancel.click();
      return true;
    });
    const clicked = await applyClickPlan(page, cancelPlan);

    if (!clicked) {
      // 마지막 수단: ESC
      await page.keyboard.press("Escape").catch(() => {});
    }
    await page.waitForTimeout(300);
  }
}

// evaluate 안에서 요소를 찾은 뒤 "어디를 누를지"만 돌려받는 계획. 좌표가 있으면 실제 마우스 클릭
// (isTrusted=true), 크기가 0이라 좌표를 못 잡으면 evaluate가 이미 DOM .click()으로 눌렀다는 뜻(true).
// (2026-09-03) 발행 라디오·카테고리·달력·팝업 취소가 전부 el.click()이었다 — isTrusted=false 클릭만
// 반복되는 세션은 클라이언트 봇 탐지의 단서가 된다. 실패 시엔 기존 DOM 클릭으로 물러나 발행은 지킨다.
type ClickPlan = { x: number; y: number } | boolean;

async function applyClickPlan(page: Page, plan: ClickPlan): Promise<boolean> {
  if (plan === true) return true;
  if (!plan) return false;
  await page.mouse.move(plan.x, plan.y).catch(() => {});
  await page.waitForTimeout(80 + Math.floor(Math.random() * 120));
  await page.mouse.click(plan.x, plan.y).catch(() => {});
  return true;
}

// pointer가 가려져도 작동하는 안전 클릭. 일반 click 한 번 시도 → 실패 시 DOM .click() 직접 호출.
async function safeClick(page: Page, selector: string, timeoutMs = 5000) {
  const handle = await page.waitForSelector(selector, { timeout: timeoutMs });
  if (!handle) throw new Error(`셀렉터 없음: ${selector}`);
  try {
    await handle.click({ timeout: 2000 });
    return;
  } catch {
    // pointer 차단 우회 — JS click 직접 호출
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (el) el.click();
    }, selector);
  }
}

const TITLE_SELECTOR = ".se-section-documentTitle .se-text-paragraph";

const titleKey = (s: string) => s.replace(/[​﻿]/g, "").replace(/\s+/g, " ").trim();

export async function readEditorTitle(page: Page): Promise<string> {
  return page.evaluate((sel) => document.querySelector(sel)?.textContent ?? "", TITLE_SELECTOR).catch(() => "");
}

// 제목 입력 — 클릭 직후 바로 치면 첫 글자가 사라질 때가 있었다(11-14~12-09 공개 글 630건 중 49건:
// '스트레스'→'트레스', '50대,'→'0대,'). 클릭 뒤 포커스를 기다리고, 친 뒤 실제 제목을 다시 읽어 다르면
// 제목 문단만 선택해 지우고 다시 친다. 제목은 본문보다 먼저 채우므로 지워도 본문에 영향이 없다.
async function fillTitle(page: Page, title: string) {
  let got = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    await safeClick(page, TITLE_SELECTOR, 8000);
    await page.waitForTimeout(350 + Math.floor(Math.random() * 250));
    if (attempt > 1) {
      // 제목 문단 내용만 선택 → 진짜 Backspace로 지운다(SE3는 DOM 직접 수정을 모델에 반영하지 않는다).
      await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return;
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }, TITLE_SELECTOR);
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(250);
    }
    // contenteditable이라 keyboard.type 사용 (paste보다 안전)
    await page.keyboard.type(title, { delay: 8 });
    await page.waitForTimeout(300);
    got = await readEditorTitle(page);
    if (titleKey(got) === titleKey(title)) return;
  }
  throw new Error(`제목이 그대로 들어가지 않았습니다: "${titleKey(got).slice(0, 40)}"`);
}

async function verifyTitle(page: Page, title: string) {
  const got = await readEditorTitle(page);
  if (titleKey(got) !== titleKey(title)) {
    throw new Error(`발행 직전 제목이 다릅니다: "${titleKey(got).slice(0, 40)}"`);
  }
}

async function fillBodyHtml(page: Page, bodyHtml: string) {
  // 본문 영역 클릭 → 포커스 잡기.
  await safeClick(page, ".se-section-text .se-text-paragraph", 8000);
  await page.waitForTimeout(300);
  await pasteHtmlAtCaret(page, bodyHtml);
  // SE3가 HTML 변환을 끝낼 시간 확보
  await page.waitForTimeout(3_000);
}

// 현재 caret 위치에 HTML을 paste. (포커스/클릭은 호출자 책임)
//
// SE3는 dispatchEvent된 ClipboardEvent를 무시한다 (untrusted).
// CDP의 Input.insertText는 plain text라 서식이 깨진다.
// 가장 안정적인 방법: 시스템 클립보드에 HTML을 넣고 진짜 Cmd+V 키 입력.
async function pasteHtmlAtCaret(page: Page, bodyHtml: string) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(async (html: string) => {
    const blob = new Blob([html], { type: "text/html" });
    const textBlob = new Blob([html.replace(/<[^>]+>/g, "")], {
      type: "text/plain",
    });
    await navigator.clipboard.write([
      new ClipboardItem({ "text/html": blob, "text/plain": textBlob }),
    ]);
  }, bodyHtml);
  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+V" : "Control+V");
}

async function setEditorAlignCenter(page: Page) {
  await safeClick(page, ".se-section-text .se-text-paragraph", 8000);
  await page.waitForTimeout(250);
  await applyCenterAlignAtCaret(page);
}

// 본문 맨 끝 문단으로 caret 이동.
// SE3는 JS .click()/Ctrl+End로 포커스가 안 잡힌다(probe 2026-06-20). 검증된 방법:
//   ① 첫 본문 문단의 실제 좌표를 page.mouse.click(진짜 포커스)
//   ② ArrowDown을 문단 수보다 넉넉히 연타 → 본문 맨 끝 문단 도달
async function focusBodyEnd(page: Page, paraCount: number) {
  const firstPara = await page.evaluate(() => {
    const p = document.querySelector<HTMLElement>(".se-section-text .se-text-paragraph");
    if (!p) return null;
    p.scrollIntoView({ block: "center" });
    const r = p.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (firstPara) await page.mouse.click(firstPara.x, firstPara.y);
  await page.waitForTimeout(400);
  const downPresses = Math.max(260, paraCount + 40);
  for (let i = 0; i < downPresses; i++) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End").catch(() => {});
  await page.waitForTimeout(300);
}

// 본문 끝(현재 caret 위치)에 관련글 URL을 한 줄씩 타이핑한다. caret은 호출 전에 본문 끝에 있어야 한다.
// 동작(probe 2026-06-20): URL 타이핑 후 Enter → 그 문단이 썸네일 카드(oglink)로 변환되고
// URL 생주소 텍스트 줄은 그대로 남는다(생주소 노출 OK). 변환 후 빈 줄 1개 자동 생성 → 주소 사이 간격 1줄.
// 가운데 정렬: URL 타이핑 직후(변환 전) Cmd/Ctrl+Shift+E.
async function typeRelatedUrls(page: Page, urls: string[], intro?: string) {
  const isMac = process.platform === "darwin";
  // 본문 끝과 첫 링크가 붙어 보이지 않게 빈 줄 2개 먼저.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  // 안내 한 줄(가운데 정렬) → 다음 줄부터 주소. 한글 입력은 끝 문구(typeClosingNote)와 같은 방식이다.
  if (intro) {
    await page.keyboard.type(intro, { delay: 12 });
    await page.keyboard.press(isMac ? "Meta+Shift+E" : "Control+Shift+E").catch(() => {});
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
  }
  for (let i = 0; i < urls.length; i++) {
    await page.keyboard.type(urls[i], { delay: 15 });
    await page.keyboard.press(isMac ? "Meta+Shift+E" : "Control+Shift+E").catch(() => {});
    await page.waitForTimeout(300);
    await enterAndWaitForCard(page);
  }
  await page.waitForTimeout(2_000);
}

// 소개 문장 문단의 끝 좌표(화면 안으로 스크롤한 뒤). 못 찾으면 null.
function leadEndPoint(page: Page, lead: string): Promise<{ x: number; y: number } | null> {
  return page.evaluate((text: string) => {
    const target = text.replace(/\s+/g, "");
    const paras = [...document.querySelectorAll(".se-text-paragraph")];
    const para = paras.find((el) => (el.textContent ?? "").replace(/\s+/g, "") === target) ??
      paras.find((el) => (el.textContent ?? "").replace(/\s+/g, "").includes(target));
    if (!para) return null;
    para.scrollIntoView({ block: "center" });
    const range = document.createRange();
    range.selectNodeContents(para);
    const rects = [...range.getClientRects()];
    const last = rects[rects.length - 1] ?? para.getBoundingClientRect();
    return { x: last.right - 1, y: last.top + last.height / 2 };
  }, lead).catch(() => null);
}

// 소개 문장 문단 끝에 실제 마우스로 커서를 두고(SE3는 JS 포커스를 안 받는다) 새 줄에 주소 → 카드.
// 문단을 못 찾거나 카드가 안 생기면 그 이유를 돌려준다 — 본문 검사(verifyEditorBody)가 잡아 worker가 다시 입력한다.
async function insertCardAfterLead(page: Page, lead: string, url: string): Promise<"ok" | AffiliateCardMiss["reason"]> {
  const point = await leadEndPoint(page, lead);
  if (!point) {
    console.warn(`[publisher] 상품 카드 자리(소개 문장)를 찾지 못했습니다: ${lead.slice(0, 30)}`);
    return "lead-not-found";
  }
  await page.mouse.click(point.x, point.y);
  await page.waitForTimeout(300);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  const isMac = process.platform === "darwin";
  await page.keyboard.type(url, { delay: 15 });
  await page.keyboard.press(isMac ? "Meta+Shift+E" : "Control+Shift+E").catch(() => {});
  await page.waitForTimeout(300);
  if (!(await enterAndWaitForCard(page))) return "no-card";
  await removeUrlLineAboveCard(page, lead, url);
  return "ok";
}

// 카드가 생긴 뒤 그 위에 남는 주소 글자 줄(https://link.coupang.com/a/…)을 지운다 — 상품 카드 위에 주소가 그대로 보여
// 광고 티가 났다(2026-11-11 사용자 결정). 관련글 카드의 주소 줄은 그대로 둔다.
// SE3는 JS로 고친 본문을 저장하지 않아 실제 마우스·키보드로 지운다: 카드를 넣을 때와 같이 소개 문장 끝을 누르고,
// 앞으로 지우기(Delete)로 다음 줄(주소 줄)을 끌어올린 뒤 주소 글자 수만큼 지운다. 주소 줄을 직접 누르면 커서가 줄 앞에
// 서서 소개 문장 끝을 지웠다(11-11 실측). 지운 뒤 카드·소개 문장이 그대로인지 보고, 아니면 되돌린다(못 지워도 발행은 그대로).
// 되돌리기까지 어긋나면 본문 검사(소개 문장 확인)가 잡아 에디터를 새로 열어 다시 입력한다.
async function removeUrlLineAboveCard(page: Page, lead: string, url: string): Promise<boolean> {
  // SE3 문단에는 보이지 않는 글자(U+200B 등)가 섞인다 — 공백과 함께 지우고 비교한다.
  // evaluate 안에서는 함수를 따로 선언하지 않는다(tsx가 붙이는 __name 도우미가 브라우저에 없어 통째로 실패했다, 11-11).
  const state = async () => {
    const raw = await page.evaluate(() => [...document.querySelectorAll(".se-text-paragraph")].map((el) => el.textContent ?? ""))
      .catch(() => [] as string[]);
    const squash = (value: string) => value.replace(/[\s\u200b\u200c\u200d\ufeff]+/g, "");
    const paras = raw.map(squash);
    const at = paras.indexOf(squash(lead));
    return {
      urlLeft: paras.some((text) => text.includes(url)),
      leadOk: at >= 0,
      // 소개 문장 바로 다음 문단이 주소 줄이어야 지운다(다른 구조면 손대지 않는다).
      urlNext: at >= 0 && paras[at + 1] === url,
      urlChars: at >= 0 ? (raw[at + 1] ?? "").length : 0,
    };
  };
  const before = await state();
  if (!before.urlNext) {
    console.warn(`[publisher] 카드 위 주소 줄을 찾지 못해 그대로 둡니다(소개 문장=${before.leadOk}, 주소 남음=${before.urlLeft}).`);
    return false;
  }
  const cardsBefore = await countCardsIn(page);
  const point = await leadEndPoint(page, lead);
  if (!point) return false;
  await page.mouse.click(point.x, point.y);
  await page.waitForTimeout(250);
  await page.keyboard.press("End");
  // 첫 Delete는 주소 줄을 소개 문장 줄 끝으로 합치고, 나머지는 주소 줄 글자(보이지 않는 글자 포함)를 하나씩 지운다.
  for (let i = 0; i <= before.urlChars; i++) await page.keyboard.press("Delete");
  await page.waitForTimeout(500);
  const after = await state();
  if (!after.urlLeft && after.leadOk && (await countCardsIn(page)) === cardsBefore) return true;
  console.warn(`[publisher] 카드 위 주소 줄을 지우지 못해 되돌립니다(주소 남음=${after.urlLeft}, 소개 문장=${after.leadOk}).`);
  const undo = process.platform === "darwin" ? "Meta+Z" : "Control+Z";
  // 에디터가 Delete를 한 번에 되돌릴지 한 글자씩 되돌릴지 몰라 원래 모양(소개 문장 다음 줄이 주소)이 될 때까지.
  for (let i = 0; i < before.urlChars + 2 && !(await state()).urlNext; i++) {
    await page.keyboard.press(undo);
    await page.waitForTimeout(150);
  }
  return false;
}

function countCardsIn(page: Page): Promise<number> {
  return page.evaluate(() =>
    [...document.querySelectorAll("[class*='oglink']")].filter((el) => /(^|\s)se-component(\s|$)/.test(el.className)).length
  ).catch(() => 0);
}

// 주소 줄에서 Enter → 카드(oglink)가 실제로 생길 때까지 기다린다(최대 12초).
// 예전엔 3초 고정 대기였는데, 변환이 늦은 날 다음 주소를 치는 도중 카드가 끼어들며 커서가 밀려
// 다음 주소 첫 글자가 앞 줄에 붙었다("…976h" / "ttps://…", 2026-10-22 실측 36개 중 2개 + 사용자 제보 2개).
// 카드가 안 생기면(주소가 카드로 안 바뀌는 경우) 예전처럼 3초만 쉬고 넘어간다.
async function enterAndWaitForCard(page: Page): Promise<boolean> {
  const before = await countCardsIn(page);
  await page.keyboard.press("Enter");
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(400);
    if ((await countCardsIn(page)) > before) {
      await page.waitForTimeout(800); // 카드 삽입 뒤 커서가 새 줄로 자리 잡을 시간
      return true;
    }
  }
  console.warn("[publisher] 링크 카드 변환을 12초 안에 확인하지 못했습니다 — 그대로 진행합니다.");
  await page.waitForTimeout(3_000);
  return false;
}

// 에디터 본문을 원고와 대조한다. 공백을 지우고 비교한다(소제목은 표·줄바꿈으로 감싸져 들어간다).
// 2026-10-23: 링크 입력 단계가 뒤이은 소제목을 지운 글이 그대로 발행됐다 — 원인이 무엇이든 여기서 막는다.
async function verifyEditorBody(page: Page, expect: NonNullable<NaverPublishInput["verifyBody"]>, closingNote?: string) {
  const cards = await countCardsIn(page);
  const found = await page.evaluate(() => ({
    text: (document.querySelector(".se-section-text")?.closest("[class*='se-content'], .se-components-wrap, body") ?? document.body).textContent ?? "",
    html: document.body.innerHTML,
    firstParagraph: document.querySelector(".se-section-text .se-text-paragraph")?.textContent ?? "",
    // 대가성 배너 확인용: 첫 이미지가 글자 있는 문단보다 앞인지, 가로로 긴 배너 모양인지, 대표 이미지가 몇 번째인지.
    banner: (() => {
      const images = [...document.querySelectorAll(".se-component.se-image")];
      const firstText = [...document.querySelectorAll(".se-section-text .se-text-paragraph")]
        .find((el) => (el.textContent ?? "").replace(/[\s\u200b\u200c\u200d\ufeff]+/g, "") !== "");
      const first = images[0];
      const img = first?.querySelector("img");
      return {
        images: images.length,
        leads: Boolean(first && (!firstText || (first.compareDocumentPosition(firstText) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)),
        ratio: img && img.naturalHeight > 0 ? img.naturalWidth / img.naturalHeight : 0,
        representative: images.findIndex((el) => el.querySelector("button.se-set-rep-image-button.se-is-selected")),
      };
    })(),
  }));
  const squash = (value: string) => value.replace(/\s+/g, "");
  const text = squash(found.text);
  const missingHeadings = expect.headings.filter((heading) => !text.includes(squash(heading)));
  // 붙여 넣은 <a>는 SE3가 span.se-link[data-href]로 바꿔 둔다 — 주소 문자열이 아니라 링크 속성으로 확인한다.
  const missingLinks = expect.links.filter((url) => !found.html.includes(`href="${url}"`));

  // 대가성 문구는 글 맨 위(본문 첫 문단)에 있어야 한다(2026-11-05 사용자 결정 — 쿠팡파트너스 규칙).
  const missingNote = (closingNote && !text.includes(squash(closingNote))) ||
    (expect.disclosure && squash(found.firstParagraph) !== squash(expect.disclosure));
  // 배너 방식: 맨 앞이 가로로 긴 배너 이미지이고, 대표 이미지는 그다음(표지)이어야 한다.
  const bannerProblem = !expect.disclosureBanner ? ""
    : found.banner.images < 2 || !found.banner.leads || found.banner.ratio < 3 ? "글 맨 위 대가성 배너 없음"
    : found.banner.representative !== 1 ? `대표 이미지가 표지가 아님(${found.banner.representative + 1}번째)`
    : "";
  const missingCards = expect.minCards != null && cards < expect.minCards ? expect.minCards - cards : 0;
  const missingLeads = (expect.leads ?? []).filter((lead) => !text.includes(squash(lead)));
  if (missingHeadings.length || missingLinks.length || missingNote || bannerProblem || missingCards || missingLeads.length) {
    throw new Error(`본문 확인 실패: ${[
      missingHeadings.length ? `빠진 소제목 ${missingHeadings.length}개(${missingHeadings.map((h) => h.slice(0, 20)).join(" | ")})` : "",
      missingLinks.length ? `빠진 상품 링크 ${missingLinks.length}개` : "",
      missingNote ? (expect.disclosure ? "글 맨 위 대가성 문구 없음" : "대가성 문구 없음") : "",
      bannerProblem,
      missingCards ? `카드 ${missingCards}개 부족(${cards}/${expect.minCards})` : "",
      missingLeads.length ? `상품 소개 문장 ${missingLeads.length}개 어긋남` : "",
    ].filter(Boolean).join(", ")}`);
  }
}

// 글 맨 마지막 한 줄(caret은 본문 끝). 앞 요소와 붙지 않게 빈 줄을 둔다.
async function typeClosingNote(page: Page, note: string) {
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type(note, { delay: 12 });
  await page.waitForTimeout(500);
}

async function applyCenterAlignAtCaret(page: Page) {
  // contenteditable의 현재 paragraph 상태를 먼저 가운데로 바꾼다.
  await page.evaluate(() => {
    document.execCommand("justifyCenter", false);
  }).catch(() => {});

  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+Shift+E" : "Control+Shift+E").catch(() => {});
  await page.waitForTimeout(200);

  // 네이버 에디터 툴바에도 정렬 상태를 반영한다.
  // 정렬 메뉴를 연 뒤 가운데 버튼이 렌더링될 시간이 필요하므로 두 단계로 나눠 재시도한다.
  if (await clickVisibleButtonByKeyword(page, /(가운데|중앙|center|align.*center|center.*align)/i)) {
    await page.waitForTimeout(300);
    return;
  }

  if (await clickVisibleButtonByKeyword(page, /(정렬|align)/i)) {
    await page.waitForTimeout(500);
    if (await clickVisibleButtonByKeyword(page, /(가운데|중앙|center|align.*center|center.*align)/i)) {
      await page.waitForTimeout(300);
      return;
    }
    await page.waitForTimeout(400);
    if (await clickVisibleButtonByKeyword(page, /(가운데|중앙|center|align.*center|center.*align)/i)) {
      await page.waitForTimeout(300);
    }
  }
}

// 12-15 실측: news 모양 글이 에디터 화면에선 왼쪽 정렬인데 발행본은 첫 그림 뒤 문단이 전부 가운데 정렬이었다 — 그림 앞에서
// 커서 문단을 가운데로 바꾸면(applyCenterAlignAtCaret) 그 뒤에 붙여 넣은 문단이 저장될 때 가운데를 따른다. 그림 뒤 빈 문단을
// 왼쪽으로 되돌려 둔다(단축키 + 툴바).
async function applyLeftAlignAtCaret(page: Page) {
  await page.evaluate(() => { document.execCommand("justifyLeft", false); }).catch(() => {});
  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+Shift+L" : "Control+Shift+L").catch(() => {});
  await page.waitForTimeout(200);
  if (await clickVisibleButtonByKeyword(page, /(왼쪽|좌측|align.*left|left.*align)/i)) {
    await page.waitForTimeout(250);
    return;
  }
  if (await clickVisibleButtonByKeyword(page, /(정렬|align)/i)) {
    await page.waitForTimeout(450);
    await clickVisibleButtonByKeyword(page, /(왼쪽|좌측|align.*left|left.*align)/i);
    await page.waitForTimeout(250);
  }
}

async function clickVisibleButtonByKeyword(page: Page, pattern: RegExp): Promise<boolean> {
  const plan: ClickPlan = await page.evaluate(({ source, flags }: { source: string; flags: string }) => {
    const pattern = new RegExp(source, flags);
    const isVisible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const buttons = Array.from(document.querySelectorAll<HTMLElement>("button, [role='button']"));
    for (const button of buttons) {
      if (!isVisible(button)) continue;
      const text = [
        button.textContent ?? "",
        button.getAttribute("aria-label") ?? "",
        button.getAttribute("title") ?? "",
        button.className?.toString() ?? "",
      ].join(" ").toLowerCase();
      if (pattern.test(text)) {
        const r = button.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        button.click();
        return true;
      }
    }
    return false;
  }, { source: pattern.source, flags: pattern.flags }).catch((): ClickPlan => false);
  return applyClickPlan(page, plan);
}

// 본문을 블록 단위로 paste하면서, imageFilePath가 있는 블록 뒤에 본문 이미지를 삽입한다.
// caret은 paste/삽입 후 항상 본문 끝에 있으므로 다음 블록은 그 뒤에 이어진다.
async function fillBodyBlocks(
  page: Page,
  blocks: BodyBlockInput[],
  onStep?: (step: string) => void,
  layout: "classic" | "news" = "classic"
) {
  // 본문 영역 포커스.
  await safeClick(page, ".se-section-text .se-text-paragraph", 8000);
  await page.waitForTimeout(300);

  const isMac = process.platform === "darwin";
  // 한 글 안에서는 같은 스티커를 되도록 다시 쓰지 않는다(이미지 미포함 모드는 스티커가 6~7개라 반복이 눈에 띈다).
  const stickerPlan = createStickerPlan();
  const toEnd = async () => {
    await page.keyboard.press(isMac ? "Meta+End" : "Control+End");
    await page.waitForTimeout(150);
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    onStep?.(`fill-body:block:${i + 1}/${blocks.length}`);
    await toEnd();
    if (block.html.trim()) {
      await pasteHtmlAtCaret(page, block.html);
      await page.waitForTimeout(1_200);
    }
    // 블록 뒤 부가요소(스티커/이미지)를 순서대로 caret 끝에 삽입.
    let insertedAfter = false;
    for (const ins of block.after ?? []) {
      await toEnd();
      if (block.html.trim() || i > 0 || insertedAfter) {
        await page.keyboard.press("Enter"); // 직전 요소와 붙지 않게 새 줄
        await page.waitForTimeout(150);
      }
      if (ins.type === "image") {
        const imageStep = `fill-body:image:${i + 1}/${blocks.length}`;
        onStep?.(imageStep);
        await applyCenterAlignAtCaret(page);
        await triggerImageUpload(page, ins.filePath, onStep, imageStep);
        if (layout === "news") {
          // 그림 뒤 새 문단을 왼쪽으로 — 다음 블록 문단이 가운데로 저장되지 않게.
          await toEnd();
          await applyLeftAlignAtCaret(page);
        }
      } else if (ins.type === "sticker") {
        onStep?.(`fill-body:sticker:${i + 1}/${blocks.length}`);
        await applyCenterAlignAtCaret(page);
        await insertStickerAtCaret(page, stickerPlan).catch((e) => {
          console.warn(`[publisher] 스티커 삽입 실패(블록 ${i}):`, e);
        });
      }
      insertedAfter = true;
    }
  }
}

// 본문 끝(caret 위치) 바로 앞 요소가 스티커인지 — 빈 줄은 건너뛰고 본다. 스티커는 연속해서 넣지 않는다
// (2026-10-23 사용자 지적: 의미 없이 3개씩 연달아 나온 글. 중간 소제목이 빠진 글에서 스티커끼리 붙었다).
async function previousIsSticker(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const comps = [...document.querySelectorAll("[class*='se-component']")]
      .filter((el) => /(^|\s)se-component(\s|$)/.test(el.className) && !el.closest(".se-section-documentTitle, .se-documentTitle"));
    for (let i = comps.length - 1; i >= 0; i--) {
      const el = comps[i];
      const empty = /(^|\s)se-text(\s|$)/.test(el.className) && !(el.textContent ?? "").replace(/[\s\u200b]/g, "");
      if (empty) continue;
      return /(^|\s)se-sticker(\s|$)/.test(el.className);
    }
    return false;
  }).catch(() => false);
}

// 스티커 패널을 열고 이 글의 캐릭터 묶음(plan)에서 스티커 1개를 caret 위치에 삽입한다.
// 묶음 탭을 못 찾으면 지금 보이는 묶음(기본)에서 고른다.
async function insertStickerAtCaret(page: Page, plan: StickerPlan = createStickerPlan()) {
  if (await previousIsSticker(page)) {
    console.log("[publisher] 바로 앞이 스티커라 이번 스티커는 건너뜁니다.");
    return;
  }
  const stickerSel = "button.se-sidebar-element-sticker:visible";
  // 패널이 이미 열려 스티커가 보이면 재사용, 아니면 버튼 클릭으로 연다. (최대 2회 시도)
  // 스티커 툴바 버튼 — 클래스 변경 대비 폴백 셀렉터.
  const toolbarSels = [
    "button.se-sticker-toolbar-button",
    "button.se-insert-menu-button-sticker",
    "button[aria-label*='스티커']",
  ];
  let opened = false;
  for (let attempt = 0; attempt < 2 && !opened; attempt++) {
    if ((await page.locator(stickerSel).count()) > 0) {
      opened = true;
      break;
    }
    for (const sel of toolbarSels) {
      if (await page.locator(sel).first().isVisible().catch(() => false)) {
        await page.locator(sel).first().click().catch(() => {});
        break;
      }
    }
    // 스티커 목록이 나타날 때까지 명시적으로 대기.
    opened = await page
      .waitForSelector(stickerSel, { timeout: 6000, state: "attached" })
      .then(() => true)
      .catch(() => false);
  }
  const pack = plan.packs[plan.next++ % plan.packs.length];
  const tab = page.locator("button.se-tab-button", { hasText: pack }).first();
  if ((await tab.count()) > 0) {
    await tab.scrollIntoViewIfNeeded().catch(() => {});
    // 탭 줄이 넘쳐 안 보이면 '다음'으로 넘긴 뒤 다시 누른다.
    await tab.click({ timeout: 4_000 }).catch(async () => {
      await page.locator("button.se-panel-tab-next-button").first().click().catch(() => {});
      await tab.click({ timeout: 4_000 }).catch(() => {});
    });
    await page.waitForTimeout(1_000);
  }
  const selected = ((await page.locator("button.se-tab-button.se-is-selected").first().textContent().catch(() => "")) ?? "").trim();
  const usePack = selected === pack ? pack : "default";
  const stickers = page.locator(stickerSel);
  const count = await stickers.count();
  if (count === 0) throw new Error("스티커 목록을 찾지 못했습니다.");
  const used = plan.used.get(usePack) ?? new Set<number>();
  plan.used.set(usePack, used);
  const idx = usePack === "default" ? pickStickerIndex(count, used) : pickPackStickerIndex(usePack, count, used);
  used.add(idx);
  console.log(`[publisher] 스티커 선택 pack=${usePack} index=${idx} visibleCount=${count}`);
  await stickers.nth(idx).click();
  await page.waitForTimeout(700);
  // 패널 닫기 (다음 paste/삽입에 방해되지 않게)
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(500);
}

export function pickStickerIndex(count: number, used: ReadonlySet<number> = new Set()): number {
  const allowed = STICKER_ALLOWED_INDEXES.filter((idx) => idx >= 0 && idx < count);
  // 안 쓴 후보가 남아 있으면 그중에서, 다 썼으면 전체 후보에서 다시 고른다.
  const fresh = allowed.filter((idx) => !used.has(idx));
  const candidates = fresh.length > 0 ? fresh : allowed;
  if (candidates.length === 0) return Math.floor(Math.random() * Math.min(count, 24));
  return candidates[Math.floor(Math.random() * candidates.length)];
}

// 사진의 "AI 활용" 표시. 2026-12-05 사용자 결정: 전부 뺀다(그 전엔 모든 사진에 켰다). 다시 켜려면 true.
export const AI_MARK_IMAGES = false;

// 본문 사진마다: 선택해 크기를 '작게'로 맞추고, "AI 활용" 표시를 AI_MARK_IMAGES와 같게 맞춘다
// (에디터가 미리 켜 둔 사진이 있으면 끈다). 사진을 클릭(선택)해야 토글 버튼이 보이고, 켜짐 = se-is-selected.
async function prepareBodyImages(page: Page, skipFirst = 0) {
  const images = page.locator(".se-main-container .se-image, .se-component.se-image");
  const count = await images.count();
  let changed = 0;
  let unchanged = 0;
  for (let i = skipFirst; i < count; i++) {
    const img = images.nth(i);
    try {
      await img.scrollIntoViewIfNeeded();
      await img.click(); // 이미지 선택 → 컨트롤 표시
      await page.waitForTimeout(700);
      await setActiveImageSizeSmall(page, i);
      const toggle = img.locator("button.se-set-ai-mark-button-toggle").first();
      if (!(await toggle.isVisible().catch(() => false))) continue;
      const isOn = await toggle.evaluate((el) => el.classList.contains("se-is-selected"));
      if (isOn === AI_MARK_IMAGES) {
        unchanged++;
      } else {
        await toggle.click();
        await page.waitForTimeout(300);
        changed++;
      }
    } catch (e) {
      console.warn(`[publisher] 사진 정리 실패(이미지 ${i}):`, e instanceof Error ? e.message : e);
    }
  }
  console.log(`[publisher] 사진 정리: 이미지 ${count}개 · AI 표시 ${AI_MARK_IMAGES ? "켜기" : "끄기"} — 바꿈 ${changed}개, 그대로 ${unchanged}개`);
}

// index번째 이미지를 대표 이미지로 지정한다(2026-11-19 probe: 이미지마다 button.se-set-rep-image-button "대표",
// 누르면 그 버튼에 se-is-selected가 붙고 다른 이미지에서는 빠진다). 지정이 확인되면 true.
async function setRepresentativeImage(page: Page, index: number): Promise<boolean> {
  const image = page.locator(".se-component.se-image").nth(index);
  const button = image.locator("button.se-set-rep-image-button").first();
  const selected = () => button.evaluate((el) => el.classList.contains("se-is-selected")).catch(() => false);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await image.scrollIntoViewIfNeeded();
      if (await selected()) return true;
      await image.click(); // 이미지 선택 → 버튼이 눌리는 상태가 된다
      await page.waitForTimeout(500);
      await button.click({ timeout: 4_000 });
      await page.waitForTimeout(500);
      if (await selected()) return true;
    } catch (e) {
      console.warn(`[publisher] 대표 이미지 지정 시도 ${attempt + 1} 실패:`, e instanceof Error ? e.message : e);
    }
  }
  return false;
}

async function setActiveImageSizeSmall(page: Page, imageIndex: number) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const clicked = await clickVisibleElementByText(page, /(^|\s)작게(\s|$)/);
    if (clicked) {
      await page.waitForTimeout(300);
      return;
    }
    await page.waitForTimeout(500);
  }
  console.warn(`[publisher] 이미지 크기 '작게' 버튼을 찾지 못했습니다(이미지 ${imageIndex}).`);
}

// 본문 영역 맨 앞에 대표이미지를 삽입한다. (caret을 맨 위로 옮긴 뒤 업로드)
async function insertCoverImage(page: Page, filePath: string) {
  await safeClick(page, ".se-section-text .se-text-paragraph", 5000);
  const isMac = process.platform === "darwin";
  await page.keyboard.press(isMac ? "Meta+Home" : "Control+Home");
  await page.waitForTimeout(200);
  await triggerImageUpload(page, filePath);
}

// 툴바 '사진' 버튼을 눌러 file chooser를 띄우고, 현재 caret 위치에 이미지를 삽입한다.
// (caret 이동은 호출자 책임 — 대표이미지는 맨 앞, 본문 이미지는 블록 끝)
async function triggerImageUpload(
  page: Page,
  filePath: string,
  onStep?: (step: string) => void,
  stepPrefix = "image"
) {
  const photoBtnSelectors = [
    "button.se-image-toolbar-button",
    'button[aria-label*="사진"]',
  ];

  let chooser: import("playwright").FileChooser | null = null;
  // file chooser는 클릭 직후 발생하므로 waitForEvent를 같이 race.
  onStep?.(`${stepPrefix}:button`);
  for (const sel of photoBtnSelectors) {
    const btn = await page.$(sel);
    if (!btn) continue;
    try {
      const [c] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5000 }),
        btn.click({ force: true }),
      ]);
      chooser = c;
      break;
    } catch {
      // 다음 셀렉터 시도
    }
  }

  if (!chooser) {
    throw new Error("사진 툴바 버튼에서 file chooser를 못 받았습니다.");
  }

  const beforeCount = await page
    .locator(".se-component.se-image, .se-section-image img")
    .count()
    .catch(() => 0);
  onStep?.(`${stepPrefix}:set-file`);
  await chooser.setFiles(filePath);

  // 업로드 + 본문 삽입 완료까지 대기. 기존 이미지가 이미 있는 경우가 많아
  // 단순 selector 존재가 아니라 이미지 개수 증가를 우선 확인한다.
  onStep?.(`${stepPrefix}:wait-insert`);
  await page.waitForFunction(
    (count) => document.querySelectorAll(".se-component.se-image, .se-section-image img").length > count,
    beforeCount,
    { timeout: 20_000 }
  );
  const afterCount = await page.locator(".se-component.se-image, .se-section-image img").count();
  if (afterCount <= beforeCount) {
    throw new Error(`이미지 삽입 확인 실패: ${filePath}`);
  }
  // 이미지 컴포넌트가 생긴 직후에는 실제 img/상단 옵션이 아직 렌더링 중인 경우가 있다.
  await page.waitForTimeout(700);
}

async function clickVisibleElementByText(page: Page, pattern: RegExp): Promise<boolean> {
  const plan: ClickPlan = await page.evaluate(({ source, flags }: { source: string; flags: string }): ClickPlan => {
    const pattern = new RegExp(source, flags);
    const isVisible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const elements = Array.from(
      document.querySelectorAll<HTMLElement>("button, [role='button'], label, span, a")
    );
    for (const el of elements) {
      if (!isVisible(el)) continue;
      const text = [
        el.textContent ?? "",
        el.getAttribute("aria-label") ?? "",
        el.getAttribute("title") ?? "",
      ].join(" ").replace(/\s+/g, " ").trim();
      if (pattern.test(text)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        el.click();
        return true;
      }
    }
    return false;
  }, { source: pattern.source, flags: pattern.flags }).catch((): ClickPlan => false);
  return applyClickPlan(page, plan);
}

async function openPublishPanel(page: Page) {
  await dismissHelpDim(page);
  // 사용자 셀렉터: publish_btn_area > div:nth-child(2). 우선 trigger를 클릭.
  const trigger = "[class*='publish_btn_area__'] > div:nth-child(2)";
  const exists = await page.$(trigger);
  if (exists) {
    await safeClick(page, trigger, 5000);
  } else {
    // 폴백: top-level 발행 버튼
    await safeClick(page, "button[class*='publish_btn__']", 5000);
  }
  // 패널 안 라디오가 보일 때까지 대기
  await page.waitForSelector("label[class*='radio_label__']", { timeout: 8000 });
}

// 발행 패널이 닫혀 있으면 다시 연다. 이미 열려있으면 noop.
async function ensurePublishPanelOpen(page: Page) {
  // 패널 안 시간 옵션 영역이 visible이면 패널 열린 것으로 간주.
  // (confirm 버튼은 fixed-position일 수 있어 부정확)
  const visible = await page
    .locator("[class*='option_time__'], [class*='layer_publish__']")
    .first()
    .isVisible()
    .catch(() => false);
  if (visible) return;
  await openPublishPanel(page);
}

// 2026-12-07 수정: 예전엔 항목 좌표를 스크롤 없이 잡아 마우스로 눌렀다. 카테고리 목록은 스크롤되는 상자라 목록 위쪽 3개
// (생활건강 가이드·몸 건강정보·부모님 건강)만 보이고, 나머지(리빙 정보·마음건강 심리·꿈 심리·11-27 확장 5개)는 좌표가
// 목록 밖(태그 입력칸 등)을 눌러 **기본 카테고리 '생활건강'으로 조용히 발행**됐다(9월 말~12-07 세 블로그 전부, 실측).
// 최상위 새 카테고리(IT/AI·경제/재테크)는 엇나간 클릭이 패널을 닫아 '전체공개'를 못 찾고 실패했다.
// 이제: 항목을 목록 안에서 보이게 스크롤 → 그 좌표가 정말 그 항목이면 마우스, 아니면 DOM click → 선택됐는지 확인,
// 안 됐으면 실패로 멈춘다(엉뚱한 카테고리로 올리지 않는다).
export async function setCategory(page: Page, categoryNo: number) {
  // 1) 카테고리 드롭다운 펼치기 — selectbox 버튼
  const expandBtn = "[class*='option_category__'] button[class*='selectbox_button__']";
  await safeClick(page, expandBtn, 5_000);
  await page.waitForTimeout(800);

  // 2) 항목 클릭. 가장 안정적인 anchor: span[data-testid="categoryItemText_{N}"]
  //    실제 클릭은 그 조상인 label[class*='radio_label__'] 가 받는 게 자연스럽다.
  const itemSel = `span[data-testid="categoryItemText_${categoryNo}"]`;
  const item = await page.waitForSelector(itemSel, { timeout: 5_000 }).catch(() => null);
  if (!item) {
    throw new Error(
      `카테고리 ${categoryNo} 항목 (data-testid=categoryItemText_${categoryNo})을 찾지 못했습니다.`
    );
  }

  // span 자체보다 부모 label/li를 클릭하는 게 라디오 toggle에 더 안전.
  // evaluate로 가장 가까운 label을 찾아 좌표를 얻고 실제 마우스로 누른다(좌표 없으면 DOM click).
  const categoryPlan = await page.evaluate((sel: string): ClickPlan => {
    const span = document.querySelector(sel) as HTMLElement | null;
    if (!span) return false;
    const target = (span.closest('label[class*="radio_label__"]') as HTMLElement | null) ?? span;
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const hit = r.width > 0 && r.height > 0 ? document.elementFromPoint(x, y) : null;
    if (hit && target.contains(hit)) return { x, y };
    target.click();
    return true;
  }, itemSel);
  const clicked = await applyClickPlan(page, categoryPlan);

  if (!clicked) {
    throw new Error(
      `카테고리 ${categoryNo} 클릭 실패 (DOM에 있으나 click 호출 실패).`
    );
  }
  await page.waitForTimeout(400);
  // 엇나간 클릭이 발행 패널을 닫았으면 다시 연다(카테고리 선택은 패널을 다시 열어도 남는다).
  await ensurePublishPanelOpen(page);
  if (!(await categorySelected(page, itemSel))) {
    // 마우스가 먹지 않았으면 DOM click으로 한 번 더.
    await page.evaluate((sel: string) => {
      const span = document.querySelector(sel) as HTMLElement | null;
      ((span?.closest('label[class*="radio_label__"]') as HTMLElement | null) ?? span)?.click();
    }, itemSel);
    await page.waitForTimeout(400);
    await ensurePublishPanelOpen(page);
  }
  if (!(await categorySelected(page, itemSel))) {
    throw new Error(`카테고리 ${categoryNo}가 선택되지 않았습니다 — 기본 카테고리로 올리지 않고 멈춥니다.`);
  }
}

// 그 카테고리가 선택됐는지 — 라디오가 체크됐거나, 드롭다운 버튼 글자가 그 이름으로 끝나면(하위면 '하위 카테고리○○').
async function categorySelected(page: Page, itemSel: string): Promise<boolean> {
  return page.evaluate((sel: string) => {
    const span = document.querySelector(sel) as HTMLElement | null;
    if (!span) return false;
    const label = span.closest('label[class*="radio_label__"]');
    const input = label?.querySelector<HTMLInputElement>("input[type='radio']");
    if (input?.checked) return true;
    const want = (span.textContent ?? "").replace(/\s+/g, "");
    const shown = (document.querySelector("[class*='option_category__'] button[class*='selectbox_button__']")?.textContent ?? "").replace(/\s+/g, "");
    return Boolean(want) && shown.endsWith(want);
  }, itemSel).catch(() => false);
}

async function setVisibility(
  page: Page,
  v: "전체공개" | "이웃공개" | "서로이웃공개" | "비공개"
) {
  await ensurePublishPanelOpen(page);
  await selectRadioByText(page, v);
}

/** 발행 패널의 '공감허용'을 켠다. 이미 켜져 있으면 그대로 둔다. 켜진 상태면 true. */
export async function allowSympathy(page: Page): Promise<boolean> {
  await ensurePublishPanelOpen(page);
  const isOn = () => page.evaluate(() => (document.getElementById("publish-option-sympathy") as HTMLInputElement | null)?.checked ?? null).catch(() => null);
  const before = await isOn();
  if (before !== false) return before === true;
  await page.evaluate(() => (document.querySelector("label[for='publish-option-sympathy']") as HTMLElement | null)?.click()).catch(() => {});
  await page.waitForTimeout(250);
  return (await isOn()) === true;
}

async function selectRadioByText(page: Page, label: string) {
  // label[class*='radio_label__'] 중 카테고리 wrapper(option_category___kpJc) 외부에 있는 것만 매칭.
  // 카테고리 항목들도 같은 클래스를 쓰기 때문에 wrapper 필터 없으면 잘못된 라디오를 누를 수 있음.
  const radioPlan = await page.evaluate((targetText: string): ClickPlan => {
    const labels = Array.from(
      document.querySelectorAll<HTMLElement>("label[class*='radio_label__']")
    );
    for (const el of labels) {
      if ((el.textContent || "").trim() !== targetText) continue;
      // 카테고리 항목이면 skip
      if (el.closest("[class*='option_category__']")) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      el.click();
      return true;
    }
    return false;
  }, label);
  const clicked = await applyClickPlan(page, radioPlan);
  if (clicked && radioPlan !== true) {
    // 마우스 클릭이 다른 요소에 가려져 먹지 않았으면 DOM click으로 보정한다.
    await page.waitForTimeout(250);
    await page.evaluate((targetText: string) => {
      const labels = Array.from(document.querySelectorAll<HTMLElement>("label[class*='radio_label__']"));
      const el = labels.find((l) => (l.textContent || "").trim() === targetText && !l.closest("[class*='option_category__']"));
      const input = el?.querySelector<HTMLInputElement>("input[type='radio']");
      if (el && input && !input.checked) el.click();
    }, label).catch(() => {});
  }
  if (!clicked) {
    throw new Error(`라디오 라벨 '${label}'을 찾지 못했습니다.`);
  }
  await page.waitForTimeout(200);
}

// 예약 시간 위젯이 실제로 렌더됐는지 — 날짜 input의 존재로만 판정한다.
// ([class*='option_time__']는 '현재' 선택 상태에서도 항상 보이므로 신호로 쓸 수 없다.)
async function reserveWidgetReady(page: Page): Promise<boolean> {
  return await page
    .locator("[class*='option_time__'] input[class*='input_date__']")
    .first()
    .isVisible()
    .catch(() => false);
}

// jQuery UI datepicker로 목표 날짜를 클릭한다.
// 목표 월까지 prev/next 버튼으로 이동 → 해당 일자 button.ui-state-default 클릭.
async function pickDateViaCalendar(page: Page, target: Date) {
  const dateInput = "[class*='option_time__'] input[class*='input_date__']";
  // 캘린더가 화면에 보이도록 input을 스크롤 안으로.
  await page
    .locator(dateInput)
    .scrollIntoViewIfNeeded({ timeout: 3_000 })
    .catch(() => {});

  // ⚠️ 여기서 Escape를 누르면 안 된다. 예약 라디오를 실제 마우스로 클릭하면 포커스가 발행
  // 레이어 안(input#radio_time2)으로 들어가고, 그 상태의 Escape는 캘린더가 아니라 발행 레이어를
  // 통째로 닫아 date input을 unmount 시킨다 → 이 아래 page.click이 30초 타임아웃.
  // (2026-09-03 b655635가 DOM click을 실제 클릭으로 바꾼 뒤 발행 6회 전멸한 원인. 09-04 실측 재현.)
  // 캘린더가 이미 떠 있어도 표시 월은 아래 루프가 헤더를 읽어 보정하므로 닫을 필요가 없다.
  await page.locator(dateInput).click({ timeout: 5_000 });
  const calendar = page.locator(".ui-datepicker:visible");
  await calendar.waitFor({ state: "visible", timeout: 5_000 });
  await page.waitForTimeout(200);

  const targetYear = target.getFullYear();
  const targetMonth = target.getMonth() + 1; // 1~12
  const targetDay = target.getDate();

  // 최대 24번까지 prev/next로 이동 시도 (2년 범위면 충분).
  for (let i = 0; i < 24; i++) {
    const cur = await readDatepickerYearMonth(page);
    if (!cur) {
      throw new Error("datepicker 헤더에서 연/월을 읽지 못했습니다.");
    }
    if (cur.year === targetYear && cur.month === targetMonth) break;

    const targetTotal = targetYear * 12 + targetMonth;
    const curTotal = cur.year * 12 + cur.month;
    const navSel =
      targetTotal > curTotal
        ? "button.ui-datepicker-next"
        : "button.ui-datepicker-prev";
    const navBtn = calendar.locator(navSel);
    if (!(await navBtn.count())) {
      throw new Error(`${navSel} 버튼이 없습니다 (현재 ${cur.year}-${cur.month}, 목표 ${targetYear}-${targetMonth}).`);
    }
    const disabled = await navBtn.evaluate((el) =>
      el.classList.contains("ui-state-disabled") ||
      el.hasAttribute("disabled")
    );
    if (disabled) {
      throw new Error(
        `${navSel} 비활성 — 더 이상 이동 불가 (현재 ${cur.year}-${cur.month}, 목표 ${targetYear}-${targetMonth}).`
      );
    }
    await navBtn.click({ timeout: 5_000 });
    await page.waitForTimeout(200);
  }

  const shown = await readDatepickerYearMonth(page);
  if (shown?.year !== targetYear || shown.month !== targetMonth) {
    throw new Error(`목표 월 ${targetYear}-${targetMonth}에 도달하지 못했습니다.`);
  }
  // A calendar day can have a rectangle outside its scrollable panel. Raw coordinates
  // clicked the editor underneath in the live incident. Locator clicks scroll and hit-test.
  await calendar.locator("button.ui-state-default:visible:not(:disabled):not(.ui-state-disabled):not(.ui-datepicker-other-month *):not(.ui-datepicker-unselectable *)")
    .filter({ hasText: new RegExp(`^\\s*${targetDay}\\s*$`) })
    .click({ timeout: 5_000 });
  await page.waitForTimeout(400);
}

// 캘린더 헤더에서 현재 표시 중인 연/월 추출.
// jQuery UI는 보통 .ui-datepicker-month, .ui-datepicker-year 두 element가 따로 있다.
async function readDatepickerYearMonth(
  page: Page
): Promise<{ year: number; month: number } | null> {
  return await page.locator(".ui-datepicker:visible").evaluate((calendar) => {
    const monthEl = calendar.querySelector(".ui-datepicker-month");
    const yearEl = calendar.querySelector(".ui-datepicker-year");
    const monthText = (monthEl?.textContent || "").trim();
    const yearText = (yearEl?.textContent || "").trim();

    // year 추출
    const yearMatch = yearText.match(/(20\d\d)/);
    if (!yearMatch) return null;
    const year = Number(yearMatch[1]);

    // month — "5월" 또는 "May" 같은 텍스트.
    const koMatch = monthText.match(/(\d{1,2})\s*월/);
    if (koMatch) {
      return { year, month: Number(koMatch[1]) };
    }
    const months = [
      "January","February","March","April","May","June",
      "July","August","September","October","November","December",
    ];
    const enIdx = months.findIndex((m) => m === monthText);
    if (enIdx >= 0) return { year, month: enIdx + 1 };

    // 마지막 시도: 헤더 전체 텍스트에서 숫자 month 패턴
    const fullText = (
      calendar.querySelector(".ui-datepicker-header")?.textContent || ""
    ).trim();
    const numMatch = fullText.match(/(\d{1,2})\s*\/?\s*월?\s*(20\d\d)?/);
    if (numMatch) {
      return { year, month: Number(numMatch[1]) };
    }
    return null;
  });
}

async function setReserveTime(page: Page, when: Date) {
  // 발행 패널이 닫혀있으면 다시 연다.
  await ensurePublishPanelOpen(page);

  // 1) '예약' 라디오를 input.checked로 직접 클릭 (data-testid="preTimeRadioBtn").
  //    selectRadioByText는 label 텍스트 매칭인데, 일부 케이스에서 label 클릭 직후
  //    React가 패널을 reflow하며 visibility가 짧게 깨지는 듯. 직접 input click이 더 안정.
  // 실제 클릭 우선: 라디오 input은 숨겨진 경우가 많아 label 좌표를 누른다. 안 먹으면 DOM click.
  const preTimeRadio = 'input[class*="radio_item__"][data-testid="preTimeRadioBtn"]';
  const reservedPlan = await page.evaluate((sel: string): ClickPlan => {
    const radio = document.querySelector(sel) as HTMLInputElement | null;
    if (!radio) return false;
    const target = (radio.closest("label") as HTMLElement | null) ?? radio;
    const r = target.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    radio.click();
    return true;
  }, preTimeRadio);
  await applyClickPlan(page, reservedPlan);
  await page.waitForTimeout(250);
  const reserved = await page.evaluate((sel: string) => {
    const radio = document.querySelector(sel) as HTMLInputElement | null;
    if (!radio) return { ok: false, reason: "radio not found" };
    if (!radio.checked) radio.click(); // 마우스 클릭이 먹지 않은 경우의 보정
    return { ok: true, checked: radio.checked };
  }, preTimeRadio);
  if (!reserved.ok) {
    throw new Error(`예약 라디오 클릭 실패: ${reserved.reason}`);
  }
  await page.waitForTimeout(600);

  // 2) 날짜 위젯이 뜰 때까지 대기. 안 뜨면 패널이 닫힌 것 → 다시 열고 라디오 다시.
  //    ⚠️ [class*='option_time__']를 신호로 쓰면 안 된다 — '발행 시간' 행 전체를 감싸는 wrapper라
  //    '현재'가 선택된 상태에서도 항상 보인다(2026-09-04 DOM 실측). 예약이 실제로 선택됐는지는
  //    input[class*='input_date__']의 존재로만 판정된다.
  let optionVisible = await reserveWidgetReady(page);

  if (!optionVisible) {
    // 패널이 닫혔거나 아직 mount 안 됨 → 재오픈 후 한 번 더 시도.
    await ensurePublishPanelOpen(page);
    await page.evaluate(() => {
      const r = document.querySelector(
        'input[class*="radio_item__"][data-testid="preTimeRadioBtn"]'
      ) as HTMLInputElement | null;
      r?.click();
    });
    await page.waitForTimeout(800);
    optionVisible = await reserveWidgetReady(page);
  }

  if (!optionVisible) {
    const radios = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll<HTMLInputElement>("input[class*='radio_item__']")
      ).map((r) => ({
        testid: r.getAttribute("data-testid"),
        value: r.value,
        checked: r.checked,
      }))
    );
    const layerVisible = await page
      .locator("[class*='layer_publish__']")
      .first()
      .isVisible()
      .catch(() => false);
    throw new Error(
      `예약 날짜 입력칸이 안 보임. layerVisible=${layerVisible}, radios=${JSON.stringify(radios)}`
    );
  }

  // 3) 분은 10분 단위로 내림.
  const rounded = roundDownTo10Min(when);

  // 4) 날짜 선택 — jQuery UI datepicker.
  await pickDateViaCalendar(page, rounded);

  // Do not reopen after picking the date: that may reset other publish settings.
  // Allow a bounded render delay, then report the observed controls without guessing a cause.
  const dateSelector = "[class*='option_time__'] input[class*='input_date__']";
  const hourSelector = "[class*='option_time__'] select[class*='hour_option__']";
  const minuteSelector = "[class*='option_time__'] select[class*='minute_option__']";
  const hourStr = String(rounded.getHours()).padStart(2, "0");
  const minStr = String(rounded.getMinutes()).padStart(2, "0");
  const timeout = 5_000;
  let stage = "after-date";
  try {
    await page.locator(dateSelector).waitFor({ state: "visible", timeout });
    if (!(await page.locator(preTimeRadio).isChecked({ timeout }))) {
      throw new Error("Reservation radio is not checked after date selection");
    }
    const selectedDate = await page.locator(dateSelector).inputValue({ timeout });
    const parts = selectedDate.match(/\d+/g)?.map(Number);
    if (!parts || parts.length !== 3 || parts[0] !== rounded.getFullYear() || parts[1] !== rounded.getMonth() + 1 || parts[2] !== rounded.getDate()) {
      throw new Error(`예약 날짜가 목표와 다릅니다: ${selectedDate}`);
    }
    stage = "hour";
    await page.locator(hourSelector).selectOption(hourStr, { timeout });
    stage = "minute";
    await page.locator(minuteSelector).selectOption(minStr, { timeout });
    await page.waitForTimeout(300);
    stage = "verify";
    if (!(await reserveWidgetReady(page)) || !(await page.locator(preTimeRadio).isChecked({ timeout })) ||
        await page.locator(dateSelector).inputValue({ timeout }) !== selectedDate ||
        await page.locator(hourSelector).inputValue({ timeout }) !== hourStr ||
        await page.locator(minuteSelector).inputValue({ timeout }) !== minStr) {
      throw new Error("예약 날짜·시간이 유지되지 않았습니다. 발행을 중단합니다.");
    }
  } catch (cause) {
    const state = await page.evaluate((selectors) => {
      return Object.fromEntries(Object.entries(selectors).map(([name, selector]) => {
        const elements = Array.from(document.querySelectorAll<HTMLElement>(selector));
        return [name, {
          count: elements.length,
          elements: elements.slice(0, 5).map((el) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            return {
              visible: rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none",
              disabled: el.matches(":disabled"),
              value: el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.value : undefined,
              checked: el instanceof HTMLInputElement ? el.checked : undefined,
              options: el instanceof HTMLSelectElement
                ? Array.from(el.options).slice(0, 60).map((option) => ({ value: option.value, disabled: option.disabled }))
                : undefined,
            };
          }),
        }];
      }));
    }, {
      panel: "[class*='layer_publish__']",
      time: "[class*='option_time__']",
      radio: preTimeRadio,
      date: dateSelector,
      hour: hourSelector,
      minute: minuteSelector,
      calendar: ".ui-datepicker",
    }).catch((error: unknown) => ({ diagnosticError: error instanceof Error ? error.message : String(error) }));
    const targetDate = `${rounded.getFullYear()}-${String(rounded.getMonth() + 1).padStart(2, "0")}-${String(rounded.getDate()).padStart(2, "0")}`;
    throw new Error(
      `Reservation time selection failed: stage=${stage}, target=${targetDate} ${hourStr}:${minStr}, state=${JSON.stringify(state)}; ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
  }
}

export { setReserveTime as __testSetReserveTime };

function roundDownTo10Min(d: Date): Date {
  const r = new Date(d.getTime());
  r.setMinutes(Math.floor(r.getMinutes() / 10) * 10);
  r.setSeconds(0);
  r.setMilliseconds(0);
  return r;
}


async function setTags(page: Page, tags: string[]) {
  const input = page.locator("input[class*='tag_input__']").first();
  for (const t of normalizeNaverTags(tags).slice(0, 10)) {
    await input.click({ timeout: 3000 });
    await input.fill(t);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
  }
  // 입력란에서 evaluate로 안전하게 blur — DOM click을 추가로 트리거하지 않음.
  await page.evaluate(() => {
    const el = document.querySelector(
      "input[class*='tag_input__']"
    ) as HTMLInputElement | null;
    el?.blur();
  });
  await page.waitForTimeout(200);
}

// ====================================================================
// 기존 발행 글 수정 — 본문 끝에 관련글 URL을 덧붙인다.
// ====================================================================

export interface AppendToPostInput {
  blogId: string;
  logNo: string;
  // 본문 끝에 붙일 URL 목록. 각 URL을 타이핑+Enter하면 네이버가 썸네일 카드(oglink)로 자동 변환한다.
  // URL 사이에는 빈 줄 2개를 넣는다.
  appendUrls: string[];
  // 본문에 이 URL 중 하나라도 이미 있으면 중복으로 보고 건너뛴다.
  headed?: boolean;
  // true면 '발행(수정 완료)' 버튼을 누르기 직전에 멈춘다(검증용).
  stopBeforeFinalSubmit?: boolean;
  onStep?: (step: string) => void;
}

export interface AppendToPostResult {
  ok: boolean;
  lastStep: string;
  // 본문에 이미 블록이 있어 건너뛴 경우 true.
  skipped?: boolean;
  error?: string;
}

// PostWriteForm?logNo= 로 기존 글을 에디터에 로드 → 본문 끝으로 caret 이동 →
// URL을 한 줄씩 타이핑(네이버가 썸네일 카드로 변환) → '발행' 패널을 열어 수정 완료.
// 공개글을 건드리므로 stopBeforeFinalSubmit로 먼저 검증한 뒤 실제 적용한다.
export async function appendToExistingPost(
  input: AppendToPostInput
): Promise<AppendToPostResult> {
  const sessionExists = await fs.stat(sessionPath("naver.json")).catch(() => null);
  if (!sessionExists) {
    return { ok: false, lastStep: "preflight", error: `세션 없음: ${sessionPath("naver.json")}. npm run naver:login 실행 필요.` };
  }

  const browser: Browser = await chromium.launch(chromiumLaunchOptions(!input.headed));
  const context: BrowserContext = await newContextOrClose(browser, {
    storageState: sessionPath("naver.json"),
    ...desktopContextOptions(browser),
  });
  attachNaverActivityLog(context, { module: "publisher" });

  let lastStep = "navigate";
  const step = (value: string) => {
    lastStep = value;
    input.onStep?.(value);
  };

  try {
    const page = await context.newPage();
    step("navigate");
    await page.goto(
      `https://blog.naver.com/PostWriteForm.naver?blogId=${input.blogId}&logNo=${encodeURIComponent(input.logNo)}`,
      { waitUntil: "domcontentloaded", timeout: 60_000 }
    );
    await page.waitForTimeout(8_000);

    if (/nid\.naver\.com\/nidlogin/.test(page.url())) {
      throw new Error("네이버 세션이 만료됐습니다. npm run naver:login으로 다시 로그인해주세요.");
    }

    step("dismiss-help-dim");
    await dismissHelpDim(page);

    // 기존 글이 제대로 로드됐는지 확인(제목·본문 문단 존재).
    step("verify-loaded");
    const loaded = await page.evaluate(() => {
      const title = document.querySelector(".se-title-text, .se-section-documentTitle");
      const paras = document.querySelectorAll(".se-section-text .se-text-paragraph");
      return { hasTitle: Boolean(title), paraCount: paras.length };
    });
    if (!loaded.hasTitle || loaded.paraCount === 0) {
      throw new Error(`수정 화면에 기존 글이 로드되지 않음(title=${loaded.hasTitle}, paras=${loaded.paraCount})`);
    }

    const urls = input.appendUrls.filter((u) => u && u.trim());
    if (urls.length === 0) {
      await browser.close();
      return { ok: true, lastStep: "no-urls", skipped: true };
    }

    // 중복 방지 — 본문에 이미 이 URL들 중 하나라도 있으면 건너뛴다(logNo 단위 비교).
    const already = await page.evaluate(
      ([needles]: [string[]]) => {
        const body = document.querySelector(".se-section-text");
        const text = body ? body.textContent || "" : "";
        // a 태그 href + oglink href도 본다.
        const hrefs = Array.from(document.querySelectorAll(".se-section-text a")).map(
          (a) => (a as HTMLAnchorElement).href
        );
        const blob = text + " " + hrefs.join(" ");
        return needles.some((n) => {
          const logNo = n.match(/\/(\d+)(?:\?|$)/)?.[1];
          return logNo ? blob.includes(logNo) : blob.includes(n);
        });
      },
      [urls] as [string[]]
    );
    if (already) {
      await browser.close();
      return { ok: true, lastStep: "skip-duplicate", skipped: true };
    }

    step("focus-body-end");
    await focusBodyEnd(page, loaded.paraCount);
    step("type-urls");
    await typeRelatedUrls(page, urls);

    // 발행(수정 완료) 패널 열기.
    step("open-publish-panel");
    await openPublishPanel(page);

    if (input.stopBeforeFinalSubmit) {
      step("stop-before-final");
      if (input.headed) await page.waitForTimeout(8_000);
      await browser.close();
      return { ok: true, lastStep };
    }

    step("click-final-publish");
    await page.click("button[class*='confirm_btn__']", { timeout: 8000 });
    await page.waitForTimeout(4_000);

    await saveSessionState(context).catch(() => {});
    await browser.close();
    return { ok: true, lastStep };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await browser.close();
    } catch {
      // ignore
    }
    return { ok: false, lastStep, error: msg };
  }
}

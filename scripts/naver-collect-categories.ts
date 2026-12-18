// 네이버 블로그 카테고리(이름 ↔ categoryNo) 매핑을 수집해 JSON으로 저장.
//
// 사용법: `npm run naver:categories`
//   - 사전 조건: `npm run naver:login`으로 .playwright-session/naver.json 필요.
//   - 환경변수 NAVER_BLOG_ID (필수).
//
// 데이터 출처: PostWriteFormManagerOptions.naver
//   - 글쓰기 화면이 호출하는 내부 API. 본인 블로그 한정으로 categoryFormViewList를 반환.
//   - 응답 구조:
//       { result: { formView: { categoryListFormView: {
//           defaultCategoryId, categoryFormViewList: [{ categoryNo, categoryName, parentCategoryNo, ... }]
//       } } } }
//   - parentCategoryNo === -1 이면 1차 분류, 그 외는 자식.
//   - ⚠️ 세션 만료 시 이 API는 401이 아니라 HTTP 200 + nidlogin 리다이렉트 <script> HTML을 준다.
//     그래서 resp.ok()로는 못 걸러진다 → 본문이 '{'로 시작하는지 먼저 확인한다.
//     (2026-08-07 사고: "Unexpected token '<'" JSON 파싱 에러의 실제 원인이 세션 만료였음)
//
// 출력: data/naver-category-map.json
//   {
//     blogId, fetchedAt,
//     defaultCategoryNo,
//     categories: [ { categoryNo, name, parentCategoryNo, open } ]
//   }

import "./_account-arg";
import { withNaverCliLock } from "./_naver-cli-lock";
import { chromium } from "playwright";
import { requireBlogId } from "../src/lib/blog-identity";
import path from "node:path";
import fs from "node:fs/promises";
import { ensureNaverSession } from "../src/lib/ensure-naver-session";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { dataPath, sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");
const OUTPUT_PATH = dataPath("naver-category-map.json");


interface CategoryFormView {
  categoryNo: number;
  categoryName: string;
  parentCategoryNo: number;
  directorySeq: number;
  open: boolean;
  blockYn: boolean;
}

interface ManagerOptionsResponse {
  isSuccess: boolean;
  result: {
    formView: {
      categoryListFormView: {
        defaultCategoryId: number;
        categoryFormViewList: CategoryFormView[];
      };
    };
  };
}

interface OutputCategory {
  categoryNo: number;
  name: string;
  parentCategoryNo: number; // -1이면 1차 분류
  open: boolean;
  directorySeq?: number;
}

async function main() {
  const stat = await fs.stat(SESSION_PATH).catch(() => null);
  if (!stat) {
    console.error(
      `[naver-categories] 세션 없음: ${SESSION_PATH}\n` +
        `먼저 \`npm run naver:login\`을 실행해주세요.`
    );
    process.exit(1);
  }
  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });

  // 세션이 만료됐으면 이 API는 HTTP 200 + nidlogin 리다이렉트 HTML을 준다(아래 참고).
  // 먼저 세션을 보증해 자격증명이 있으면 자동 재로그인으로 복구한다.
  const session = await ensureNaverSession({ onStep: (m) => console.log(`[naver-categories] ${m}`) });
  if (!session.ok) {
    console.error(`[naver-categories] ${session.message}`);
    process.exit(1);
  }

  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    ...desktopContextOptions(browser),
  });

  const url = `https://blog.naver.com/PostWriteFormManagerOptions.naver?blogId=${requireBlogId()}`;
  // PostWriteForm에서 호출하는 API라 Referer를 맞춰주는 편이 안전.
  const resp = await context.request.get(url, {
    headers: {
      Referer: `https://blog.naver.com/PostWriteForm.naver?blogId=${requireBlogId()}`,
      Accept: "application/json, text/plain, */*",
    },
    timeout: 30_000,
  });

  if (!resp.ok()) {
    console.error(
      `[naver-categories] HTTP ${resp.status()} - ${url}\n` +
        `세션이 만료됐을 수 있습니다. \`npm run naver:login\` 다시 실행해주세요.`
    );
    await browser.close();
    process.exit(1);
  }

  // 세션 만료 시 네이버는 401이 아니라 HTTP 200 + nidlogin으로 튕기는 <script> HTML을 준다.
  // 그대로 resp.json()에 넘기면 "Unexpected token '<'"라는 원인 불명 에러가 되므로 먼저 걸러낸다.
  const raw = await resp.text();
  if (!raw.trimStart().startsWith("{")) {
    const isLoginRedirect = /nidlogin|nid\.naver\.com/.test(raw);
    console.error(
      isLoginRedirect
        ? `[naver-categories] 세션 만료 — 네이버가 로그인 페이지를 반환했습니다.\n` +
            `\`npm run naver:login\`으로 다시 로그인한 뒤 재실행해주세요.`
        : `[naver-categories] JSON이 아닌 응답: ${raw.slice(0, 200)}`
    );
    await browser.close();
    process.exit(1);
  }

  const data = JSON.parse(raw) as ManagerOptionsResponse;
  if (!data.isSuccess) {
    console.error("[naver-categories] 응답 isSuccess=false:", JSON.stringify(data).slice(0, 300));
    await browser.close();
    process.exit(1);
  }

  const list = data.result.formView.categoryListFormView.categoryFormViewList;
  const defaultCategoryNo =
    data.result.formView.categoryListFormView.defaultCategoryId;

  const categories: OutputCategory[] = list.map((c) => ({
    categoryNo: c.categoryNo,
    name: c.categoryName,
    parentCategoryNo: c.parentCategoryNo, // -1 = 최상위
    open: c.open,
    // 카테고리 주제분류(네이버 주제 번호, 0 = 선택 안 함) — 12-18 개편 뒤 사용자가 카테고리마다 지정.
    directorySeq: c.directorySeq,
  }));

  // 정렬: 1차 분류(부모=-1) → 자식 묶음. directorySeq를 존중하기 위해 원래 순서를
  // 보존하지만 출력 가독성을 위해 부모 → 자식 묶음으로 재배치.
  const ordered: OutputCategory[] = [];
  const tops = categories.filter((c) => c.parentCategoryNo === -1);
  for (const top of tops) {
    ordered.push(top);
    const children = categories.filter((c) => c.parentCategoryNo === top.categoryNo);
    ordered.push(...children);
  }
  // 부모가 -1도 아니고 위 어디에도 없는 고아는 마지막에
  for (const c of categories) {
    if (!ordered.includes(c)) ordered.push(c);
  }

  const payload = {
    blogId: requireBlogId(),
    fetchedAt: new Date().toISOString(),
    defaultCategoryNo,
    categories: ordered,
  };

  await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2), "utf8");
  console.log(`[naver-categories] ✅ 저장: ${OUTPUT_PATH}`);
  console.log(
    `[naver-categories] 총 ${ordered.length}개 (default=${defaultCategoryNo})`
  );
  console.table(
    ordered.map((c) => ({
      no: c.categoryNo,
      parent: c.parentCategoryNo,
      name: c.name,
      open: c.open,
    }))
  );

  await browser.close();
}

withNaverCliLock("naver-categories", "터미널 카테고리 수집", main).catch((err) => {
  console.error("[naver-categories] 실패:", err);
  process.exit(1);
});

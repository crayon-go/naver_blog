import type { Locator } from "playwright";

// 네이버 공감(하트) 버튼 공통 클릭 로직.
// 검색 하트(PC PostView)와 이웃새글 하트(section.blog 피드 카드)가 함께 사용한다.
//
// probe 실측(2026-06-12, scripts/probe-like2.ts · probe-feed-like.ts):
// - 공감 위젯 구조는 PostView·피드 모두 동일:
//   .u_likeit_list_module (모듈 루트)
//     ├─ a.u_likeit_button._face       ← 보이는 하트 얼굴. aria-pressed로 상태 표시
//     └─ ul.u_likeit_layer li.like a.u_likeit_list_button[data-type='like'] ← 실제 트리거
// - face 버튼에 대한 어떤 클릭(dispatchEvent·trusted click·mouse 좌표)도 더 이상 동작하지
//   않는다(공감 API 호출 0건). 과거(2026-06-07)에는 face dispatch가 동작했으나 위젯이 바뀜.
// - 레이어의 공감 버튼은 레이어가 hidden(0x0)이어도 mouseover→mousedown→mouseup→click
//   dispatch에 반응해 공감 API(apis.naver.com/blogserver/like/v1/...)가 호출된다.
// - 이미 누른 버튼을 다시 누르면 공감이 취소되므로, 누르기 전 상태 판정이 필수다.
//
// 성공 판정(2026-06-18 보강): 과거에는 face의 aria-pressed만 3초 동안 봤는데, 특정 렌더에서
// 레이어는 토글됐지만 face 미러가 늦게 갱신되면 실제로는 공감됐는데도 '실패'로 오판했다
// (한 페이지 10개가 통째로 실패하고 다음 페이지부터 정상 — 서버 차단이 아니라 감지 결함).
// 그래서 (1) 공감 API 응답(network)을 1차 권위 신호로 보고, (2) DOM 판정을 누르기 전과 동일하게
// face·레이어 양쪽 + 'on' class로 넓히고, (3) 폴링을 ~6초로 늘리고, (4) 미확인 시 1회만
// '재누름 금지' 가드(네트워크 미확인 AND 아직 안눌림 AND 레이어 존재) 하에 재시도한다.
// 이미 눌린 걸 다시 누르면 취소되므로 재시도 가드는 절대 완화하면 안 된다.

export type LikeClickStatus = "liked" | "already-liked" | "skipped" | "failed";

export interface LikeClickResult {
  status: LikeClickStatus;
  message: string;
}

// 공감 API. 응답(2xx)이 관측되면 토글이 아니라 '공감 등록'이 확실하다(누르기 전 already-liked 가드 통과 후에만 dispatch하므로).
// search/contents는 공감 수 조회(읽기)라 성공 판정에서 뺀다 — 화면이 공감 수를 다시 불러오기만 해도
// 공감이 등록된 것으로 오판할 수 있다(2026-10-06).
const LIKE_API = /apis\.naver\.com\/blogserver\/like\/v1\/(?!search\/)/;

interface LikeState {
  liked: boolean;
  hasLayerButton: boolean;
  faceAria: string | null;
  layerAria: string | null;
  faceCls: string;
  layerCls: string | null;
}

// faceButton: a.u_likeit_button locator (검색 하트=PostView 문서/mainFrame 안, 이웃새글=div.item 안)
export async function clickLikeButton(faceButton: Locator): Promise<LikeClickResult> {
  if ((await faceButton.count().catch(() => 0)) === 0) {
    return { status: "skipped", message: "공감 버튼을 찾지 못함" };
  }

  const page = faceButton.page();
  await faceButton.evaluate((el) => el.scrollIntoView({ block: "center", inline: "center" })).catch(() => {});
  await page.waitForTimeout(400);

  // reaction.js 바인딩 대기(중요): 피드 카드의 공감 위젯은 로드 직후 aria-pressed가 없다가
  // ~1초 뒤 reaction.js가 face/레이어에 실제 상태(true/false)를 채운다(probe 2026-06-22).
  // 이 바인딩 전에 initial을 읽으면 '이미 공감됨' 글도 false로 오판→dispatch→기존 공감을 "취소"시킨다.
  // (4페이지부터 이미 누른 글이 많아 통째로 실패하던 근본 원인.) face/레이어 중 하나라도
  // aria-pressed가 세팅될 때까지 최대 ~3초 기다린다.
  await faceButton
    .evaluate((el) => {
      const module_ = el.closest(".u_likeit_list_module");
      const layerBtn =
        module_?.querySelector("li.like a.u_likeit_list_button") ??
        module_?.querySelector("a.u_likeit_list_button[data-type='like']") ??
        null;
      return el.getAttribute("aria-pressed") != null || layerBtn?.getAttribute("aria-pressed") != null;
    })
    .then(async (ready) => {
      if (ready) return;
      for (let i = 0; i < 12; i++) {
        await page.waitForTimeout(250);
        const set = await faceButton
          .evaluate((el) => {
            const m = el.closest(".u_likeit_list_module");
            const lb =
              m?.querySelector("li.like a.u_likeit_list_button") ??
              m?.querySelector("a.u_likeit_list_button[data-type='like']") ??
              null;
            return el.getAttribute("aria-pressed") != null || lb?.getAttribute("aria-pressed") != null;
          })
          .catch(() => false);
        if (set) return;
      }
    })
    .catch(() => {});

  // 상태 판정: face와 레이어 버튼 어느 쪽이든 눌림이면 '이미하트'. (aria-pressed='true' 또는 class에 'on')
  // 누르기 전·후·재시도 가드에서 동일한 권위 기준을 쓴다 — 비대칭 판정이 과거 오판의 근본 원인이었다.
  const readState = (): Promise<LikeState | null> =>
    faceButton
      .evaluate((el) => {
        const module_ = el.closest(".u_likeit_list_module");
        const layerBtn =
          module_?.querySelector<HTMLElement>("li.like a.u_likeit_list_button") ??
          module_?.querySelector<HTMLElement>("a.u_likeit_list_button[data-type='like']") ??
          null;
        const pressed = (target: Element | null) =>
          target?.getAttribute("aria-pressed") === "true" || /(^|\s)on(\s|$)/.test(target?.className.toString() ?? "");
        return {
          liked: pressed(el) || pressed(layerBtn),
          hasLayerButton: Boolean(layerBtn),
          faceAria: el.getAttribute("aria-pressed"),
          layerAria: layerBtn?.getAttribute("aria-pressed") ?? null,
          faceCls: el.className.toString().slice(0, 60),
          layerCls: layerBtn?.className.toString().slice(0, 60) ?? null,
        };
      })
      .catch(() => null);

  const initial = await readState();
  if (!initial) return { status: "failed", message: "공감 버튼 상태 확인 실패" };
  if (initial.liked) return { status: "already-liked", message: "이미 공감 누름" };

  // 1회 dispatch 후 ~6초 동안 (1) 공감 API 2xx 응답 또는 (2) 넓힌 DOM 판정으로 성공 확인.
  // 반환값 true = 공감 등록 확정. 네트워크 리스너는 dispatch '전'에 무장해야 응답을 놓치지 않는다.
  const dispatchAndConfirm = async (): Promise<boolean> => {
    let networkConfirmed = false;
    const likeResponse = page
      .waitForResponse(
        (r) => LIKE_API.test(r.url()) && r.request().method() !== "OPTIONS" && r.status() < 400,
        { timeout: 8000 }
      )
      .then(() => true)
      .catch(() => false);
    likeResponse.then((ok) => {
      networkConfirmed = ok;
    });

    await faceButton
      .evaluate((el) => {
        const module_ = el.closest(".u_likeit_list_module") ?? document;
        const target =
          module_.querySelector<HTMLElement>("li.like a.u_likeit_list_button") ??
          module_.querySelector<HTMLElement>("a.u_likeit_list_button[data-type='like']") ??
          (el as HTMLElement);
        for (const type of ["mouseover", "mousedown", "mouseup", "click"]) {
          target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
      })
      .catch(() => {});

    // 적응형 폴링: 네트워크 신호가 1차, DOM 판정이 2차. 둘 중 하나라도 확인되면 즉시 성공.
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(300);
      if (networkConfirmed) return true;
      const s = await readState();
      if (s?.liked) return true;
    }
    // 남은 네트워크 예산(최대 8초)을 마저 기다려 마지막 확인.
    if (await likeResponse) return true;
    const last = await readState();
    return Boolean(last?.liked);
  };

  let ok = await dispatchAndConfirm();

  // 재시도는 정확히 1회. 그리고 '재누름 금지' 가드: 네트워크 미확인 + 다시 읽어도 아직 안눌림 + 레이어 존재일 때만.
  // (첫 dispatch가 이미 등록됐다면 재독에서 liked=true가 잡혀 재누름하지 않는다 — 취소 방지)
  if (!ok) {
    const recheck = await readState();
    if (recheck?.liked) {
      ok = true;
    } else if (recheck && !recheck.liked && recheck.hasLayerButton) {
      ok = await dispatchAndConfirm();
    }
  }

  if (ok) return { status: "liked", message: "공감 완료" };

  // 실패 진단 정보를 남겨 다음 실행에서 '레이어는 토글됐는데 face만 lag'인지 확인 가능하게 한다.
  const diag = await readState();
  const detail = `face=${diag?.faceAria ?? "?"} layer=${diag?.layerAria ?? "?"} cls=${diag?.faceCls ?? "?"}`;
  return {
    status: "failed",
    message: initial.hasLayerButton
      ? `공감 클릭했으나 상태가 바뀌지 않음 (${detail})`
      : `공감 레이어 버튼 없음(위젯 미로딩) (${detail})`,
  };
}

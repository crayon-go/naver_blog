// PC 블로그 상단 타이틀 이미지 생성(2026-12-26, 개편 후에도 예전 건강 블로그 그림이 남아 있어 교체용).
// 업로드는 하지 않는다 — 사용자가 리모콘에서 올린다. 크기는 12-26 공개 화면 실측(지금 그림과 같은 크기라 그대로 갈아 끼운다):
//   호두방정: 타이틀 칸(966×432)이 비어 있고 스킨배경 '상단영역' 그림(높이 582, 가운데 정렬·가로 반복)이 보이는 구조.
//             위 33~72px에는 블로그 메뉴가 겹친다. 넓은 화면에서 반복돼도 이음매가 안 보이게 양 끝은 단순하게 둔다.
//   소담이: 타이틀 966×600 / 차곡이: 타이틀 966×322(칸은 312라 아래 10px은 안 보인다).
// 그림은 새 프로필·모바일 커버를 참고로 넣어 생성하고(글자 없음), 글자는 실제 글꼴로 얹는다.
// 실행: tsx --env-file=.env.local scripts/make-blog-title-images.ts [--art=계정키] (--art=: 그 계정 그림을 다시 생성, 없으면 있는 그림에 글자만 다시 얹음)
import fs from "node:fs";
import path from "node:path";
import { toFile } from "openai";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { imageGatewayClient, resolveImageGatewayConfig } from "../src/lib/image-gateway";

const DIR = path.join(process.cwd(), "data", "blog-identity");
const COMMON = [
  "- 스타일: 참고 그림과 같은 깔끔한 평면 벡터 일러스트, 둥근 모서리, 부드러운 그림자. 사진·실사·3D 금지.",
  "- 글자·숫자·로고·워터마크를 절대 넣지 않는다. 카드와 신문의 글줄은 단순한 선으로만 표현한다.",
  "- 실제 인물, 실제 구단·방송사·정당·기업 로고, 특정 코인 기호를 그리지 않는다.",
].join("\n");

const BLOGS = [
  {
    key: "hodubangjeong", width: 3000, height: 582, transparent: true,
    art: "참고 그림의 호두 캐릭터를 같은 얼굴·색·비율로 그린다. 투명 배경 위에 요소만 둔다(배경색·바닥·원 없음). 오른쪽 끝 4분의 1에는 호두 캐릭터가 한 손에 돋보기를 들고 다른 손으로 반갑게 인사하며 서 있다. 왼쪽 끝 4분의 1에는 접힌 신문 더미 위에 TV, 야구공, 동전 더미, 스마트폰, 말풍선이 보기 좋게 모여 있다. 가운데 절반은 완전히 비운다(제목 자리). 모든 요소는 세로 가운데 40% 높이 안에 들어오고 위아래는 비운다.",
  },
  {
    key: "ai_daily", width: 966, height: 600, transparent: false,
    art: "참고 그림의 펼친 노트·별·연필과 떠오르는 카드들을 같은 색(라벤더·보라, 노랑 포인트)으로 그린 가로 장면. 화면 아래 40%에 펼친 노트와 연필이 가운데 놓이고, 노트에서 작은 카드 여섯 장(말풍선, TV, 축구공, 동전, 로봇 얼굴, 달력 아이콘)이 좌우로 나뉘어 떠올라 있다. 위쪽 가운데 넓은 부분(가로 70%, 위에서 8~58%)은 제목 자리라 밝은 라벤더 배경만 둔다. 배경은 위가 아주 밝은 라벤더, 아래로 갈수록 조금 진해진다. 전체가 밝고 차분하다.",
  },
  {
    key: "moscato21", width: 966, height: 322, transparent: true,
    art: "참고 프로필의 카드 더미를 그린다. 투명 배경 위에 요소만 둔다(배경색·바닥·원·구름 없음). 가운데에 둥근 사각 카드 네 장이 비스듬한 각도로 위아래로 차곡차곡 쌓인 낮고 넓은 더미가 크게 있고, 맨 위 흰 카드에는 민트색 체크 표시가 있다. 카드 색은 위에서부터 흰색, 하늘색, 민트색, 밝은 파랑이다. 더미 왼쪽에 작은 둥근 카드 두 장(돼지 저금통, 오르는 막대그래프), 오른쪽에 작은 둥근 카드 두 장(스마트폰, 연필과 책)이 떠 있다. 짙은 남색 배경 위에 올릴 그림이라 모든 요소는 밝은 색으로 한다. 모든 요소가 그림 안에 완전히 들어오고 잘리지 않는다.",
  },
] as const;

const artPath = (key: string) => path.join(DIR, `${key}-title-art.png`);

async function generateArt(blog: (typeof BLOGS)[number]) {
  const config = resolveImageGatewayConfig();
  if (!config) throw new Error("이미지 게이트웨이 설정 없음");
  const client = imageGatewayClient(config);
  const refs = await Promise.all([`${blog.key}-profile-720.png`, `${blog.key}-cover-1080x1350.jpg`].map((f) =>
    toFile(fs.createReadStream(path.join(DIR, f)), f, { type: f.endsWith("png") ? "image/png" : "image/jpeg" })));
  const res = (await client.images.edit({
    model: config.primaryDeployment, image: refs, size: "1536x1024", n: 1,
    prompt: `첨부한 블로그 프로필·커버와 한 세트인, 블로그 PC 상단에 걸 가로 일러스트를 새로 만들어줘.\n${blog.art}\n${COMMON}`,
    ...(blog.transparent ? { background: "transparent", output_format: "png" } : {}),
    ...(config.quality ? { quality: config.quality } : {}),
  } as never, { timeout: 300_000 })) as unknown as { data: { b64_json?: string }[] };
  const b64 = res.data?.[0]?.b64_json;
  if (!b64) throw new Error(`${blog.key}: 그림이 비어 있음`);
  fs.writeFileSync(artPath(blog.key), Buffer.from(b64, "base64"));
}

const chips = (items: string[], style: string) => `<div class="chips">${items.map((t) => `<span style="${style}">${t}</span>`).join("")}</div>`;

function html(key: string, width: number, height: number): string {
  const art = `data:image/png;base64,${fs.readFileSync(artPath(key)).toString("base64")}`;
  const font = `data:font/otf;base64,${fs.readFileSync(path.join(process.cwd(), "assets/fonts/Pretendard-Black.otf")).toString("base64")}`;
  const base = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Jua&family=Gowun+Dodum&family=Noto+Sans+KR:wght@500;700&display=block"><style>
    @font-face{font-family:PB;src:url(${font})} *{margin:0;box-sizing:border-box} body{width:${width}px;height:${height}px;overflow:hidden;position:relative;font-family:'Noto Sans KR'}
    .t{position:absolute;white-space:nowrap} .chips{display:flex;gap:8px} .chips span{border-radius:99px;font-weight:700;line-height:1}</style>`;
  if (key === "hodubangjeong") return `${base}<body style="background:linear-gradient(#fff6e6,#ffeccb)">
    <svg class="t" style="left:0;top:0" width="3000" height="582"><path d="M0 505 Q375 450 750 505 T1500 505 T2250 505 T3000 505 V582 H0Z" fill="#ffd9a0"/><path d="M0 540 Q250 505 500 540 T1000 540 T1500 540 T2000 540 T2500 540 T3000 540 V582 H0Z" fill="#f9a94f"/></svg>
    ${[0, 1].map((side) => `<div style="position:absolute;left:${side ? 1500 : 850}px;top:154px;width:650px;height:620px;background:url(${art}) ${side ? "100%" : "0"} 100%/1260px no-repeat"></div>`).join("")}
    <div class="t" style="left:0;width:3000px;top:128px;text-align:center;color:#4a2c18">
      <div style="font-size:27px;font-weight:700;color:#c9611a">오늘 많이 찾는 소식, 한입 크기로</div>
      <div style="font-family:Jua;font-size:60px;line-height:1.15;margin-top:14px">호두방정의</div>
      <div style="font-family:Jua;font-size:92px;line-height:1.1;color:#e8701a">오늘 이슈 한입</div>
      <div style="display:flex;justify-content:center;margin-top:24px">${chips(["이슈", "연예", "스포츠", "지원금", "재테크", "IT·AI"], "background:#fff;color:#6b3d1c;font-size:18px;padding:10px 14px;border:2px solid #ffc98a")}</div>
    </div>`;
  if (key === "ai_daily") return `${base}<body><img src="${art}" style="position:absolute;left:0;top:-22px;width:966px">
    <div class="t" style="left:0;width:966px;top:58px;text-align:center;color:#3b2470">
      <div style="font-size:23px;font-weight:700;color:#7a55c7">복잡한 소식을 소담하게</div>
      <div style="font-family:Jua;font-size:80px;line-height:1.2;margin-top:12px">소담한 오늘 정리노트</div>
      <div style="display:flex;justify-content:center;margin-top:20px">${chips(["오늘의 이슈", "드라마·예능", "지원금", "금융", "AI 사용법"], "background:#fff;color:#5a37a8;font-size:18px;padding:10px 16px")}</div>
    </div>`;
  const stars = [[40, 30], [300, 44], [430, 26], [470, 250], [352, 150], [505, 120], [930, 40], [915, 270], [610, 22], [20, 200]]
    .map(([x, y], n) => `<circle cx="${x}" cy="${y}" r="${n % 3 ? 1.6 : 2.6}" fill="#cfe6ff" opacity=".8"/>`).join("");
  return `${base}<body style="background:linear-gradient(100deg,#0f1e3d,#163066 60%,#1f4a8f)">
    <svg class="t" style="left:0;top:0" width="966" height="322">${stars}<path d="M480 322 Q560 262 660 282 T840 270 T966 262 V322Z" fill="#2a5cab" opacity=".45"/></svg>
    <img src="${art}" style="position:absolute;right:-6px;top:-20px;height:350px">
    <div class="t" style="left:56px;top:50px;color:#fff">
      <div style="font-size:20px;font-weight:700;color:#7fe3c4">알아 두면 쓸모 있는 정보</div>
      <div style="font-family:PB;font-size:62px;line-height:1.18;letter-spacing:-2px;margin-top:10px">차곡차곡<br>정보노트</div>
      <div style="margin-top:18px">${chips(["재테크", "청약·절세", "스마트폰·AI", "자격증·부업"], "background:rgba(255,255,255,.16);color:#eaf4ff;font-size:16px;padding:9px 13px")}</div>
    </div>`;
}

async function main() {
  const redraw = process.argv.filter((a) => a.startsWith("--art=")).map((a) => a.slice(6));
  await Promise.all(BLOGS.filter((b) => redraw.includes(b.key) || !fs.existsSync(artPath(b.key))).map(generateArt));
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    await Promise.all(BLOGS.map(async ({ key, width, height }) => {
      const page = await browser.newPage({ viewport: { width, height } });
      await page.setContent(html(key, width, height), { waitUntil: "networkidle" });
      await page.evaluate("document.fonts.ready");
      const out = path.join(DIR, `${key}-title-${width}x${height}.png`);
      await page.screenshot({ path: out });
      console.log(out, `${Math.round(fs.statSync(out).size / 1024)}KB`);
    }));
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });

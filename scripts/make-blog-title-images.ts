// PC 블로그 상단 타이틀 이미지 생성(2026-12-26, 개편 후에도 예전 건강 블로그 그림이 남아 있어 교체용).
// 업로드는 하지 않는다 — 사용자가 리모콘에서 올린다. 세 블로그 모두 타이틀 966×322로 통일한다(사용자 결정, 12-26).
//   차곡이는 칸이 312라 아래 10px은 안 보인다. 호두방정은 예전 그림이 타이틀이 아니라 스킨배경 상단영역에 있어
//   그것을 지우고 타이틀로 올려야 한다. 소담이는 칸 높이가 600이라 322로 줄여야 그림이 반복되지 않는다.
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
    key: "hodubangjeong",
    art: "참고 그림의 호두 캐릭터를 같은 얼굴·색·비율로 그린다. 투명 배경 위에 요소만 둔다(배경색·바닥·원 없음). 가운데에 호두 캐릭터가 한 손에 돋보기를 들고 다른 손으로 반갑게 인사하며 크게 서 있다. 왼쪽에 작은 둥근 흰 카드 두 장(TV, 야구공), 오른쪽에 작은 둥근 흰 카드 두 장(동전 더미, 신문)이 떠 있다. 카드는 호두와 겹치지 않는다. 밝은 크림색 배경 위에 올릴 그림이라 카드에 옅은 주황 테두리를 두른다. 모든 요소가 그림 안에 완전히 들어오고 잘리지 않는다.",
  },
  {
    key: "ai_daily",
    art: "참고 그림의 펼친 노트·별·연필을 같은 모양과 색(라벤더·보라, 노랑 포인트)으로 그린다. 투명 배경 위에 요소만 둔다(배경색·바닥·원·구름 없음). 가운데에 펼친 노트가 크게 있고 그 위에 노란 별, 노트 위에 비스듬히 놓인 연필이 있다. 노트 왼쪽에 작은 둥근 흰 카드 두 장(TV, 축구공), 오른쪽에 작은 둥근 흰 카드 두 장(동전, 로봇 얼굴)이 떠 있다. 밝은 라벤더 배경 위에 올릴 그림이라 윤곽이 또렷하게 한다. 모든 요소가 그림 안에 완전히 들어오고 잘리지 않는다.",
  },
  {
    key: "moscato21",
    art: "참고 프로필의 카드 더미를 그린다. 투명 배경 위에 요소만 둔다(배경색·바닥·원·구름 없음). 가운데에 둥근 사각 카드 네 장이 비스듬한 각도로 위아래로 차곡차곡 쌓인 낮고 넓은 더미가 크게 있고, 맨 위 흰 카드에는 민트색 체크 표시가 있다. 카드 색은 위에서부터 흰색, 하늘색, 민트색, 밝은 파랑이다. 더미 왼쪽에 작은 둥근 카드 두 장(돼지 저금통, 오르는 막대그래프), 오른쪽에 작은 둥근 카드 두 장(스마트폰, 연필과 책)이 떠 있다. 짙은 남색 배경 위에 올릴 그림이라 모든 요소는 밝은 색으로 한다. 모든 요소가 그림 안에 완전히 들어오고 잘리지 않는다.",
  },
] as const;

const WIDTH = 966;
const HEIGHT = 322;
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
    background: "transparent", output_format: "png",
    ...(config.quality ? { quality: config.quality } : {}),
  } as never, { timeout: 300_000 })) as unknown as { data: { b64_json?: string }[] };
  const b64 = res.data?.[0]?.b64_json;
  if (!b64) throw new Error(`${blog.key}: 그림이 비어 있음`);
  fs.writeFileSync(artPath(blog.key), Buffer.from(b64, "base64"));
}

const chips = (items: string[], style: string) => `<div class="chips">${items.map((t) => `<span style="${style}">${t}</span>`).join("")}</div>`;

function html(key: string): string {
  const art = `data:image/png;base64,${fs.readFileSync(artPath(key)).toString("base64")}`;
  const font = `data:font/otf;base64,${fs.readFileSync(path.join(process.cwd(), "assets/fonts/Pretendard-Black.otf")).toString("base64")}`;
  const base = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Jua&family=Gowun+Dodum&family=Noto+Sans+KR:wght@500;700&display=block"><style>
    @font-face{font-family:PB;src:url(${font})} *{margin:0;box-sizing:border-box} body{width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;position:relative;font-family:'Noto Sans KR'}
    .t{position:absolute;white-space:nowrap} .chips{display:flex;gap:8px} .chips span{border-radius:99px;font-weight:700;line-height:1}</style>`;
  if (key === "hodubangjeong") return `${base}<body style="background:linear-gradient(#fff6e6,#ffeccb)">
    <svg class="t" style="left:0;top:0" width="966" height="322"><path d="M0 284 Q240 250 480 280 T966 268 V322H0Z" fill="#ffd9a0"/><path d="M0 306 Q240 286 480 302 T966 298 V322H0Z" fill="#f9a94f"/></svg>
    <img src="${art}" style="position:absolute;right:4px;top:-8px;height:326px">
    <div class="t" style="left:56px;top:46px;color:#4a2c18">
      <div style="font-size:20px;font-weight:700;color:#c9611a">오늘 많이 찾는 소식, 한입 크기로</div>
      <div style="font-family:Jua;font-size:50px;line-height:1.12;margin-top:12px">호두방정의</div>
      <div style="font-family:Jua;font-size:68px;line-height:1.12;color:#e8701a">오늘 이슈 한입</div>
      <div style="margin-top:16px">${chips(["이슈", "연예", "스포츠", "지원금", "재테크", "IT·AI"], "background:#fff;color:#6b3d1c;font-size:16px;padding:8px 11px;border:1px solid #ffc98a")}</div>
    </div>`;
  if (key === "ai_daily") return `${base}<body style="background:linear-gradient(100deg,#f1ebff,#dfd2ff 60%,#c9b6fb)">
    <svg class="t" style="left:0;top:0" width="966" height="322"><path d="M440 322 Q560 246 690 268 T966 246 V322Z" fill="#b39af5" opacity=".45"/>${[[30, 40], [430, 34], [480, 120], [470, 236], [940, 36], [330, 26]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3" fill="#fff"/>`).join("")}</svg>
    <img src="${art}" style="position:absolute;right:-6px;top:-14px;height:350px">
    <div class="t" style="left:56px;top:50px;color:#3b2470">
      <div style="font-size:20px;font-weight:700;color:#7a55c7">복잡한 소식을 소담하게</div>
      <div style="font-family:Jua;font-size:62px;line-height:1.14;margin-top:12px">소담한 오늘<br>정리노트</div>
      <div style="margin-top:18px">${chips(["이슈", "드라마·예능", "지원금·금융", "AI 사용법"], "background:#fff;color:#5a37a8;font-size:16px;padding:9px 13px")}</div>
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
    await Promise.all(BLOGS.map(async ({ key }) => {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      await page.setContent(html(key), { waitUntil: "networkidle" });
      await page.evaluate("document.fonts.ready");
      const out = path.join(DIR, `${key}-title-${WIDTH}x${HEIGHT}.png`);
      await page.screenshot({ path: out });
      console.log(out, `${Math.round(fs.statSync(out).size / 1024)}KB`);
    }));
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });

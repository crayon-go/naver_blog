// 블로그 프로필·모바일 앱 커버·PC 타이틀 이미지(2026-12-31, 생활건강·리빙 복귀에 맞춘 실사 세트). 12월 캐릭터 세트(make-blog-identity-images.ts·make-blog-title-images.ts)를 대신한다.
// 사용자 요청: 전문적인 느낌, AI 티·촌스러움·파스텔 그림체 금지. 한 블로그의 세 장에는 같은 인물이 나온다.
// 의사로 오해할 수 있는 가운·청진기·병원 배경은 쓰지 않는다. 글자는 그림에 맡기지 않고 실제 글꼴로 얹는다. 업로드는 사용자가 직접.
// 실행: tsx --env-file=.env.local scripts/make-blog-photo-identity.ts [--art=계정키:portrait|cover|title ...] (없는 사진만 새로 만들고 조판은 항상 다시)
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { toFile } from "openai";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import { imageGatewayClient, resolveImageGatewayConfig } from "../src/lib/image-gateway";

const DIR = path.join(process.cwd(), "data", "blog-identity", "2027");
type Kind = "portrait" | "cover" | "title";
const KINDS: Kind[] = ["portrait", "cover", "title"];
const SIZE = { portrait: "1024x1024", cover: "1024x1536", title: "1536x1024" } as const;

const PHOTO = [
  "Real editorial photograph shot for a premium Korean lifestyle magazine, full-frame camera, natural window light, true-to-life colour, gentle film grain.",
  "Natural skin with visible pores and small asymmetries, a few loose hairs, real fabric wrinkles. No beauty retouching, no plastic skin, no glow, no HDR, no illustration, no 3D, no pastel cartoon look.",
  "No white coat, no stethoscope, no hospital, no medical props. No text, letters, numbers, logos or watermarks anywhere; book spines and papers are blank or out of focus.",
].join(" ");

const BLOGS = [
  {
    key: "hodubangjeong", name: ["호두방정의", "건강한 이야기"], tagline: "몸과 살림, 근거부터 확인합니다", topics: "생활건강 · 음식과 영양 · 부모님 건강 · 리빙",
    ink: "#f6efe4", accent: "#d9a870", shadow: "#120c08",
    person: "a Korean woman in her early thirties with shoulder-length dark brown hair tucked behind one ear, thin metal-frame glasses, charcoal wool blazer over an ivory crew-neck knit",
    place: "a quiet study with dark walnut shelves and a deep brown wall", prop: "a wooden desk with an open plain notebook, a small dish of walnuts and a ceramic cup",
  },
  {
    key: "ai_daily", name: ["소담한", "일상건강"], tagline: "매일의 건강을 정확하고 알기 쉽게", topics: "증상과 검진 · 식단과 운동 · 수면 · 살림",
    ink: "#eff3ec", accent: "#b9c99a", shadow: "#08120e",
    person: "a Korean woman in her early thirties with a neat low ponytail and soft side-swept bangs, no glasses, deep forest-green fine-knit turtleneck, small plain earrings",
    place: "a calm kitchen-side workspace with a deep muted green wall and oak details", prop: "an oak table with fresh vegetables in a stoneware bowl, a glass of water and a plain notebook",
  },
  {
    key: "moscato21", name: ["차곡차곡", "건강노트"], tagline: "건강한 일상과 든든한 노후의 기록", topics: "건강검진 · 부모님 돌봄 · 제철 식단 · 노후 준비",
    ink: "#eef2f7", accent: "#9fb8d6", shadow: "#070d16",
    person: "a Korean man in his early thirties with neat short black hair, clean-shaven, navy unstructured jacket over a light blue oxford shirt with no tie",
    place: "a tidy home office with a deep navy wall and dark wood", prop: "a dark wood desk with a neat stack of plain notebooks, a fountain pen and a cup of tea",
  },
] as const;
type Blog = (typeof BLOGS)[number];

const PROMPT: Record<Kind, (b: Blog) => string> = {
  portrait: (b) => `Head-and-shoulders portrait of ${b.person}. Confident, calm, approachable expression with a slight closed-mouth smile, looking at the camera, body turned slightly to one side. Background: ${b.place}, softly out of focus. 85mm lens, soft side light from a window. Face centred with some space above the hair, because the picture is cropped to a circle. ${PHOTO}`,
  cover: (b) => `The same person as in the attached photo (same face, hair and clothes) in a vertical photograph. ${b.person}, sitting at ${b.prop}, in ${b.place}. The person is writing or reading, glancing down, caught in an unposed moment. 35mm lens. Head and hands are in the upper 60% of the frame; the bottom third is only the dark, uncluttered desk front in shadow. ${PHOTO}`,
  title: (b) => `The same person as in the attached photo (same face, hair and clothes) in a wide horizontal photograph for a banner that will be cropped to a very wide strip. ${b.person}, sitting at ${b.prop}, in ${b.place}. The person is on the right third, framed from the chest up, and looks down at a notebook with a slight smile. The whole head with space above it, and the hands, are within the middle half of the height. The left 55% is just the plain, evenly dark wall with soft light falloff, nothing on it. ${PHOTO}`,
};

const art = (key: string, kind: Kind) => path.join(DIR, "art", `${key}-${kind}.png`);

async function shoot(blog: Blog, kind: Kind) {
  const config = resolveImageGatewayConfig();
  if (!config) throw new Error("이미지 게이트웨이 설정 없음");
  const client = imageGatewayClient(config);
  const common = { model: config.primaryDeployment, prompt: PROMPT[kind](blog), size: SIZE[kind], n: 1, quality: "high", output_format: "png" };
  const options = { timeout: 300_000 };
  const res = (kind === "portrait"
    ? await client.images.generate(common as never, options)
    : await client.images.edit({ ...common, image: await toFile(fs.createReadStream(art(blog.key, "portrait")), "portrait.png", { type: "image/png" }) } as never, options)
  ) as unknown as { data: { b64_json?: string }[] };
  const b64 = res.data?.[0]?.b64_json;
  if (!b64) throw new Error(`${blog.key} ${kind}: 그림이 비어 있음`);
  fs.writeFileSync(art(blog.key, kind), Buffer.from(b64, "base64"));
  console.log("사진", blog.key, kind);
}

/** 프로필은 원형으로 작게 보이므로 얼굴 쪽으로 당겨 자른다. 커버 아래쪽은 앱이 이름·버튼을 얹는 자리라 어둡게 깐다. */
async function profileAndCover({ key, shadow }: Blog) {
  await sharp(art(key, "portrait")).extract({ left: 122, top: 30, width: 780, height: 780 }).resize(720, 720).png().toFile(path.join(DIR, `${key}-profile-720.png`));
  const shade = Buffer.from(`<svg width="1080" height="1350"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset=".48" stop-color="${shadow}" stop-opacity="0"/><stop offset=".8" stop-color="${shadow}" stop-opacity=".8"/><stop offset="1" stop-color="${shadow}" stop-opacity=".95"/></linearGradient></defs><rect width="1080" height="1350" fill="url(#g)"/></svg>`);
  await sharp(art(key, "cover")).resize(1080, 1350, { fit: "cover", position: "top" }).composite([{ input: shade }]).jpeg({ quality: 92 }).toFile(path.join(DIR, `${key}-cover-1080x1350.jpg`));
}

const WIDTH = 966;
const HEIGHT = 322;

/** 사진(3:2)을 줄여 오른쪽에 두고, 왼쪽은 사진 속 벽 색으로 이어 붙인다 — 머리와 손이 3:1 띠 안에 다 들어온다. */
const PHOTO_WIDTH = 640;
const PHOTO_TOP: Record<Blog["key"], number> = { hodubangjeong: -30, ai_daily: -60, moscato21: -58 };

function titleHtml(blog: Blog, photo: string, wall: string): string {
  return `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+KR:wght@400;500;600&display=block"><style>
    *{margin:0;box-sizing:border-box} body{width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;position:relative;background:${wall};color:${blog.ink};font-family:'IBM Plex Sans KR'}
    img{position:absolute;right:0;width:${PHOTO_WIDTH}px;top:${PHOTO_TOP[blog.key]}px;-webkit-mask-image:linear-gradient(90deg,transparent 0,#000 220px)}
    .t{position:absolute;left:60px;top:50%;transform:translateY(-50%);white-space:nowrap}
    .tag{font-size:17px;font-weight:500;color:${blog.accent}} h1{font-weight:600;font-size:50px;line-height:1.2;letter-spacing:-2px;margin-top:12px}
    .topics{font-size:15px;opacity:.86;margin-top:20px}</style>
    <body><img src="${photo}"><div class="t"><div class="tag">${blog.tagline}</div><h1>${blog.name.join("<br>")}</h1><div class="topics">${blog.topics}</div></div>`;
}

async function wallColour(file: string): Promise<string> {
  const { channels } = await sharp(await sharp(file).extract({ left: 220, top: 250, width: 300, height: 450 }).toBuffer()).stats();
  return `rgb(${channels.slice(0, 3).map((c) => Math.round(c.mean)).join(",")})`;
}

async function titles() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    await Promise.all(BLOGS.map(async (blog) => {
      const photo = `data:image/jpeg;base64,${(await sharp(art(blog.key, "title")).jpeg({ quality: 94 }).toBuffer()).toString("base64")}`;
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
      await page.setContent(titleHtml(blog, photo, await wallColour(art(blog.key, "title"))), { waitUntil: "networkidle" });
      await page.evaluate("document.fonts.ready");
      await page.screenshot({ path: path.join(DIR, `${blog.key}-title-${WIDTH}x${HEIGHT}.png`) });
    }));
  } finally {
    await browser.close();
  }
}

async function main() {
  fs.mkdirSync(path.join(DIR, "art"), { recursive: true });
  const redo = new Set(process.argv.filter((a) => a.startsWith("--art=")).map((a) => a.slice(6)));
  await Promise.all(BLOGS.map(async (blog) => {
    const need = KINDS.filter((kind) => redo.has(`${blog.key}:${kind}`) || !fs.existsSync(art(blog.key, kind)));
    if (need.includes("portrait")) await shoot(blog, "portrait");
    await Promise.all(need.filter((kind) => kind !== "portrait").map((kind) => shoot(blog, kind)));
  }));
  await Promise.all(BLOGS.map(profileAndCover));
  await titles();
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });

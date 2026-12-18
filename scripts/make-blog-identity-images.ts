// 블로그 정보(프로필·모바일앱 커버) 이미지 생성(2026-12-18 개편 후 정체성 변경). 발행·업로드는 하지 않는다 — 사용자가 관리 화면에서 올린다.
// 규격(12-18 관리 화면 실측): 프로필은 가로 161px 섬네일로 생성(네이버 기본 프리셋 510×510) → 720×720 정사각형.
// 모바일앱 커버는 기기 해상도에 맞게 변환, 예시(375×667 화면)에서 화면 위 약 2/3를 채우고 아래 절반에 흰 글씨 블로그명·프로필·버튼이
// 겹친다 → 1080×1350(4:5) 세로, 글씨 없이, 그림 중심은 위쪽, 아래쪽은 흰 글씨가 읽히는 어두운 단색 계열.
// 실행: tsx --env-file=.env.local scripts/make-blog-identity-images.ts [출력 폴더]
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { imageGatewayClient, resolveImageGatewayConfig } from "../src/lib/image-gateway";

const OUT = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? path.join(process.cwd(), "data", "blog-identity");

const COMMON = [
  "- 스타일: 깔끔한 평면 벡터 일러스트, 둥근 모서리, 얇은 선, 부드러운 그림자. 사진·실사 얼굴·3D 실사 금지.",
  "- 글자·숫자·로고·워터마크를 넣지 않는다.",
  "- 실제 인물·연예인·선수, 실제 구단·방송사·정당·기업 로고, 특정 코인 기호를 그리지 않는다.",
];

const BLOGS = [
  {
    key: "hodubangjeong",
    palette: "따뜻한 크림색과 주황색, 진한 갈색 포인트",
    coverBottom: "진한 갈색(#3b2416 계열)",
    profile: "둥근 배경 원 안에 귀여운 호두 캐릭터 하나(작은 팔다리, 밝은 표정)가 돋보기를 들고 있다. 161px로 줄여도 알아보게 형태는 크고 단순하게, 소품은 돋보기 하나만.",
    cover: "호두 캐릭터가 위쪽 가운데에서 신문 카드를 펼쳐 들고 있고, 둘레에 오늘의 소식을 뜻하는 작은 아이콘들(말풍선, TV, 야구공, 동전, 스마트폰, 책)이 떠 있다.",
  },
  {
    key: "ai_daily",
    palette: "연한 라벤더와 보라색, 노랑 포인트",
    coverBottom: "진한 보라(#2a1b4a 계열)",
    profile: "둥근 배경 원 안에 펼친 작은 노트 한 권과 그 위에 반짝이는 별 하나. 노트 위에 귀여운 연필 하나. 161px로 줄여도 알아보게 형태는 크고 단순하게.",
    cover: "위쪽 가운데에 펼친 노트가 있고, 노트에서 정리된 카드들이 차례로 떠오른다(말풍선, TV, 축구공, 동전, AI 말풍선 아이콘, 달력). 차분하고 정돈된 느낌.",
  },
  {
    key: "moscato21",
    palette: "남색과 밝은 하늘색, 민트 포인트",
    coverBottom: "짙은 남색(#0f1e3d 계열)",
    profile: "둥근 배경 원 안에 색이 다른 둥근 카드 세 장이 차곡차곡 비스듬히 쌓여 있고, 맨 위 카드에 체크 표시 하나. 161px로 줄여도 알아보게 형태는 크고 단순하게.",
    cover: "위쪽 가운데에 카드들이 차곡차곡 쌓인 탑이 있고, 카드마다 작은 아이콘(신문, 마이크, 야구 배트, 저금통, 노트북, 연필)이 하나씩 그려져 있다.",
  },
];

async function generate(prompt: string, size: "1024x1024" | "1024x1536"): Promise<Buffer> {
  const config = resolveImageGatewayConfig();
  if (!config) throw new Error("이미지 게이트웨이 설정 없음");
  const client = imageGatewayClient(config);
  for (const deployment of [config.primaryDeployment, config.fallbackDeployment].filter(Boolean) as string[]) {
    try {
      const res = await client.images.generate({ model: deployment, prompt, n: 1, size, ...(config.quality ? { quality: config.quality } : {}) } as never, { timeout: 600_000 }) as unknown as { data: { b64_json?: string }[] };
      const b64 = res.data?.[0]?.b64_json;
      if (b64) return Buffer.from(b64, "base64");
    } catch (error) {
      console.warn(`${deployment} 실패:`, error instanceof Error ? error.message.slice(0, 120) : error);
    }
  }
  throw new Error("이미지 생성 실패");
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  await Promise.all(BLOGS.map(async (blog) => {
    const profilePrompt = [
      "네이버 블로그 프로필 이미지로 쓸 정사각형 아이콘 일러스트를 만들어줘.",
      `구성: ${blog.profile}`,
      `색: ${blog.palette}. 배경 원 바깥은 단색으로 꽉 채운다.`,
      "- 원형으로 잘려 보여도 중요한 그림이 가장자리에 걸리지 않게 가운데 70% 안에 둔다.",
      ...COMMON,
    ].join("\n");
    const coverPrompt = [
      "네이버 블로그 모바일 앱 커버로 쓸 세로 일러스트를 만들어줘. 앱이 이 그림 아래쪽 절반 위에 흰 글씨(블로그 이름)와 버튼을 겹쳐 올린다.",
      "- 맨 위 10%는 배경만 둔다(앱 상단 메뉴가 겹친다). 그림 요소가 위 가장자리에 닿거나 잘리지 않게 한다.",
      `위에서 10~48% 구간: ${blog.cover} 모든 요소가 이 구간 안에 완전히 들어오게 작게 배치한다.`,
      `아래쪽 52%: 그림 요소 없이 ${blog.coverBottom} 단색 또는 아주 은은한 그라데이션 — 흰 글씨가 잘 읽히게.`,
      `색: ${blog.palette}.`,
      "- 좌우 가장자리 10%에는 중요한 요소를 두지 않는다(기기마다 잘린다).",
      ...COMMON,
    ].join("\n");
    const coverOnly = process.argv.includes("--cover-only");
    const [profileRaw, coverRaw] = await Promise.all([coverOnly ? Promise.resolve(null) : generate(profilePrompt, "1024x1024"), generate(coverPrompt, "1024x1536")]);
    if (profileRaw) await sharp(profileRaw).resize(720, 720).png().toFile(path.join(OUT, `${blog.key}-profile-720.png`));
    // 위는 그대로 두고 아래 단색 부분만 잘라 4:5로.
    await sharp(coverRaw).resize(1080, 1620).extract({ left: 0, top: 0, width: 1080, height: 1350 }).jpeg({ quality: 92 }).toFile(path.join(OUT, `${blog.key}-cover-1080x1350.jpg`));
    console.log(blog.key, "완료");
  }));
  console.log("저장:", OUT);
}

main().catch((error) => { console.error(error); process.exit(1); });

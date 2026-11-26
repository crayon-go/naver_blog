import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import type { BodyImagesPayload } from "@/lib/db";
import { bodyImageHeadings } from "@/lib/markdown";
import { draftUsesProductSlots } from "@/lib/content-track-store";
import { analyzeImageQuality } from "@/lib/image-quality";

// 본문 이미지 목록 조회.
// 저장된 본문 이미지(draft_body_images) + 현재 body_md의 소제목을 합쳐
// "섹션별로 어떤 이미지가 붙는지"를 검수 UI가 그릴 수 있게 돌려준다.
async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  const conn = db();

  const draft = conn
    .prepare("SELECT body_md FROM drafts WHERE id = ?")
    .get(draftId) as { body_md: string | null } | undefined;
  if (!draft) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }

  const row = conn
    .prepare("SELECT payload, generated_at FROM draft_body_images WHERE draft_id = ?")
    .get(draftId) as { payload: string; generated_at: string } | undefined;

  let stored: BodyImagesPayload["images"] = [];
  if (row) {
    try {
      stored = (JSON.parse(row.payload) as BodyImagesPayload).images ?? [];
    } catch {
      stored = [];
    }
  }
  const bySection = new Map(stored.map((img) => [img.sectionIndex, img]));

  // 대표 이미지(-1) + 현재 body_md 기준 이미지 대상 소제목(마무리·상품 카드 자리 제외)을 저장된 이미지와 병합.
  const headings = bodyImageHeadings(draft.body_md ?? "", { productSlots: draftUsesProductSlots(draftId) });
  const slots: { sectionIndex: number; heading: string }[] = [
    { sectionIndex: -1, heading: "대표 이미지" },
    ...headings.map((h) => ({ sectionIndex: h.sectionIndex, heading: h.heading })),
  ];
  const sections = slots.map((s) => {
    const storedImage = bySection.get(s.sectionIndex);
    const img = s.sectionIndex === -1 || storedImage?.heading === s.heading ? storedImage : undefined;
    return {
      sectionIndex: s.sectionIndex,
      heading: s.heading,
      imageUrl: img?.imageUrl ?? null,
      status: img?.status ?? "pending",
      error: img?.error ?? null,
      modelUsed: img?.modelUsed ?? null,
      fallbackFrom: img?.fallbackFrom ?? null,
    };
  });

  return NextResponse.json({
    sections,
    quality: analyzeImageQuality({ expectedSlots: slots, images: stored }),
    generatedAt: row?.generated_at ?? null,
  });
}

export const GET = withAccount(handleGET);

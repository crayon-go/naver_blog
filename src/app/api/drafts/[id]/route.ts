import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { analyzeDraftQuality } from "@/lib/content-quality";
import { buildExperienceMetadata, getExperienceProfile, type ExperienceMetadata } from "@/lib/experience-archetypes";
import type { TopicBlueprintShadow } from "@/lib/topic-universe";
import { loadTopicBlueprint } from "@/lib/topic-universe-store";

function metadataForBlueprint(blueprint: TopicBlueprintShadow | null): ExperienceMetadata | null {
  if (!blueprint) return null;
  const profile = getExperienceProfile(blueprint.experienceArchetype);
  if (!profile) return null;
  return buildExperienceMetadata(
    { archetype: profile.id, profile, outcomeTone: profile.outcomeTone },
    blueprint.structureArchetype
  );
}

async function handleGET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const conn = db();
  const draft = conn
    .prepare(
      `SELECT d.*, t.title as topic_title, t.keyword, t.category as topic_category, t.status as topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(Number(id)) as ({ topic_id: number } & Record<string, unknown>) | undefined;
  if (!draft) return NextResponse.json({ error: "not found" }, { status: 404 });
  const experienceMetadata = metadataForBlueprint(loadTopicBlueprint(conn, draft.topic_id));
  return NextResponse.json({ ...draft, experience_metadata: experienceMetadata });
}

async function handlePATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "요청 본문이 올바른 JSON이 아닙니다." }, { status: 400 });
  }
  const conn = db();
  const fields: string[] = [];
  const values: (string | number)[] = [];
  let qualityPayload: { quality_report: string; title_candidates: string } | null = null;
  for (const k of ["title", "body_md", "tags", "meta_description", "tistory_category"]) {
    if (k in body) {
      fields.push(`${k} = ?`);
      values.push(body[k]);
    }
  }
  const current = conn
    .prepare(
      `SELECT d.title, d.body_md, d.meta_description, d.topic_id, t.title AS topic_title, t.keyword, t.status AS topic_status
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(Number(id)) as
    | { title: string | null; body_md: string | null; meta_description: string | null; topic_id: number; topic_title: string | null; keyword: string | null; topic_status: string }
    | undefined;
  if (!current) return NextResponse.json({ error: "not found" }, { status: 404 });
  const blueprint = current ? loadTopicBlueprint(conn, current.topic_id) : null;
  const experienceMetadata = metadataForBlueprint(blueprint);
  if (fields.length === 0) return NextResponse.json({ ok: true, experience_metadata: experienceMetadata });
  if (current && (current.topic_status === "scheduled" || current.topic_status === "published")) {
    return NextResponse.json(
      { error: "예약 또는 발행 상태의 초안은 수정할 수 없습니다. 미등록 대기만 홈에서 취소한 뒤 수정할 수 있습니다. 이미 등록된 글은 네이버에서 확인해주세요." },
      { status: 409 }
    );
  }
  if (current) {
    const nextTitle = "title" in body ? String(body.title ?? "") : current.title ?? "";
    const nextBody = "body_md" in body ? String(body.body_md ?? "") : current.body_md ?? "";
    const nextMeta = "meta_description" in body ? String(body.meta_description ?? "") : current.meta_description ?? "";
    const quality = analyzeDraftQuality({
      title: nextTitle,
      keyword: current.keyword,
      topicTitle: current.topic_title,
      bodyMd: nextBody,
      metaDescription: nextMeta,
      blueprint,
    });
    fields.push("quality_report = ?", "title_candidates = ?");
    qualityPayload = {
      quality_report: JSON.stringify(quality),
      title_candidates: JSON.stringify(quality.titleCandidates),
    };
    values.push(qualityPayload.quality_report, qualityPayload.title_candidates);
  }
  fields.push("updated_at = datetime('now')");
  values.push(Number(id));
  conn.transaction(() => {
    conn.prepare(`UPDATE drafts SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    if (current?.topic_status === "review_done") {
      conn.prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status = 'review_done'").run(current.topic_id);
    }
  })();
  return NextResponse.json({ ok: true, ...qualityPayload, experience_metadata: experienceMetadata });
}

export const GET = withAccount(handleGET);
export const PATCH = withAccount(handlePATCH);

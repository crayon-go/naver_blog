import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { listTopics } from "@/lib/topics-query";
import { CATEGORY_OPTIONS } from "@/lib/anthropic";

async function handleGET() {
  return NextResponse.json(listTopics());
}

async function handlePOST(req: Request) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title) return NextResponse.json({ error: "title이 필요합니다." }, { status: 400 });
  const keyword = typeof body?.keyword === "string" && body.keyword.trim() ? body.keyword.trim() : null;
  const category = typeof body?.category === "string" ? body.category : CATEGORY_OPTIONS[0];
  if (!(CATEGORY_OPTIONS as readonly string[]).includes(category)) {
    return NextResponse.json({ error: `알 수 없는 카테고리입니다: ${category}` }, { status: 400 });
  }
  const difficulty = Number.isInteger(body?.difficulty) ? (body!.difficulty as number) : 1;
  const result = db()
    .prepare(
      "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, ?, ?, 'queued')"
    )
    .run(title, keyword, category, difficulty);
  return NextResponse.json({ id: result.lastInsertRowid });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);

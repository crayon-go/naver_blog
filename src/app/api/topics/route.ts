import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { listTopics } from "@/lib/topics-query";

export async function GET() {
  return NextResponse.json(listTopics());
}

export async function POST(req: Request) {
  const { title, keyword, category, difficulty } = await req.json();
  const result = db()
    .prepare(
      "INSERT INTO topics (title, keyword, category, difficulty, status) VALUES (?, ?, ?, ?, 'queued')"
    )
    .run(title, keyword ?? null, category ?? "생활건강::건강 리뷰", difficulty ?? 1);
  return NextResponse.json({ id: result.lastInsertRowid });
}

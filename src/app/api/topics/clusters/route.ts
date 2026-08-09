import { NextResponse } from "next/server";
import { getTopicClusters } from "@/lib/topic-clusters";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ clusters: getTopicClusters(24) });
}

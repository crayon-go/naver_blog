import { NextResponse } from "next/server";
import { getInflowKeywordOpportunities } from "@/lib/inflow-keyword-opportunities";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ opportunities: getInflowKeywordOpportunities(16) });
}

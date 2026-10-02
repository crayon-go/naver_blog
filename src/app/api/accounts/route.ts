import { NextResponse } from "next/server";
import { addAccount, listAccounts, updateAccount, type Account } from "@/lib/account-context";
import { rejectCrossSite } from "@/lib/account-route";

// 블로그 계정 목록·추가·수정. 계정 자체를 다루므로 계정 컨텍스트(withAccount) 밖에서 돈다.
// 기본 계정은 .env.local이 원본이라 여기서 바꾸지 않는다.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function summary(account: Account) {
  return {
    key: account.key,
    label: account.label,
    isDefault: account.isDefault,
    blogId: account.blogId,
    blogName: account.blogName,
    greeting: account.greeting,
  };
}

function errorResponse(error: unknown) {
  return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
}

export async function GET() {
  return NextResponse.json({ accounts: listAccounts().map(summary) });
}

export async function POST(req: Request) {
  const crossSite = rejectCrossSite(req);
  if (crossSite) return crossSite;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.blogId !== "string") return NextResponse.json({ error: "blogId가 필요합니다." }, { status: 400 });
  try {
    const account = addAccount({
      blogId: body.blogId,
      label: typeof body.label === "string" ? body.label : undefined,
      blogName: typeof body.blogName === "string" ? body.blogName : undefined,
      greeting: typeof body.greeting === "string" ? body.greeting : undefined,
    });
    return NextResponse.json({ account: summary(account) }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(req: Request) {
  const crossSite = rejectCrossSite(req);
  if (crossSite) return crossSite;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.key !== "string") return NextResponse.json({ error: "key가 필요합니다." }, { status: 400 });
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  try {
    const account = updateAccount(body.key, {
      label: text(body.label),
      blogName: text(body.blogName),
      greeting: text(body.greeting),
    });
    return NextResponse.json({ account: summary(account) });
  } catch (error) {
    return errorResponse(error);
  }
}

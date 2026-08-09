import { NextResponse } from "next/server";
import fs from "node:fs/promises";
import path from "node:path";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; file: string }> }
) {
  const { id, file } = await params;
  if (!/^\d+$/.test(id) || !/^[a-zA-Z0-9._-]+\.(png|jpg)$/.test(file)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const filePath = path.join(process.cwd(), "data", "thumbnails", id, file);
  try {
    const data = await fs.readFile(filePath);
    const contentType = file.endsWith(".png") ? "image/png" : "image/jpeg";
    return new Response(data, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  } catch {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
}

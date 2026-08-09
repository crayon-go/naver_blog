import path from "node:path";

export function dataPath(...segments: string[]): string {
  const root = process.env.NAVER_BLOG_DATA_DIR;
  return path.join(root ? path.resolve(root) : path.join(process.cwd(), "data"), ...segments);
}

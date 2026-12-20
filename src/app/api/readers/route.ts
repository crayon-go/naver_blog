import { withAccount } from "@/lib/account-route";
import { readerBoard } from "@/lib/reader-metrics";

export const GET = withAccount(() =>
  Response.json(readerBoard(), { headers: { "Cache-Control": "no-store" } })
);

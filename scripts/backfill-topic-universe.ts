import "./_account-arg";
import { db } from "../src/lib/db";
import { candidatePoolTarget } from "../src/lib/topic-universe";
import { backfillTopicUniverse } from "../src/lib/topic-universe-backfill";

const connection = db();
try {
  const result = backfillTopicUniverse(connection);
  const settings = connection
    .prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'")
    .get() as { value: string } | undefined;
  const dailyPublishCount = Number(settings?.value ?? 4);
  console.log(JSON.stringify({
    ...result,
    dailyPublishCount,
    candidatePoolTarget: candidatePoolTarget(dailyPublishCount),
  }, null, 2));
} finally {
  connection.close();
}

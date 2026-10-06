import type Database from "better-sqlite3";

const LATEST_VERSION = 7;

const VERSION_2_TABLES = new Set(["content_entities", "topic_blueprints"]);
const VERSION_4_TABLES = new Set(["naver_activity_log", "naver_incidents"]);

const VERSION_2_NOT_NULL_COLUMNS: Record<string, string[]> = {
  content_entities: ["entity_type", "canonical_name", "normalized_name", "aliases", "source", "first_seen_at", "last_seen_at"],
  topic_blueprints: [
    "entity_id", "schema_version", "primary_query", "intent", "angle", "situation", "seasonal_context",
    "experience_archetype", "title_archetype", "intro_archetype", "structure_archetype", "fingerprint",
    "visual_plan", "created_at", "updated_at",
  ],
};

const VERSION_2_SQL_FRAGMENTS: Record<string, string[]> = {
  content_entities: [
    "source text not null",
    "json_valid(aliases)",
    "json_type(aliases) = 'array'",
    "json_valid(source)",
    "json_type(source) = 'object'",
  ],
  topic_blueprints: [
    "entity_id integer not null",
    "check (schema_version = 1)",
    "json_valid(situation)",
    "json_type(situation) = 'object'",
    "json_valid(seasonal_context)",
    "json_type(seasonal_context) = 'object'",
    "json_valid(structure_archetype)",
    "json_type(structure_archetype) = 'object'",
    "json_valid(visual_plan)",
    "json_type(visual_plan) = 'object'",
  ],
};

const VERSION_3_COLUMNS: Record<string, string[]> = {
  drafts: ["generation_choices"],
};

const VERSION_5_COLUMNS: Record<string, string[]> = {
  naver_activity_log: ["run_trigger"],
};

const VERSION_3_SQL_FRAGMENTS: Record<string, string[]> = {
  drafts: [
    "generation_choices text check",
    "generation_choices is null",
    "json_valid(generation_choices)",
    "json_type(generation_choices) = 'object'",
  ],
};

const REQUIRED_COLUMNS: Record<string, string[]> = {
  schema_migrations: ["version", "name", "applied_at"],
  topics: [
    "id", "title", "keyword", "category", "difficulty", "status", "sort_order", "created_at",
    "topic_source", "topic_intent", "topic_cluster", "topic_strategy", "suggestion_score",
    "suggestion_reason", "competition_score", "competition_summary",
  ],
  drafts: [
    "id", "topic_id", "title", "body_md", "tags", "meta_description", "tistory_category",
    "generated_at", "updated_at", "quality_report", "title_candidates",
  ],
  draft_body_images: ["draft_id", "payload", "generated_at"],
  trend_cache: ["cache_key", "payload", "fetched_at"],
  publish_schedules: [
    "id", "draft_id", "scheduled_at", "slot_kind", "status", "naver_post_url", "error_message",
    "created_at", "submitted_at", "related_added_at",
  ],
  settings: ["key", "value", "updated_at"],
  operation_logs: ["id", "kind", "status", "message", "topic_id", "draft_id", "schedule_id", "detail", "created_at"],
  neighbor_comment_history: ["blog_id", "post_log_no", "post_url", "post_published_at", "comment_text", "commented_at"],
  search_comment_history: ["blog_id", "log_no", "post_url", "comment_text", "commented_at"],
  neighbor_comment_attempt_history: ["id", "source", "blog_id", "log_no", "post_url", "keyword", "status", "message", "comment_text", "attempted_at"],
  neighbor_request_history: ["blog_id", "keyword", "status", "requested_at", "accepted_at"],
  neighbor_like_history: ["id", "source", "blog_id", "log_no", "post_url", "keyword", "status", "message", "liked_at"],
  neighbor_routines: ["id", "run_at_hour", "run_at_minute", "steps", "enabled", "last_run_date", "created_at"],
  post_metrics: ["id", "draft_id", "topic_id", "naver_post_url", "sympathy_count", "comment_count", "view_count", "measured_date", "measured_at"],
  creator_advisor_snapshots: ["id", "fetched_at", "final_url", "today_views", "today_search_inflow", "yesterday_views", "yesterday_visitors", "yesterday_estimated_revenue", "top_contents"],
  creator_advisor_daily_metrics: ["measured_date", "views", "visits", "visitors", "avg_duration", "fetched_at"],
  creator_advisor_referrer_domains: ["measured_date", "referrer_domain", "is_search_engine", "ratio", "fetched_at"],
  creator_advisor_trend_keywords: ["measured_date", "category", "query", "rank", "rank_change", "ratio", "fetched_at"],
  creator_advisor_article_metrics: ["draft_id", "post_url", "measured_date", "views", "average_duration", "like_count", "fetched_at"],
  related_link_usage: ["draft_id", "used_count", "last_used_at"],
  search_exposure_checks: ["id", "draft_id", "naver_post_url", "query", "exposed", "checked_date", "checked_at"],
  keyword_volume_cache: ["keyword", "monthly_pc", "monthly_mobile", "comp_idx", "fetched_at"],
  naver_activity_log: [
    "id", "touched_at", "module", "job_kind", "kind", "method", "host", "path", "url", "status", "note",
  ],
  naver_incidents: [
    "id", "occurred_at", "code", "detector", "job_kind", "message", "url", "evidence_dir", "snapshot",
  ],
  content_entities: [
    "id", "entity_type", "canonical_name", "normalized_name", "aliases", "source", "first_seen_at", "last_seen_at",
  ],
  topic_blueprints: [
    "topic_id", "entity_id", "schema_version", "primary_query", "intent", "angle", "situation",
    "seasonal_context", "experience_archetype", "title_archetype", "intro_archetype", "structure_archetype",
    "fingerprint", "visual_plan", "created_at", "updated_at",
  ],
};

const ENSURED_COLUMNS = [
  ["neighbor_comment_history", "post_log_no", "TEXT"],
  ["drafts", "quality_report", "TEXT"],
  ["drafts", "title_candidates", "TEXT"],
  ["topics", "topic_source", "TEXT"],
  ["topics", "topic_intent", "TEXT"],
  ["topics", "topic_cluster", "TEXT"],
  ["topics", "topic_strategy", "TEXT"],
  ["topics", "suggestion_score", "INTEGER"],
  ["topics", "suggestion_reason", "TEXT"],
  ["topics", "competition_score", "INTEGER"],
  ["topics", "competition_summary", "TEXT"],
  ["publish_schedules", "related_added_at", "TEXT"],
] as const;

const REQUIRED_INDEXES: Record<string, { table: string; columns: string[]; unique: boolean }> = {
  idx_topics_status: { table: "topics", columns: ["status"], unique: false },
  idx_drafts_topic: { table: "drafts", columns: ["topic_id"], unique: false },
  idx_publish_schedules_at: { table: "publish_schedules", columns: ["scheduled_at"], unique: false },
  idx_operation_logs_created: { table: "operation_logs", columns: ["created_at"], unique: false },
  idx_operation_logs_kind: { table: "operation_logs", columns: ["kind", "status"], unique: false },
  idx_neighbor_comment_history_date: { table: "neighbor_comment_history", columns: ["post_published_at"], unique: false },
  idx_neighbor_comment_attempt_blog: { table: "neighbor_comment_attempt_history", columns: ["source", "blog_id", "status", "attempted_at"], unique: false },
  idx_neighbor_request_history_date: { table: "neighbor_request_history", columns: ["requested_at"], unique: false },
  idx_neighbor_like_history_post: { table: "neighbor_like_history", columns: ["blog_id", "log_no", "liked_at"], unique: false },
  idx_neighbor_like_history_source: { table: "neighbor_like_history", columns: ["source", "liked_at"], unique: false },
  idx_post_metrics_draft: { table: "post_metrics", columns: ["draft_id", "measured_date"], unique: false },
  idx_creator_advisor_fetched: { table: "creator_advisor_snapshots", columns: ["fetched_at"], unique: false },
  idx_creator_advisor_trend_rank: { table: "creator_advisor_trend_keywords", columns: ["measured_date", "category", "rank"], unique: false },
  idx_creator_advisor_article_draft: { table: "creator_advisor_article_metrics", columns: ["draft_id", "measured_date"], unique: false },
  idx_content_entities_last_seen: { table: "content_entities", columns: ["last_seen_at"], unique: false },
  idx_topic_blueprints_entity: { table: "topic_blueprints", columns: ["entity_id"], unique: false },
  idx_topic_blueprints_fingerprint: { table: "topic_blueprints", columns: ["fingerprint"], unique: false },
};

const REQUIRED_UNIQUE_KEYS: Record<string, string[][]> = {
  settings: [["key"]],
  publish_schedules: [["draft_id"]],
  neighbor_like_history: [["source", "blog_id", "log_no"]],
  post_metrics: [["draft_id", "measured_date"]],
  creator_advisor_referrer_domains: [["measured_date", "referrer_domain"]],
  creator_advisor_trend_keywords: [["measured_date", "category", "query"]],
  creator_advisor_article_metrics: [["post_url", "measured_date"]],
  search_exposure_checks: [["draft_id", "checked_date"]],
  keyword_volume_cache: [["keyword"]],
  content_entities: [["entity_type", "normalized_name"]],
  topic_blueprints: [["topic_id"]],
};

const REQUIRED_FOREIGN_KEYS = [
  ["drafts", "topic_id", "topics", "id", "CASCADE"],
  ["draft_body_images", "draft_id", "drafts", "id", "CASCADE"],
  ["publish_schedules", "draft_id", "drafts", "id", "CASCADE"],
  ["operation_logs", "topic_id", "topics", "id", "SET NULL"],
  ["operation_logs", "draft_id", "drafts", "id", "SET NULL"],
  ["operation_logs", "schedule_id", "publish_schedules", "id", "SET NULL"],
  ["related_link_usage", "draft_id", "drafts", "id", "CASCADE"],
  ["topic_blueprints", "topic_id", "topics", "id", "CASCADE"],
  ["topic_blueprints", "entity_id", "content_entities", "id", "RESTRICT"],
] as const;

export interface MigrationOptions {
  beforeRecordVersion?: (version: number) => void;
}

export function migrateDatabase(d: Database.Database, options: MigrationOptions = {}): void {
  const migrate = d.transaction(() => {
    const hasMigrationTable = tableExists(d, "schema_migrations");
    const versions = hasMigrationTable
      ? d.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]
      : [];
    const future = versions.find((row) => row.version > LATEST_VERSION);
    if (future) {
      throw new Error(`지원하지 않는 미래 데이터베이스 버전입니다: ${future.version} (최신 지원 버전: ${LATEST_VERSION})`);
    }
    const recordedVersions = new Set(versions.map((row) => row.version));
    if (recordedVersions.has(2) && !recordedVersions.has(1)) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 2가 있지만 version 1이 없습니다.");
    }
    if (recordedVersions.has(3) && (!recordedVersions.has(1) || !recordedVersions.has(2))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 3이 있지만 version 1 또는 version 2가 없습니다.");
    }
    if (recordedVersions.has(4) && ![1, 2, 3].every((v) => recordedVersions.has(v))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 4가 있지만 이전 버전이 없습니다.");
    }
    if (recordedVersions.has(5) && ![1, 2, 3, 4].every((v) => recordedVersions.has(v))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 5가 있지만 이전 버전이 없습니다.");
    }
    if (recordedVersions.has(6) && ![1, 2, 3, 4, 5].every((v) => recordedVersions.has(v))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 6이 있지만 이전 버전이 없습니다.");
    }
    if (recordedVersions.has(7) && ![1, 2, 3, 4, 5, 6].every((v) => recordedVersions.has(v))) {
      throw new Error("마이그레이션 버전 간격이 잘못되었습니다: version 7이 있지만 이전 버전이 없습니다.");
    }

    if (!hasMigrationTable) {
      d.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
    }

    if (!versions.some((row) => row.version === 1)) {
      applyVersion1(d);
      validateSchema(d, 1);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(1);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(1, "baseline");
    }

    if (!versions.some((row) => row.version === 2)) {
      applyVersion2(d);
      validateSchema(d, 2);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(2);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(2, "content-blueprints");
    }

    if (!versions.some((row) => row.version === 3)) {
      applyVersion3(d);
      validateSchema(d, 3);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(3);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(3, "draft-generation-choices");
    }

    if (!versions.some((row) => row.version === 4)) {
      applyVersion4(d);
      validateSchema(d, 4);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(4);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(4, "naver-activity-and-incidents");
    }

    if (!versions.some((row) => row.version === 5)) {
      applyVersion5(d);
      validateSchema(d, 5);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(5);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(5, "naver-activity-trigger");
    }

    if (!versions.some((row) => row.version === 6)) {
      applyVersion6(d);
      validateSchema(d, 6);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(6);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(6, "naver-activity-reclassify");
    }

    if (!versions.some((row) => row.version === 7)) {
      applyVersion7(d);
      validateSchema(d, 7);
      validateForeignKeys(d);
      options.beforeRecordVersion?.(7);
      d.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(7, "naver-activity-like-lookup");
    }

    validateSchema(d, LATEST_VERSION);
    validateForeignKeys(d);
  });

  migrate.immediate();
}

// 접촉 로그에 실행 주체(수동·자동·CLI)를 단다(2026-10-02).
//
// 10-02 보호조치 직전 검색 하트 53건이 수동 실행이었는데 로그만으로는 알 수 없었다 — 스케줄 설정과
// 대조해서야 드러났다. 사람이 몰아서 누른 것과 자동 실행을 갈라 봐야 원인 추론이 가능하다.
// 예전 행은 NULL(모름)로 둔다.
function applyVersion5(d: Database.Database): void {
  d.exec(`
    ALTER TABLE naver_activity_log ADD COLUMN run_trigger TEXT
      CHECK (run_trigger IS NULL OR run_trigger IN ('manual', 'schedule', 'cli'))
  `);
}

// 지난 접촉 로그의 kind='write'를 새 기준(naver-activity-log.ts WRITE_PATHS)으로 다시 분류한다(2026-10-02).
//
// 그동안 write는 폼 화면(BuddyAddForm·PostWriteForm) 로드였고 진짜 쓰기(댓글 등록·신청 완료·발행)는
// api로 묻혀 있었다. url 원문이 남아 있으니 다시 나눌 수 있다 — 보호조치 전후 비교가 과거와 이어져야
// 한다. version 5와 나눈 것은 개발 서버가 5를 먼저 적용해 버린 DB가 있어서다.
function applyVersion6(d: Database.Database): void {
  d.exec(`
    UPDATE naver_activity_log
       SET kind = CASE WHEN path LIKE '%Async.naver' THEN 'api' ELSE 'doc' END
     WHERE kind = 'write';

    UPDATE naver_activity_log
       SET kind = 'write'
     WHERE COALESCE(method, '') <> 'OPTIONS'
       AND (url LIKE 'https://apis.naver.com/commentBox/cbox/web_naver_create_json%'
         OR url LIKE 'https://apis.naver.com/blogserver/like/v1/%'
         OR url LIKE 'https://m.blog.naver.com/rego/BothBuddyInviteCompleteAsync.naver%'
         OR url LIKE 'https://m.blog.naver.com/rego/BuddyAddCompleteAsync.naver%'
         OR url LIKE 'https://blog.naver.com/RabbitWrite.naver%');
  `);
}

// 공감 수 조회(like/v1/search/contents GET)를 write에서 api로 내린다(2026-10-06).
//
// version 6이 공감 API 전체를 write로 올리면서 글 화면마다 나가는 조회까지 쓰기로 셌다 — 하트를
// 안 누른 날도 write의 60%가 이것이었다. 보호조치 전후의 쓰기 밀도 비교가 과거와 이어지도록 지난
// 행도 같은 기준으로 고친다.
function applyVersion7(d: Database.Database): void {
  d.exec(`
    UPDATE naver_activity_log
       SET kind = 'api'
     WHERE kind = 'write'
       AND url LIKE 'https://apis.naver.com/blogserver/like/v1/search/%';
  `);
}

// 네이버 접촉 로그 + 이상 사건 기록(2026-09-05).
//
// 왜 필요했나: 보호조치가 3일 연속 걸렸는데 operation_logs에는 자동화의 시작/완료만 있어서
// "05:40 성과 수집 성공 → 11:15 보호조치 발견" 사이 5시간이 통째로 공백이었다. 그 사이에
// 네이버를 두드린 게 있었는지조차 확인할 수 없어 활동량 가설을 검증할 방법이 없었다.
// naver_activity_log는 접촉 단위(문서 네비게이션·xhr/fetch)로, naver_incidents는 사건 시점의
// 화면 증거 + 활동 스냅샷으로 그 공백을 메운다.
function applyVersion4(d: Database.Database): void {
  d.exec(`
    CREATE TABLE naver_activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      touched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      module TEXT NOT NULL CHECK (trim(module) <> ''),
      job_kind TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('doc', 'api', 'write', 'login', 'other')),
      method TEXT,
      host TEXT NOT NULL,
      path TEXT NOT NULL,
      url TEXT NOT NULL,
      status INTEGER,
      note TEXT
    );

    CREATE TABLE naver_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      code TEXT NOT NULL CHECK (trim(code) <> ''),
      detector TEXT NOT NULL CHECK (trim(detector) <> ''),
      job_kind TEXT,
      message TEXT NOT NULL,
      url TEXT,
      evidence_dir TEXT,
      snapshot TEXT CHECK (snapshot IS NULL OR (json_valid(snapshot) AND json_type(snapshot) = 'object'))
    );

    CREATE INDEX idx_naver_activity_touched ON naver_activity_log(touched_at);
    CREATE INDEX idx_naver_activity_module ON naver_activity_log(module, touched_at);
    CREATE INDEX idx_naver_incidents_at ON naver_incidents(occurred_at);
  `);
}

function applyVersion3(d: Database.Database): void {
  d.exec(`
    ALTER TABLE drafts ADD COLUMN generation_choices TEXT CHECK (
      generation_choices IS NULL OR (
        json_valid(generation_choices) AND json_type(generation_choices) = 'object'
      )
    )
  `);
}

function applyVersion2(d: Database.Database): void {
  d.exec(`
    CREATE TABLE content_entities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL CHECK (trim(entity_type) <> ''),
      canonical_name TEXT NOT NULL CHECK (trim(canonical_name) <> ''),
      normalized_name TEXT NOT NULL CHECK (trim(normalized_name) <> ''),
      aliases TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases) AND json_type(aliases) = 'array'),
      source TEXT NOT NULL DEFAULT '{"sources":[],"evidence":[]}' CHECK (
        json_valid(source) AND json_type(source) = 'object'
      ),
      first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(entity_type, normalized_name)
    );

    CREATE TABLE topic_blueprints (
      topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
      entity_id INTEGER NOT NULL REFERENCES content_entities(id) ON DELETE RESTRICT,
      schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
      primary_query TEXT NOT NULL CHECK (trim(primary_query) <> ''),
      intent TEXT NOT NULL CHECK (trim(intent) <> ''),
      angle TEXT NOT NULL CHECK (trim(angle) <> ''),
      situation TEXT NOT NULL CHECK (json_valid(situation) AND json_type(situation) = 'object'),
      seasonal_context TEXT NOT NULL CHECK (json_valid(seasonal_context) AND json_type(seasonal_context) = 'object'),
      experience_archetype TEXT NOT NULL CHECK (trim(experience_archetype) <> ''),
      title_archetype TEXT NOT NULL CHECK (trim(title_archetype) <> ''),
      intro_archetype TEXT NOT NULL CHECK (trim(intro_archetype) <> ''),
      structure_archetype TEXT NOT NULL CHECK (json_valid(structure_archetype) AND json_type(structure_archetype) = 'object'),
      fingerprint TEXT NOT NULL CHECK (trim(fingerprint) <> ''),
      visual_plan TEXT NOT NULL CHECK (json_valid(visual_plan) AND json_type(visual_plan) = 'object'),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX idx_content_entities_last_seen ON content_entities(last_seen_at);
    CREATE INDEX idx_topic_blueprints_entity ON topic_blueprints(entity_id);
    CREATE INDEX idx_topic_blueprints_fingerprint ON topic_blueprints(fingerprint);
  `);
}

function applyVersion1(d: Database.Database): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      keyword TEXT,
      category TEXT NOT NULL,
      difficulty INTEGER DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'queued',
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      topic_source TEXT,
      topic_intent TEXT,
      topic_cluster TEXT,
      topic_strategy TEXT,
      suggestion_score INTEGER,
      suggestion_reason TEXT,
      competition_score INTEGER,
      competition_summary TEXT
    );

    CREATE TABLE IF NOT EXISTS drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      title TEXT,
      body_md TEXT,
      tags TEXT,
      meta_description TEXT,
      tistory_category TEXT,
      generated_at TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      quality_report TEXT,
      title_candidates TEXT
    );

    CREATE TABLE IF NOT EXISTS draft_body_images (
      draft_id INTEGER PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      generated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS trend_cache (
      cache_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      fetched_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS publish_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL UNIQUE REFERENCES drafts(id) ON DELETE CASCADE,
      scheduled_at TEXT NOT NULL,
      slot_kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      naver_post_url TEXT,
      error_message TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      submitted_at TEXT,
      related_added_at TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS operation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL,
      topic_id INTEGER REFERENCES topics(id) ON DELETE SET NULL,
      draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
      schedule_id INTEGER REFERENCES publish_schedules(id) ON DELETE SET NULL,
      detail TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS neighbor_comment_history (
      blog_id TEXT PRIMARY KEY,
      post_log_no TEXT,
      post_url TEXT NOT NULL,
      post_published_at TEXT NOT NULL,
      comment_text TEXT,
      commented_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS search_comment_history (
      blog_id TEXT NOT NULL,
      log_no TEXT NOT NULL,
      post_url TEXT NOT NULL,
      comment_text TEXT,
      commented_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (blog_id, log_no)
    );

    CREATE TABLE IF NOT EXISTS neighbor_comment_attempt_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      blog_id TEXT NOT NULL,
      log_no TEXT,
      post_url TEXT,
      keyword TEXT,
      status TEXT NOT NULL,
      message TEXT,
      comment_text TEXT,
      attempted_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS neighbor_request_history (
      blog_id TEXT PRIMARY KEY,
      keyword TEXT,
      status TEXT NOT NULL DEFAULT 'requested',
      requested_at TEXT DEFAULT CURRENT_TIMESTAMP,
      accepted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS neighbor_like_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      blog_id TEXT NOT NULL,
      log_no TEXT NOT NULL,
      post_url TEXT NOT NULL,
      keyword TEXT,
      status TEXT NOT NULL,
      message TEXT,
      liked_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(source, blog_id, log_no)
    );

    CREATE TABLE IF NOT EXISTS neighbor_routines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at_hour INTEGER NOT NULL,
      run_at_minute INTEGER NOT NULL DEFAULT 0,
      steps TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_date TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS post_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL,
      topic_id INTEGER,
      naver_post_url TEXT,
      sympathy_count INTEGER,
      comment_count INTEGER,
      view_count INTEGER,
      measured_date TEXT NOT NULL,
      measured_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(draft_id, measured_date)
    );

    CREATE TABLE IF NOT EXISTS creator_advisor_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fetched_at TEXT NOT NULL,
      final_url TEXT,
      today_views INTEGER,
      today_search_inflow INTEGER,
      yesterday_views INTEGER,
      yesterday_visitors INTEGER,
      yesterday_estimated_revenue INTEGER,
      top_contents TEXT
    );

    CREATE TABLE IF NOT EXISTS creator_advisor_daily_metrics (
      measured_date TEXT PRIMARY KEY,
      views INTEGER,
      visits INTEGER,
      visitors INTEGER,
      avg_duration REAL,
      fetched_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS creator_advisor_referrer_domains (
      measured_date TEXT NOT NULL,
      referrer_domain TEXT NOT NULL,
      is_search_engine INTEGER NOT NULL DEFAULT 0,
      ratio REAL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (measured_date, referrer_domain)
    );

    CREATE TABLE IF NOT EXISTS creator_advisor_trend_keywords (
      measured_date TEXT NOT NULL,
      category TEXT NOT NULL,
      query TEXT NOT NULL,
      rank INTEGER,
      rank_change INTEGER,
      ratio REAL,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (measured_date, category, query)
    );

    CREATE TABLE IF NOT EXISTS creator_advisor_article_metrics (
      draft_id INTEGER,
      post_url TEXT NOT NULL,
      measured_date TEXT NOT NULL,
      views INTEGER,
      average_duration REAL,
      like_count INTEGER,
      fetched_at TEXT NOT NULL,
      PRIMARY KEY (post_url, measured_date)
    );

    CREATE TABLE IF NOT EXISTS related_link_usage (
      draft_id INTEGER PRIMARY KEY REFERENCES drafts(id) ON DELETE CASCADE,
      used_count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT
    );

    CREATE TABLE IF NOT EXISTS search_exposure_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draft_id INTEGER NOT NULL,
      naver_post_url TEXT,
      query TEXT NOT NULL,
      exposed INTEGER NOT NULL,
      checked_date TEXT NOT NULL,
      checked_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(draft_id, checked_date)
    );

    CREATE TABLE IF NOT EXISTS keyword_volume_cache (
      keyword TEXT PRIMARY KEY,
      monthly_pc INTEGER,
      monthly_mobile INTEGER,
      comp_idx TEXT,
      fetched_at TEXT NOT NULL
    );
  `);

  for (const [table, column, type] of ENSURED_COLUMNS) {
    ensureColumn(d, table, column, type);
  }

  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_topics_status ON topics(status);
    CREATE INDEX IF NOT EXISTS idx_drafts_topic ON drafts(topic_id);
    CREATE INDEX IF NOT EXISTS idx_publish_schedules_at ON publish_schedules(scheduled_at);
    CREATE INDEX IF NOT EXISTS idx_operation_logs_created ON operation_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_operation_logs_kind ON operation_logs(kind, status);
    CREATE INDEX IF NOT EXISTS idx_neighbor_comment_history_date ON neighbor_comment_history(post_published_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_comment_attempt_blog ON neighbor_comment_attempt_history(source, blog_id, status, attempted_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_request_history_date ON neighbor_request_history(requested_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_like_history_post ON neighbor_like_history(blog_id, log_no, liked_at);
    CREATE INDEX IF NOT EXISTS idx_neighbor_like_history_source ON neighbor_like_history(source, liked_at);
    CREATE INDEX IF NOT EXISTS idx_post_metrics_draft ON post_metrics(draft_id, measured_date);
    CREATE INDEX IF NOT EXISTS idx_creator_advisor_fetched ON creator_advisor_snapshots(fetched_at);
    CREATE INDEX IF NOT EXISTS idx_creator_advisor_trend_rank ON creator_advisor_trend_keywords(measured_date, category, rank);
    CREATE INDEX IF NOT EXISTS idx_creator_advisor_article_draft ON creator_advisor_article_metrics(draft_id, measured_date);
  `);

  d.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('daily_publish_count', '3')").run();
}

function tableExists(d: Database.Database, table: string): boolean {
  return d.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) != null;
}

function ensureColumn(d: Database.Database, table: string, column: string, type: string): void {
  const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
  if (!columns.some((item) => item.name === column)) {
    d.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`);
  }
}

function validateSchema(d: Database.Database, version: number): void {
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (version < 2 && VERSION_2_TABLES.has(table)) continue;
    if (version < 4 && VERSION_4_TABLES.has(table)) continue;
    if (!tableExists(d, table)) throw new Error(`마이그레이션 검증 실패: 필수 테이블 ${table}이(가) 없습니다.`);
    const actual = new Set((d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
    const missing = required.filter((column) => !actual.has(column));
    if (missing.length > 0) {
      throw new Error(`마이그레이션 검증 실패: ${table} 필수 컬럼 누락 (${missing.join(", ")})`);
    }
  }
  if (version >= 3) {
    for (const [table, required] of Object.entries(VERSION_3_COLUMNS)) {
      const actual = new Set((d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
      const missing = required.filter((column) => !actual.has(column));
      if (missing.length > 0) {
        throw new Error(`마이그레이션 검증 실패: ${table} 필수 컬럼 누락 (${missing.join(", ")})`);
      }
    }
  }
  if (version >= 5) {
    for (const [table, required] of Object.entries(VERSION_5_COLUMNS)) {
      const actual = new Set((d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name));
      const missing = required.filter((column) => !actual.has(column));
      if (missing.length > 0) {
        throw new Error(`마이그레이션 검증 실패: ${table} 필수 컬럼 누락 (${missing.join(", ")})`);
      }
    }
  }
  validateIndexes(d, version);
  validateUniqueKeys(d, version);
  validateForeignKeyDefinitions(d, version);
  if (version >= 2) validateVersion2Contracts(d);
  if (version >= 3) validateVersion3Contracts(d);
}

function validateVersion2Contracts(d: Database.Database): void {
  for (const [table, requiredColumns] of Object.entries(VERSION_2_NOT_NULL_COLUMNS)) {
    const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; notnull: number }[];
    for (const required of requiredColumns) {
      if (columns.find((column) => column.name === required)?.notnull !== 1) {
        throw new Error(`마이그레이션 검증 실패: ${table}.${required} NOT NULL 계약 누락`);
      }
    }
    const row = d.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as
      | { sql: string | null }
      | undefined;
    const normalizedSql = (row?.sql ?? "").replace(/\s+/g, " ").toLowerCase();
    for (const fragment of VERSION_2_SQL_FRAGMENTS[table] ?? []) {
      if (!normalizedSql.includes(fragment.toLowerCase())) {
        throw new Error(`마이그레이션 검증 실패: ${table} CHECK 계약 누락 (${fragment})`);
      }
    }
  }
}

function validateVersion3Contracts(d: Database.Database): void {
  for (const [table, fragments] of Object.entries(VERSION_3_SQL_FRAGMENTS)) {
    const columns = d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; notnull: number }[];
    if (columns.find((column) => column.name === "generation_choices")?.notnull !== 0) {
      throw new Error(`마이그레이션 검증 실패: ${table}.generation_choices nullable 계약 누락`);
    }
    const row = d.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as
      | { sql: string | null }
      | undefined;
    const normalizedSql = (row?.sql ?? "").replace(/\s+/g, " ").toLowerCase();
    for (const fragment of fragments) {
      if (!normalizedSql.includes(fragment.toLowerCase())) {
        throw new Error(`마이그레이션 검증 실패: ${table} CHECK 계약 누락 (${fragment})`);
      }
    }
  }
}

function validateIndexes(d: Database.Database, version: number): void {
  for (const [name, expected] of Object.entries(REQUIRED_INDEXES)) {
    if (version < 2 && VERSION_2_TABLES.has(expected.table)) continue;
    const row = d.prepare("SELECT tbl_name FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name) as
      | { tbl_name: string }
      | undefined;
    if (!row) throw new Error(`마이그레이션 검증 실패: 필수 인덱스 ${name}이(가) 없습니다.`);
    if (row.tbl_name !== expected.table) {
      throw new Error(`마이그레이션 검증 실패: ${name} 인덱스 테이블 불일치 (${row.tbl_name})`);
    }
    const actual = (d.prepare(`PRAGMA index_info("${name}")`).all() as { name: string }[]).map((item) => item.name);
    if (actual.join("\0") !== expected.columns.join("\0")) {
      throw new Error(`마이그레이션 검증 실패: ${name} 인덱스 컬럼 불일치 (${actual.join(", ")})`);
    }
    const index = (d.prepare(`PRAGMA index_list("${expected.table}")`).all() as { name: string; unique: number }[])
      .find((item) => item.name === name);
    if (!index || Boolean(index.unique) !== expected.unique) {
      throw new Error(`마이그레이션 검증 실패: ${name} UNIQUE 속성 불일치`);
    }
  }
}

function validateUniqueKeys(d: Database.Database, version: number): void {
  for (const [table, requiredKeys] of Object.entries(REQUIRED_UNIQUE_KEYS)) {
    if (version < 2 && VERSION_2_TABLES.has(table)) continue;
    const available: string[][] = [];
    const primary = (d.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; pk: number }[])
      .filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => column.name);
    if (primary.length > 0) available.push(primary);
    const indexes = d.prepare(`PRAGMA index_list("${table}")`).all() as { name: string; unique: number }[];
    for (const index of indexes.filter((item) => item.unique === 1)) {
      available.push(
        (d.prepare(`PRAGMA index_info("${index.name}")`).all() as { name: string }[]).map((column) => column.name)
      );
    }
    for (const required of requiredKeys) {
      if (!available.some((columns) => columns.join("\0") === required.join("\0"))) {
        throw new Error(`마이그레이션 검증 실패: ${table} UNIQUE(${required.join(", ")}) 누락`);
      }
    }
  }
}

function validateForeignKeyDefinitions(d: Database.Database, version: number): void {
  for (const [table, from, targetTable, to, onDelete] of REQUIRED_FOREIGN_KEYS) {
    if (version < 2 && VERSION_2_TABLES.has(table)) continue;
    const foreignKeys = d.prepare(`PRAGMA foreign_key_list("${table}")`).all() as {
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }[];
    const found = foreignKeys.some((foreignKey) =>
      foreignKey.from === from &&
      foreignKey.table === targetTable &&
      foreignKey.to === to &&
      foreignKey.on_delete.toUpperCase() === onDelete
    );
    if (!found) {
      throw new Error(`마이그레이션 검증 실패: ${table}.${from} 외래키 정의 누락`);
    }
  }
}

function validateForeignKeys(d: Database.Database): void {
  const violations = d.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0) {
    throw new Error(`마이그레이션 검증 실패: foreign_key_check 위반 ${violations.length}건`);
  }
}

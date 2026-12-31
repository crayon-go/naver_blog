import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, closeDb, setSetting } from "../src/lib/db";
import { listAccounts, runWithAccount } from "../src/lib/account-context";
import { draftProblems, rankCandidate, readerWording, rejectTopic } from "../src/lib/reader-strategy";
import { kstDate, readerBoard } from "../src/lib/reader-metrics";
import * as readersRoute from "../src/app/api/readers/route";
import { allocateOverhaul, runOverhaulSuggest } from "../src/lib/overhaul-suggest";
import { docOpportunity, docTier } from "../src/lib/blog-doc-count";
import { publishDayLines } from "../src/lib/publish-day";
import { pickRelated, seedsForDay } from "../src/lib/keyword-signals";
import { distinctNews } from "../src/lib/news-sources";
import { getPrepareStatus, issueWindowRoom, scheduleIssueFallback } from "../src/lib/autopilot";
import { nextPublishingDate } from "../src/lib/scheduler";
import { selectInfoCards } from "../src/lib/info-cards";
import { mdToHtml } from "../src/lib/markdown";
import { generateAiComment, AI_COMMENT_SKIP, parseCommentOutput } from "../src/lib/naver-comment-ai";
import { isSafeCommentText } from "../src/lib/neighbor-template-quality";
import { collectNeighborKeywords } from "../src/lib/neighbor-keywords";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reader-studio-"));
const now = new Date("2026-12-21T00:00:00+09:00");
const main = <T>(fn: () => T) => runWithAccount("demo", fn);
const category = "리빙::리빙 정보";
before(() => {
  process.env.NAVER_BLOG_DATA_DIR = dir;
  process.env.NAVER_BLOG_ID = "demo";
  delete process.env.NAVER_CLIENT_ID;
  delete process.env.NAVER_SEARCHAD_ACCESS_LICENSE;
  fs.writeFileSync(path.join(dir,"accounts.json"), JSON.stringify({ accounts: ["two","three"].map(key => ({key, blogId:key})) }));
  fs.writeFileSync(path.join(dir,"image-mode.json"), '{"enabled":false}');
  fs.writeFileSync(path.join(dir,"naver-category-map.json"), JSON.stringify({
    blogId:"demo", defaultCategoryNo:1, categories:[{name:"리빙 정보",categoryNo:1,parentCategoryNo:-1,open:true}],
  }));
});
after(() => {
  for (const account of listAccounts()) runWithAccount(account, closeDb);
  fs.rmSync(dir, { recursive: true, force: true });
});

function addPost(date: string, status = "published", keyword = "문서 요약", source = "overhaul,evergreen") {
  const id = Number(db().prepare("INSERT INTO topics(title,keyword,category,status,topic_source,created_at) VALUES (?,?,?,?,?,?)")
    .run(keyword, keyword, category, status, source, date + " 03:00:00").lastInsertRowid);
  const draft = Number(db().prepare("INSERT INTO drafts(topic_id,title,body_md) VALUES (?,?,?)").run(id,keyword,"본문").lastInsertRowid);
  if (status === "published") db().prepare("INSERT INTO publish_schedules(draft_id,scheduled_at,status,slot_kind) VALUES (?,?,'submitted','morning')")
    .run(draft, date + "T03:00:00.000Z");
  return { id, draft };
}

test("read-only overview counts confirmed posts in the prior seven KST days, separately by blog", () => main(() => {
  assert.equal(kstDate(now,-1),"2026-12-20");
  addPost("2026-12-13");
  addPost("2026-12-14");
  addPost("2026-12-20");
  const { blogs } = readerBoard(now);
  assert.equal(blogs.length,3);
  assert.equal(blogs[0].data?.published,2);
  assert.equal(blogs[1].data?.published,0);
  assert.equal(blogs[0].data?.next,null);
}));

test("next reservation skips unverified slots and keeps the KST time", () => runWithAccount("two", () => {
  const booked = addPost("2026-12-21","scheduled");
  const uncertain = addPost("2026-12-21","scheduled");
  const insert = db().prepare("INSERT INTO publish_schedules(draft_id,scheduled_at,status,slot_kind) VALUES (?,?,?,'morning')");
  insert.run(booked.draft,"2026-12-21T02:00:00.000Z","submitted");
  insert.run(uncertain.draft,"2026-12-21T01:00:00.000Z","submitted_unverified");
  const row = readerBoard(now).blogs[1].data;
  assert.equal(row?.next,"12-21 11:00");
  assert.equal(row?.confirmed,1);
  assert.equal(row?.alerts,1);
}));

test("overview exposes no metric input endpoint or per-post forms", async () => {
  assert.equal("POST" in readersRoute,false);
  const response = await readersRoute.GET(new Request("http://localhost/api/readers?account=demo"));
  assert.equal(response.status,200);
  const data = await response.json();
  assert.deepEqual(Object.keys(data).sort(), ["audit","blogs","today"]);
  assert.ok(!("records" in data.blogs[0].data));
});

test("editorial weighting works without manual data", () => {
  assert.deepEqual(allocateOverhaul(["a","b"], 2, {}),{a:1,b:1});
  assert.deepEqual(allocateOverhaul(["a","b"], 1, {a:4,b:4}, {a:1,b:1.2}),{b:1});
  assert.deepEqual(allocateOverhaul(["a","b","c","d"], 5, {b:9,c:9,d:9}),{a:2,b:1,c:1,d:1});
  assert.deepEqual(allocateOverhaul(["a"], 3, {}),{a:3});
});

test("recommendations rank candidates before accepting the first eligible topic and save reasons", async () => main(async () => {
  const result = await runOverhaulSuggest({ count:1, timing:"evergreen", now, generate: async () =>
    ["새 도구","자동 번역 설정 방법과 기종별 지원 조건 확인하기"].map((title,i) =>
      "<topic><category>"+category+"</category><keyword>"+(i?"자동 번역":"아이디어")+"</keyword><title>"+title+"</title><reason>사용법</reason></topic>").join("") });
  assert.equal(result.picked[0].keyword,"자동 번역");
  const row = db().prepare("SELECT suggestion_score, suggestion_reason FROM topics WHERE id=?").get(result.ids[0]) as {suggestion_score:number;suggestion_reason:string};
  assert.ok(row.suggestion_score>40);
  assert.match(row.suggestion_reason,/질문 구체적/);
  const c = { keyword:"청년 지원",title:"청년 지원 신청 자격" };
  assert.ok(rankCandidate(c,"issue",undefined,["청년 지원 발표"]).score>rankCandidate(c,"issue",undefined,[]).score);
  assert.ok(rejectTopic("비트코인 시세 4만5700달러","evergreen"));
  assert.equal(rejectTopic("실시간","issue"),null);
}));

test("future and duplicate news discarded, light experience allowed, incomplete drafts flagged", () => {
  const item = { title:"지원 발표", publishedAt:now, link:"a", originallink:"b", description:"내용",press:"뉴스" };
  assert.equal(distinctNews([item,{...item,title:"다른 제목"},{...item,originallink:"c"},{...item,title:"다른 뉴스",originallink:"d",publishedAt:new Date(+now+1)}],0,+now).length,1);
  assert.deepEqual(draftProblems("신청 순서","직접 신청해 보니"),["본문 분량 또는 소제목 부족"]);
});

test("internal wording is rewritten for readers without touching ordinary uses", () => {
  assert.equal(readerWording("날짜는 근거 기사에 없습니다. 이 글의 근거 기사, 이번 근거 자료에서"), "날짜는 참고한 기사에 없습니다. 이 글이 참고한 기사, 이번에 참고한 자료에서");
  assert.equal(readerWording("판정 근거 자료를 살펴보세요"), "판정 근거 자료를 살펴보세요");
  assert.ok(draftProblems("제목", readerWording("[근거 기사 — 지시")).includes("제목 또는 지시문 노출"));
});

test("issue fallback respects review, daily cap, retry uniqueness and expiry", () => main(() => {
  const targetDate = nextPublishingDate(now);
  const at = new Date(targetDate+"T13:00:00+09:00");
  const make = (state: string) => addPost(targetDate,state,"기사","overhaul,issue");
  const a=make("review_done"), b=make("review_done"), c=make("review");
  db().prepare("INSERT INTO publish_schedules(draft_id,scheduled_at,status,slot_kind) VALUES (?,?,'failed','issue')").run(a.draft,at.toISOString());
  setSetting("daily_publish_count","1");
  const scope = {targetDate,dailyLimit:4,topicIds:[c.id,a.id,b.id]};
  assert.equal(scheduleIssueFallback(scope,at),1);
  assert.equal(scheduleIssueFallback(scope,at),0);
  assert.equal((db().prepare("SELECT status FROM topics WHERE id=?").get(a.id) as {status:string}).status,"scheduled");
  assert.equal(scheduleIssueFallback(scope,new Date(+at+86400000)),0);
  assert.equal(issueWindowRoom(3,1,1,2),0);
  assert.equal(issueWindowRoom(10,0,0,6),2);
  assert.equal(issueWindowRoom(10,1,2,1),1);
}));

test("mobile paragraphs and information cards keep meaningful breaks", () => {
  const line = "메뉴에서 3.14 버전을 확인할 수 있습니다. ";
  const html = mdToHtml(line.repeat(9),{layout:"news"});
  assert.ok((html.match(/text-align:left/g)??[]).length>1);
  assert.equal((html.match(/3\.14/g)??[]).length,9);
  const steps = "## 단계\n1. 열기\n2. 저장\n3. 닫기\n";
  assert.equal(selectInfoCards(steps.repeat(4)).length,1);
  assert.equal(selectInfoCards(steps+"4. 다음\n5. 확인\n6. 실행\n7. 종료").length,0);
});

test("neighbor suggestions exclude sensitive and previously used terms; comments honor opt-outs", async () => main(async () => {
  setSetting("overhaul_enabled","true");
  const yesterday = kstDate(new Date(),-1);
  addPost(yesterday,"published","주식 종목");
  addPost(yesterday,"published","이미지 편집");
  const candidates = await collectNeighborKeywords(new Set(["이미지 편집"]));
  assert.ok(!candidates.includes("주식 종목") && !candidates.includes("이미지 편집"));
  // 12-31: 버린 카테고리 글은 쓰지 않고, 예전 형식으로 쓴 생활건강·리빙 글도 쓴다.
  addPost(yesterday,"published","유리창 청소","homefeed");
  addPost(yesterday,"published","연말정산 서류");
  db().prepare("UPDATE topics SET category='경제·재테크::금융·절세' WHERE id=(SELECT MAX(id) FROM topics)").run();
  const planned = await collectNeighborKeywords();
  assert.ok(planned.includes("유리창 청소") && !planned.includes("연말정산 서류"));
  assert.equal(parseCommentOutput("설명 <comment>추천 글을 잘 읽었습니다.</comment>"),null);
  assert.equal(isSafeCommentText("자세한 안내는 https://example.org 에 있습니다"),false);
  assert.equal(await generateAiComment({title:"댓글 사절",excerpt:"긴 본문입니다. ".repeat(20)}),AI_COMMENT_SKIP);
}));

test("manual stock only targets mapped evergreen categories and retries skip exhausted categories", async () => main(async () => {
  setSetting("overhaul_enabled","true");
  const status = getPrepareStatus();
  assert.deepEqual(status.categories.map(c => [c.category,c.target]), [[category,1]]);
  const excluded = await runOverhaulSuggest({count:1,timing:"evergreen",excludeCategories:[category],
    generate: async () => { throw new Error("no model call expected"); }});
  assert.deepEqual(excluded.ids,[]);
  const result = await runOverhaulSuggest({count:1,timing:"evergreen",manualCategories:[category],
    avoidKeywords:["영상 편집"], dryRun:true, generate: async () =>
      "<topic><category>"+category+"</category><title>영상 편집 방법</title><keyword>영상편집</keyword></topic>" });
  assert.equal(result.picked.length,0);
  assert.equal(result.rejected[0]?.reason,"앞 회차 탈락");
}));

test("less contested keywords come first; crowded ones only fill what is left", async () => main(async () => {
  const topic = (keyword: string, title: string) => "<topic><category>"+category+"</category><title>"+title+"</title><keyword>"+keyword+"</keyword></topic>";
  const generate = async () => topic("회의록 앱","회의록 앱 비교와 고르는 기준, 요금 조건 확인") + topic("녹취 화자 분리 오류","녹취 화자 분리 오류 고치는 법");
  const docCounts = async () => new Map([["회의록앱",250_000],["녹취화자분리오류",40]]);
  const first = await runOverhaulSuggest({count:1,timing:"evergreen",now,dryRun:true,generate,docCounts});
  assert.deepEqual(first.picked.map(item => item.keyword),["녹취 화자 분리 오류"]);
  assert.match(first.picked[0].reason,/경쟁 글 40개\(적음\)/);
  const crowdedOnly = await runOverhaulSuggest({count:1,timing:"evergreen",now,generate:async () => topic("회의록 앱","회의록 앱 비교 기준"),docCounts});
  assert.equal(crowdedOnly.ids.length,1);
  const row = db().prepare("SELECT competition_score AS score, competition_summary AS summary FROM topics WHERE id=?").get(crowdedOnly.ids[0]) as {score:number;summary:string};
  assert.equal(row.score,docOpportunity(250_000));
  assert.match(row.summary,/많음/);
  const failed = await runOverhaulSuggest({count:1,timing:"evergreen",now,dryRun:true,generate,docCounts:async () => { throw new Error("down"); }});
  assert.equal(failed.picked.length,1);
  assert.deepEqual([99,100,10_000,undefined].map(docTier),["open","fair","crowded","unknown"]);
}));

test("a narrow keyword the ad tool cannot measure is judged by its head term", async () => main(async () => {
  const generate = async () => "<topic><category>"+category+"</category><title>통역 이어폰 배터리 교체 비용</title><keyword>통역 이어폰 배터리 교체</keyword></topic>";
  const run = (head: number) => runOverhaulSuggest({count:1,timing:"evergreen",now,dryRun:true,generate,docCounts:async () => new Map(),
    volumes:async () => new Map([["통역이어폰배터리교체",10],["통역이어폰",head]].map(([keyword,n]) =>
      [String(keyword),{keyword:String(keyword),monthlyPcQcCnt:0,monthlyMobileQcCnt:Number(n),monthlyTotal:Number(n),compIdx:null}])) });
  assert.equal((await run(5_000)).picked.length,1);
  assert.match((await run(40)).rejected[0].reason,/검색량 부족/);
}));

test("related keywords: only seed-related terms in the volume band, unused ones", () => {
  const row = (keyword: string, monthlyTotal: number) => ({keyword,monthlyTotal});
  const rows = [row("연말정산",90_000),row("연말정산하는법",8_000),row("진공포장기",9_000),row("IRP연말정산",700),row("연말정산기간",20),row("파킹통장금리",5_000)];
  assert.deepEqual(pickRelated(rows,["연말정산","파킹통장"],new Set(["파킹통장금리"]),10).map(item => item.keyword),["연말정산하는법","IRP연말정산"]);
  const cat = "경제·재테크::금융·절세";
  assert.notDeepEqual(seedsForDay(cat,now),seedsForDay(cat,new Date(+now+86400000)));
  assert.equal(seedsForDay(cat,now,0).filter(seed => seedsForDay(cat,now,1).includes(seed)).length,0);
});

test("a topic taken by a peer while generating is not queued twice", async () => main(async () => {
  const result = await runOverhaulSuggest({ count:1, timing:"evergreen", now, generate: async () => {
    runWithAccount("two", () => addPost("2026-12-20","published","음성 녹음"));
    return "<topic><category>"+category+"</category><title>음성 녹음 저장 방법</title><keyword>음성 녹음</keyword></topic>";
  }});
  assert.equal(result.ids.length,0);
  assert.equal(result.picked.length,0);
  assert.equal(result.rejected[0]?.reason,"추천 중 이미 선정된 주제");
}));

test("publish day: a post released after a deadline treats it as over; same-day posts get only the date", () => {
  const now = new Date("2026-12-30T22:00:00+09:00");
  const later = publishDayLines("2027-01-01", now);
  assert.match(later[0], /2027년 1월 1일/);
  assert.ok(later.some((line) => line.includes("이미 끝난 일")));
  assert.equal(publishDayLines("2026-12-30", now).length, 1);
});

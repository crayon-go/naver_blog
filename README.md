# 네이버 생활건강 블로그 발행 자동화

네이버 블로그(생활건강·리빙)의 글 발굴 → 작성 → 이미지 생성 → 발행을 자동화하는 Next.js 스튜디오.

## 무엇을 하나

1. **주제 발굴** — 카테고리별 테마 + 네이버 자동완성 + 데이터랩 + 구글 연관어 + 검색광고 검색량·경쟁도를 종합해 추천 (`/api/topics/suggest`)
2. **글 생성** — Claude(Bedrock)로 건강·리빙 글 작성. 짧은 문장과 검색 질문에 대한 답을 우선하고, 입력에 없는 체험·대화·측정 결과를 만들지 않는 공통 작성 지침 적용 (`/api/draft/[topicId]`)
3. **품질 체크** — 제목 후보, 첫 5줄 후킹, 본문 분량, 인용구, 근거/안전, 과장 표현을 자동 점검하고 편집 화면에 표시
4. **이미지 생성** — 대표 이미지 1장(+제목 자막 오버레이) + 마무리를 제외한 소제목별 1장. 본문/섹션 요약과 카테고리별 시각 방향을 프롬프트에 반영. FTL Lab APIM 게이트웨이로 gpt-image-2.5-sunburst 우선, 실패 시 gpt-image-2.5-flare 폴백
5. **검토** — 편집 화면에서 SEO·품질·이미지·본문을 확인하고 개별 이미지 재생성 (`/edit/[id]`)
6. **예약 등록/발행** — Playwright로 네이버 SE3 에디터 자동화: 본문 paste + 스티커 + 이미지 삽입 + AI 활용 설정 ON + 예약/즉시 발행. 글 끝 같은 카테고리 관련글 링크 자동 추가
7. **이웃 자동화** — 서로이웃 신청, 이웃·검색 하트, 이웃·검색 댓글을 관리. 각 기능의 자동실행을 따로 설정하고 작성 이력과 최근 실행 결과를 확인

## 카테고리

- 생활건강 :: 건강 리뷰 / 몸 건강정보 / 생활건강 가이드 / 마음건강 심리 / 꿈 심리 / 부모님 건강
- 리빙 :: 리빙 정보

주제 자동 추천 대상은 건강 리뷰를 제외한 몸 건강정보·생활건강 가이드·마음건강 심리·꿈 심리·부모님 건강·리빙 정보·운동 스트레칭·건강 식단·피부 두피 관리·노후 준비·반려동물 11개(뒤 5개는 네이버 블로그에 같은 이름의 카테고리를 만든 계정에서만).

## 설정

`.env.local`에 필요한 값:

```
NAVER_BLOG_ID=your-blog-id           # 발행 대상 블로그 ID (blog.naver.com/<이 값>)
NAVER_CLIENT_ID / NAVER_CLIENT_SECRET # 데이터랩 검색어트렌드 API
NAVER_SEARCHAD_ACCESS_LICENSE / NAVER_SEARCHAD_SECRET_KEY / NAVER_SEARCHAD_CUSTOMER_ID
                                      # 선택: 검색광고 키워드 검색량·경쟁도 조회
AWS_REGION / AWS_BEARER_TOKEN_BEDROCK # Bedrock(Claude) API key 인증
BEDROCK_MODEL_ID                      # 선택: 권한이 있는 Opus application inference profile ARN
BEDROCK_COMMENT_MODEL_ID              # 선택: 권한이 있는 Sonnet application inference profile ARN
BEDROCK_CONTENT_STUDIO_MODEL_ID       # 선택: 제목·도입 후보용. 없으면 댓글 모델(Sonnet 5) 사용
FTLLAB_APIM_KEY / FTLLAB_APIM_BASE_URL   # 이미지 생성(FTL Lab APIM 게이트웨이, .../openai/v1)
FTLLAB_IMAGE_DEPLOYMENT=gpt-image-2.5-sunburst       # 기본 이미지 배포명(비우면 이 값)
FTLLAB_IMAGE_FALLBACK_DEPLOYMENT=gpt-image-2.5-flare # 선택: 오류 시 대체 배포명
FTLLAB_IMAGE_QUALITY=                                # 선택: low | medium | high
```

Bedrock은 **호출 권한이 있는 application inference profile ARN**을 권장한다. 예: `arn:aws:bedrock:<region>:<account-id>:application-inference-profile/<profile-id>` (자리표시자를 실제 설정값으로 교체). SDK의 `model` 문자열에 그대로 전달하며, 계정별 ARN을 소스에 하드코딩하거나 요청 형식을 별도로 바꾸지 않는다.

- 본문(Opus): `BEDROCK_MODEL_ID` > `ANTHROPIC_DEFAULT_OPUS_MODEL` > `global.anthropic.claude-opus-5`.
- 댓글(Sonnet): `BEDROCK_COMMENT_MODEL_ID` > `COMMENT_MODEL_ID` > `ANTHROPIC_DEFAULT_SONNET_MODEL` > `global.anthropic.claude-sonnet-5`.
- 제목·도입 후보(Sonnet): `BEDROCK_CONTENT_STUDIO_MODEL_ID` > 위에서 선택된 댓글 모델. Fable/Haiku 설정은 변경하지 않는다.
- 리전: `BEDROCK_REGION` > `AWS_REGION` > SDK 기본값. 사용 권한이 있는 프로파일을 호출할 수 있는 리전을 설정한다.

앱은 `.zshrc`를 읽거나 실행하지 않는다. 그곳의 `ANTHROPIC_DEFAULT_OPUS_MODEL`·`ANTHROPIC_DEFAULT_SONNET_MODEL`은 시작 프로세스에 이미 `export`된 경우에만 상속된다. `.env.local`의 명시적 `BEDROCK_*` 모델 변수는 이 표준 변수보다 우선한다. 단, 동일한 변수 이름은 Next.js의 `process.env` 우선 규칙을 따른다. 폴백을 사용하려면 변수를 빈 문자열로 두지 말고 생략한다.

제목 자막 오버레이용 폰트(`assets/fonts/Pretendard-Black.otf`)가 포함되어 있어야 한다(배포 시 함께 배포).

이미지는 FTL Lab APIM 게이트웨이(OpenAI v1 호환)를 공식 `openai` SDK로 호출한다: `POST {FTLLAB_APIM_BASE_URL}/images/generations`, 헤더 `Ocp-Apim-Subscription-Key`(`api-key` 헤더·`api-version` 쿼리 없음), 배포명은 경로가 아니라 본문 `model`. 실제 처리 배포는 응답 헤더 `x-ms-deployment-name`으로 기록한다. 틀린 배포명은 404 `DEPLOYMENT_NOT_AVAILABLE`. 게이트웨이에는 `/models`·`/images/edits`가 없다(404). 연결 점검은 주 배포에 일부러 잘못된 크기를 보내 400(입력 오류)이 오면 키·배포가 정상인 것으로 본다 — 이미지는 만들지 않는다. 대표·본문·개별 재생성은 같은 설정을 쓰며, 기존 이미지 파일과 과거 모델 이력은 변경하지 않는다. 키는 Git에서 제외된 `.env.local`의 `FTLLAB_APIM_KEY`에만 둔다(예시는 `.env.example`).

## 실행

```bash
npm run studio              # 발행 스튜디오 (http://localhost:3200)
npm run naver:login         # 네이버 수동 로그인 → .playwright-session/naver.json 저장
npm run naver:categories    # 네이버 카테고리 ↔ categoryNo 매핑 수집 → data/naver-category-map.json
npm run naver:publish -- --draft N --mode draft --headed   # 네이버에 실제 임시저장
npm run naver:publish -- --draft N --check-only             # 브라우저 실행 없이 발행 입력 점검
npm run naver:publish -- --draft N --mode reserve --at "YYYY-MM-DD HH:mm" --dry-run --headed
npm run backup              # DB/이미지/네이버 세션/카테고리 매핑 백업
npm run restore -- --list   # 백업 목록 확인
```

발행 모드: `--mode draft`(임시저장) / `now`(즉시) / `reserve --at "YYYY-MM-DD HH:mm"`(예약). 예시의 날짜·시각은 실제 미래 예약 시각으로 바꾼다. 세션 수명은 네이버가 발급한 쿠키 만기와 로그인 상태 유지 여부에 따라 달라진다.

`--check-only`는 브라우저를 열지 않고 세션·카테고리·본문 변환·이미지 파일을 로컬에서 점검한다. 다만 DB 초기화·마이그레이션·기존 데이터 보완은 수행될 수 있어 완전한 읽기 전용 검사는 아니다.

`--dry-run`과 `--stop`은 `now`·`reserve` 모드에서 최종 제출을 생략한다. 에디터 입력·이미지 업로드·세션 갱신은 수행하며, `--headed`에서는 마지막 단계에서 5초 대기 후 브라우저를 닫는다. **`draft` 모드에서는 실제 임시저장되므로 무변경 테스트가 아니다.**

## 운영 순서

홈 상단의 `애드포스트 열기`는 네이버 애드포스트를 새 탭으로 연다. 수익은 직접 확인하며 스튜디오에서 자동 수집하지 않는다. 생성·예약 버튼은 `글 작업`, 설정·조회 버튼은 `설정·점검`에 모아 둔다.

1. 홈의 `새 글 준비`를 누른다. 카테고리별로 예약 전 글 3건씩(비중을 낮춘 카테고리는 1건, 주간 상한이 찬 카테고리는 추천 없음)을 목표로 부족한 만큼 주제 추천 → 초안 → 품질 체크 → 이미지 생성 → 검토 완료까지 서버가 한 번에 진행하고, 예약 등록 직전에 멈춘다. 진행과 중지는 `자동실행 현황`에서 한다.
2. `준비 완료` 섹션의 글을 훑어보고, 고칠 글만 편집 화면에서 손본다(SEO, 품질 체크, 이미지 그리드, 미리보기).
3. 홈의 `예약 등록`으로 네이버 예약 발행을 등록한다. 준비된 글은 내일부터 휴무일을 빼고 하루 발행 설정만큼씩 나눠 잡힌다.
4. 이미지가 빠져 `검토 필요`로 남은 글은 다음 `새 글 준비`가 이미지부터 이어서 만든다. 카드의 `초안 생성`으로 한 건만 따로 만들 수도 있다.
5. 자동 실행은 같은 파이프라인을 예약 등록까지 매일 돌린다. 미리보기와 경고를 확인한 뒤 켜며, 글 자동실행과 이웃 자동화는 별도로 설정한다.

### 예약 대기 취소·삭제

- `예약 대기 취소`는 네이버 미등록(`pending`) 항목만 검토 완료로 되돌린다. 다음 예약 등록 시 새 시간이 배정된다.
- 등록 중인 항목은 변경·삭제할 수 없다. 등록 완료·결과 미확인·실패 이력이 있으면 되돌리기와 삭제를 막는다.
- 보관 시 등록을 시도한 기록은 남기며, 보관 후 대기 목록으로 되돌려 재등록하는 것도 막는다. 네이버의 예약이나 글을 자동으로 취소·삭제하지 않는다.
- 자동 예약도 등록을 시도한 이력이 있는 주제는 다시 등록하지 않는다. 실패가 실제 미등록을 뜻한다고 단정할 수 없으므로, 네이버에서 먼저 확인해야 한다.
- 모든 예약 기록이 실패인 검토 중·검토 완료 카드는 `미발행 확인`으로 잠금을 해제할 수 있다. 네이버 게시글과 예약발행 목록 양쪽에 없음을 직접 확인해야 한다. 확인한 예약 기록이 바뀌었거나 이미지 작업 중이면 해제하지 않는다.
- 해제는 실패 예약 원본을 작업 로그에 보존한 뒤 활성 예약 목록에서 제거한다. 글·이미지·검토 상태는 유지하며 즉시 발행하지 않는다. 검토 완료 글은 이후 수동 예약이나 다음 자동운전의 예약 대상이 될 수 있다.
- 주제에 초안이 여러 개면 최신 초안만 예약 대상으로 삼되, 안전 여부는 모든 초안의 등록 이력으로 판단한다.

예약 날짜는 화면에 보이는 달력의 활성 날짜 버튼을 스크롤·클릭 대상으로 확인해 선택한다. 스크롤 영역 밖 날짜의 좌표를 누르면 에디터 바닥을 눌러 패널이 닫히던 문제를 방지한다. 날짜·시·분이 목표와 일치하고 유지되는지 확인한 뒤에만 제출 단계로 진행한다. 오류 시 단계·목표 시각·위젯 상태를 남기며, 닫힌 발행 패널을 임의로 다시 열어 설정을 초기화하지 않는다. 제출 이후 네이버 예약 성공을 자동 확인하는 방식은 변경하지 않는다.

`예약 일정`에는 네이버에 아직 등록하지 않은 로컬 시간 배정도 포함된다. 등록 중 세 번 연속 실패하면 나머지를 미시도로 남기고 중단한다. 결과 안내와 새 작업 로그는 성공·실패·미시도 건수 및 중단 사유를 구분한다. 중단·일부 실패를 전체 완료로 표시하지 않으며, 과거 작업 로그는 덮어쓰지 않는다.

### 2026 추석 집중 추천

- 한국시간 9월 18일부터 29일까지 주제 추천(`새 글 준비`·자동 운전)에서 추석 관련 주제를 약 80% 우선한다. 9월 30일 0시부터 평소 추천으로 자동 복귀한다. 다음 해에는 자동 반복하지 않는다.
- 대상은 몸 건강정보·생활건강 가이드·부모님 건강·마음건강 심리·리빙 정보다. 꿈 심리·건강 리뷰는 집중 대상에서 제외하며 기존 카테고리 배분·주간 상한은 유지한다.
- 중복·수요 검사를 통과한 후보만 사용한다. 적격 추석 후보가 부족하면 일반 주제로 보충하므로 실제 비중은 달라질 수 있다. 카테고리별 반올림 우선순위는 날짜마다 바뀐다.
- 18~24일은 준비, 25~27일은 명절 생활, 28~29일은 회복·정리를 중심으로 추천한다. 새로 선정된 추석 주제에만 편집 표식을 저장하고 제목·도입·본문에 같은 지침을 전달한다.
- 기존 주제·초안·검토 상태·예약 순서는 변경하지 않는다. 집중 추천 종료가 이미 만든 추석 글의 삭제나 발행 취소를 뜻하지 않는다. 예약일을 확인하면서 시기별로 나눠 준비한다.
- 이 기능 자체는 주제를 생성하거나 예약 등록을 실행하지 않는다. 수동 `새 글 준비`와 기존 자동운전이 추천을 요청할 때 같은 규칙이 적용된다. 자동운전의 기존 실행 설정과 발행 동작은 그대로다.

### 미완료 이미지 자동 재개

- 자동운전은 새 주제를 추천하기 전에 저장된 초안을 먼저 확인한다. 글은 다시 작성하지 않고 누락·실패한 이미지만 이어서 만든다.
- 정상 이미지라도 파일이 사라졌거나 본문 소제목과 맞지 않으면 다시 만든다. 수동 전체 이미지 재생성은 기존대로 전체를 다시 만든다.
- 재개 중 일부만 성공해도 저장된 정상 이미지와 새로 완성한 이미지를 보존한다. 이번 실행에서 여전히 미완료인 글은 보충 재고에서 제외한다.
- 같은 초안의 이미지 재개는 자동운전 1회당 한 번만 시작한다. 진행 중인 생성 작업이 있거나 대기 시간이 초과되면 새 생성을 겹쳐 시작하지 않고 다음 실행으로 미룬다.
- 프로세스 종료 직전 아직 DB에 저장되지 않은 이미지까지 복구하는 기능은 아니다. 네이버 발행 성공 판정과 서버 재시작 시 발행 복구 방식은 변경하지 않는다.

### 자동실행 설정 저장

제목·도입 후보를 생성하는 Sonnet 보조 호출은 `thinking`을 별도로 지정하지 않고 기존 제공사 기본 설정을 사용한다. 비활성화 실험은 사용자 요청으로 원복했다. 제목 8~12개·도입 6~8개 후보, 기존 XML 검사·선택·실패 시 대체 동작과 단계별 시간 기록은 유지한다. Opus 본문의 추론 설정과 토큰 상한은 변경하지 않는다.

2026-09-20 동일 보관 주제의 비저장 비교에서 보조 호출은 기본 설정 85.8초(thinking 7,063토큰), 후보 수를 유지한 비활성화 26.6초였다. 후보 수 축소는 16.7초였지만 XML 검증에 실패해 채택하지 않았다. 본문은 기본 55.6/82.4초, 비활성화 49.2/56.4초였으며, 한 주제·소수 표본이므로 품질 동등이나 전체 실행시간을 보증하는 결과는 아니다. 비교 결과물은 운영 글로 저장·발행하지 않았다.

초안 작업 로그에는 전체 `elapsedMs`와 별도로 `studioMs`(후보 선택 포함), `writerMs`, 본문 요청 기준 `connectMs`·`firstTextMs`, `postprocessMs`를 기록한다. 보조 호출의 실제 모델·사용량은 `studio`에, 본문은 기존 사용량 필드와 `writerModel`에 남긴다. 제공사가 thinking 토큰 수를 주지 않으면 `null`로 기록하며, 추론 원문은 기록하지 않는다.

- `지금 1회 실행`과 정기 자동실행은 **다음 발행일 한 날짜의 부족분만** 처리한다. 주간 휴무일이면 다음 가능한 발행일을 대상으로 삼는다. 하루 6건 설정이고 대상일에 2건이 있으면 최대 4건을 보충하며, 이미 6건이면 추가 생성·등록하지 않는다.
- 자동 추천은 카테고리별 기준 개수가 아니라 정확한 총량(`total`)으로 요청한다. 카테고리 가중치·주간 상한·중복 검사를 적용하되 한 카테고리의 회차 독점을 완화한다. 우선 후보가 부족하면 검색 수요가 확인된 보충 후보를 활용하며, 초안·이미지 실패 슬롯은 완성 수량 기준으로 최대 2회 대체 보충한다. 남은 부족량은 명시하고 대상일 이후로 초과 배정하지 않는다.
- 준비된 글, 저장된 미완료 초안, 새로 작성할 대기 주제 순서로 대상일 예산 안에서 선택한다. 선택되지 않은 대기 재고와 다른 날짜 예약의 시각·상태는 건드리지 않는다. 이미 네이버에 등록된 초과분을 자동 취소하지 않는다. 관련글 연결을 위해 발행 시각이 지난 글의 누락 URL은 공개 글 목록과 대조해 보완한다.
- 글 작성과 이미지 생성은 독립 대기열에서 각각 최대 2건씩 처리한다. 이미지가 생성되는 동안 다음 글 작성을 시작할 수 있으며, 동시에 최대 글 작업 2건과 이미지 작업 2건이 실행된다. 이미지 작업 내부의 본문 이미지 동시성은 기존 설정을 유지한다. 네이버 예약 등록은 모든 생성 작업이 끝난 뒤 한 건씩 진행한다. 다른 수동 생성 작업이 있으면 두 대기열의 추가 시작을 미루며, 타임아웃된 소유 작업이 남아 있으면 실제 종료까지 실행 표시를 유지한다.
- 이미지 대기열에서는 시작 직전에 현재 주제 상태와 최신 초안을 다시 확인한다. 이미 완료되거나 예약·보관된 글을 덮어쓰지 않으며, 대기 중 바뀐 초안도 이전 ID로 처리하지 않는다. 모델·thinking·후보 수·본문 생성 규칙은 대기열 분리 때문에 변경하지 않는다.
- 종료 로그의 `stageElapsedMs`에 이미지 복구·추천·생성·대기·검토 전환·예약 등록 소요 시간을 남긴다. 대기 시간은 제공사 응답과 이미지 수에 따라 달라진다.
- 완료 확인 시 실행 버튼과 글 목록을 자동 갱신한다. 상태 조회 실패는 `상태 미확인`으로 표시하고 다시 조회하며, 탭으로 돌아올 때도 확인한다. 시작 응답을 놓쳐도 POST를 반복하지 않고 GET으로 실행 여부를 확인한다.
- 수동 `예약 등록` 버튼은 기존처럼 검토 완료 재고를 여러 날짜에 배정할 수 있다. 위의 한 날짜 예산 제한은 자동실행에 적용된다.

- 메인 자동실행은 ON/OFF·시각 변경 시 바로 저장한다. 저장 중에는 입력을 잠그고, 성공 응답으로 표시값을 갱신한다. 실패하면 오류와 서버 설정 재확인을 제공한다.
- 이웃 자동실행은 각 패널의 `설정 저장`을 눌러 ON/OFF·시각·실행 조건을 함께 반영한다. 입력만 바꾸거나 페이지를 열었다고 서버 설정이 변경되지는 않는다.
- 패널 입력값과 마지막 서버 확인값이 다르면 미저장으로 표시한다. `서버 값으로 되돌리기`는 마지막으로 확인한 설정을 입력란에 적용한다. 키워드·댓글 문구는 여러 패널이 공유하지만 서버 저장은 패널별로 한다.
- 저장 응답을 받지 못했다고 서버에도 저장되지 않았다고 단정하지 않는다. 서버 설정을 다시 확인할 수 있으며, 확인 전 값을 저장 완료로 표시하지 않는다.
- 자동실행 ON 개수는 서버 확인값으로 계산한다. OFF 저장은 이미 시작된 작업의 취소가 아니며, 설정 시각이 지난 뒤 켠 날 건너뛰기·지연·휴식일 규칙은 기존대로 유지한다.

## 콘텐츠 발행 점검 (2026-10-14)

운영 원인·변경 정책·후속 제안은 [콘텐츠 파이프라인 점검](docs/content-audit-2026-10-14.md)에 정리했다. `npm run content:audit`로 계정별 예약·실행·추천 탈락 사유를 읽기 전용으로 확인할 수 있다. 품질 점수는 편집 참고이며 사실성·사진의 시각적 완성도를 보증하지 않는다.

[추가 보강](docs/content-hardening-2026-10-15.md): 발행일별 부족량을 저장해 자정·재시작 이후에도 원래 날짜를 보충하고, 체험담 표현에 주던 가점을 제거했다. 공식 원문 자동 수집·작성 연동은 지연과 복잡도를 줄이기 위해 사용자 요청으로 제외했다. 주제 발굴용 트렌드·검색 수요 수집은 유지한다.

## 성과 데이터 (2026-09-06 수집 중단)

`post_metrics`·`creator_advisor_*` 테이블은 과거 데이터로만 남아 있다. 매일 아침 Creator Advisor 글별 API를
120건씩 순회하던 수집이 3일 연속 보호조치 직전의 마지막 접촉이었고, 수집된 성과는 대시보드에서 보지 않아
배치·패널·API·소비 코드를 모두 걷어냈다. 검색 노출 체크와 리라이트 백로그도 2026-10-03에 걷어냈다
(`search_exposure_checks` 테이블은 과거 데이터로만 남는다).

## 이웃 자동화 데이터

- `neighbor_request_history`: 서로이웃 신청/수락 이력
- `neighbor_like_history`: 이웃 새 글/검색 하트 이력. 최근 30일 같은 글은 스킵
- `neighbor_comment_history`: 서로이웃 최신글 댓글 이력
- `search_comment_history`: 검색 댓글 글 단위 중복 방지
- `neighbor_comment_attempt_history`: 댓글 성공/스킵/실패 시도 이력. 검색 댓글은 최근 14일 같은 블로그 성공 이력이 있으면 스킵

이웃 댓글과 검색 댓글은 글 ID 기준으로 같은 성공 이력을 확인한다. 과거 전용 테이블에만 남은 성공 기록도 함께 확인하며, 같은 서버 프로세스 안에서 같은 글의 댓글 작성이 겹치면 뒤의 작업은 건너뛴다. 성공 이력은 공통 작성 함수에서 한 번만 저장하고, 기존 전용 이력은 유지한다. 글 ID를 확인할 수 없는 글은 중복 방지를 위해 건너뛴다.

검색 댓글의 14일 블로그 간격, 목표 횟수, 댓글 성공 판정 방식은 바꾸지 않는다. 이 중복 방지는 스튜디오가 기록한 댓글을 대상으로 하며, 네이버에서 직접 작성한 댓글이나 별도 서버 프로세스 간 동시 실행까지 확인하는 기능은 아니다.

## 백업/복구

로컬 운영 데이터는 `backups/<timestamp>/` 아래로 백업된다.

```bash
npm run backup
npm run backup -- --keep 30
npm run restore -- --list
npm run restore -- --from backups/20260601-123000
```

백업 대상:

- `data/studio.db` (SQLite 온라인 스냅샷, WAL 내용 포함)
- `data/thumbnails`
- `data/naver-category-map.json`
- `.playwright-session/naver.json`

일반 백업에는 `data/studio.db`가 반드시 있어야 한다. 생성한 백업의 DB 무결성·파일 크기·SHA-256 checksum을 검증한 뒤에만 완료 처리하고 오래된 백업을 정리한다. DB가 없거나 검증에 실패하면 중단하며, 기존 백업은 그대로 둔다.

복구 전에는 개발·운영 서버와 별도로 실행한 생성·발행 작업을 모두 종료해야 한다. 복구 파일을 임시 폴더에서 검증하고, 현재 상태를 `backups/before-restore-<timestamp>/`에 보존한 뒤 교체한다. 교체 실패 시 원상복구를 시도하며, 원상복구도 실패하면 `.restore-rollback-<UUID>/`의 원본을 지우지 않고 오류와 보존 위치를 출력한다.

DB가 이미 사라졌거나 빈 폴더인 경우에도 정상 백업으로 복구할 수 있다. 이때 복구 전 안전 사본에는 남아 있던 파일만 보존되며, DB가 없는 안전 사본은 DB 복구용 백업으로 사용하지 못한다는 안내를 출력한다.

서버 실행 중에도 DB 백업은 일관된 스냅샷으로 생성되지만 이미지까지 같은 시점으로 맞추려면 이미지 작업이 없을 때 백업하는 편이 안전하다.

## DB 마이그레이션

DB 연결 시 `schema_migrations`를 확인해 필요한 마이그레이션을 순서대로 적용한다. 미적용 버전과 검증을 하나의 트랜잭션에서 처리하며, 실패하면 이번 적용 전체를 되돌리고 서버 초기화를 중단한다. baseline은 v1, 최신 지원 스키마는 v4다.

코드 업데이트 후 처음 서버를 실행하기 전에는 `npm run backup`으로 운영 DB 스냅샷을 남긴다. 테스트는 `NAVER_BLOG_DATA_DIR` 아래의 임시 DB만 사용하므로 운영 `data/studio.db`를 변경하지 않는다.

```bash
npm run lint
npm run typecheck
npm test
npm run test:reservation      # 설치된 Playwright Chromium에서 외부 접속 없는 예약 위젯 테스트
npm run test:editorial        # 추석 기간·비중·작성 맥락·기존 글 보호 테스트
npm run test:publish          # 외부 서비스 없이 예약 배치 결과·취소·미시도 보고 테스트
npm run test:images           # 가짜 응답으로 Azure 이미지 URL·모델·폴백·연결 점검 테스트
npm run test:profiles         # 환경 파일 없이 모델 우선순위·리전·SDK ARN 전달 오프라인 테스트
npm run test:autopilot        # 가짜 서비스·임시 DB로 수량/날짜 제한·병렬 처리 검증
npm run test:autopilot-ui     # 외부 접속 없이 완료/조회 실패/탭 복귀 화면 검증
npm run test:generation-timing # 가짜 SDK로 보조 호출 설정·단계별 시간·사용량 기록 검증
npm run check
npm run content:backfill       # 기존 topics의 entity·Blueprint shadow를 멱등 보완
```

의존성 업데이트는 `package-lock.json` 기준으로 적용한다. 실행 중인 서버가 있는 상태에서 패키지를 교체하지 말고, 진행 중인 자동화가 끝난 뒤 서버를 종료하고 `npm ci`와 검사를 수행한 다음 다시 시작한다. 커밋이나 서버 재시작만으로 설치된 패키지가 새 버전으로 바뀌지는 않는다.

## GitHub 자동 검사

`.github/workflows/checks.yml`은 `main`에 푸시하거나 PR을 만들고 갱신할 때 실행된다. GitHub Actions 화면에서 수동 실행도 가능하다.

- Ubuntu 24.04·Node.js 22에서 lockfile 기준으로 의존성을 설치하고 코드 검사·타입 검사·전체 테스트를 실행한다.
- 새 체크아웃에는 Next.js 생성 타입이 없으므로 `next typegen`을 먼저 실행한다. 앱 서버 기동이나 운영 빌드는 하지 않는다.
- 테스트 필터는 비워 전체 테스트를 실행한다. 직접 지정한 필터가 어떤 테스트에도 맞지 않으면 실패 처리한다.
- API 키나 운영 데이터가 필요하지 않다. `.env.local`, 네이버 세션, 운영 DB, 백업 파일은 가져오지 않는다. 테스트는 임시 DB·파일과 가짜 API 응답을 사용한다.
- Playwright Chromium을 설치해 예약 날짜·시·분 입력을 오프라인 HTML로 검사한다. 로그인 세션이나 네이버 접속·발행은 사용하지 않는다.
- 의존성 다운로드에는 인터넷이 필요하다. 자동 배포·네이버 발행·운영 환경 변경은 포함하지 않는다.

새 체크아웃에서 같은 검사 순서를 확인하려면 다음을 실행한다.

```bash
npm ci --no-audit --no-fund
npm run lint
NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next typegen
npm run typecheck -- --incremental false
TZ=Asia/Seoul TEST_FILTER= npm test
./node_modules/.bin/playwright install --with-deps chromium
npm run test:reservation
```

## 구조

- `src/app/` — Next.js 앱 (홈 대시보드, 편집 화면, 이웃 자동화, API 라우트)
  - `home-client.tsx` 홈 상태와 생성 orchestration
  - `home/` 주제 카드·필터·발행·예약 큐·서비스 상태 UI와 공통 타입/helper
- `src/lib/` — 핵심 로직
  - `anthropic.ts` 글 생성 프롬프트·카테고리 가이드/테마
  - `draft-generation.ts` · `image-generation.ts` 초안·이미지 background job 서비스
  - `trends.ts` · `naver-autocomplete.ts` 주제 발굴 데이터 소스
  - `thumbnails.ts` · `thumbnail-overlay.ts` 이미지 생성·제목 자막
  - `markdown.ts` 마크다운 → 네이버 SE3 HTML 변환(짧은 줄바꿈·인용박스 소제목·풀쿼트)
  - `migrations.ts` SQLite schema migration과 검증
  - `topic-universe.ts` open-ended 소재·상황·경험·구조·이미지 역할 Blueprint
  - `topic-universe-store.ts` entity registry와 topic Blueprint shadow 저장
  - `topic-diversity.ts` 최근 Blueprint와 현재 배치를 함께 보는 전략 quota 보존형 다양성 선택
  - `experience-archetypes.ts` 모델 경험 22종의 도입·본문 장면·결과 톤·마무리 로테이션
  - `section-structure.ts` H2 제목·역할·경험 장면·인용구·체크리스트·이미지 슬롯 조립
  - `content-studio.ts` 제목 8~12개·도입 3~5개 후보의 파싱·점수·선택·fallback
  - `content-studio-generation.ts` 설정된 모델로 후보를 생성한 뒤 확정 제목·도입을 글 생성에 전달
  - `naver-operation-lock.ts` 로컬 단일 계정 브라우저 작업 mutex
  - `naver-publisher.ts` Playwright 발행 자동화
  - `naver-worker.ts` 예약 발행 워커
  - `scheduler.ts` 발행 슬롯 분배
  - `related-posts.ts` 글 끝 관련글 링크
- `scripts/backup-utils.ts` — SQLite 온라인 백업, checksum, 무결성 검증, 안전 복구
- `data/studio.db` — SQLite 운영 데이터와 `schema_migrations`
- `docs/benchmark-blog.md` — 벤치마크 블로그 분석 + 적용 전략

데이터 흐름: `topics`(주제) → `drafts`(본문) → `draft_body_images`(이미지) → `publish_schedules`(예약/발행).

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const express = require("express");

const app = express();
const port = Number(process.env.PORT) || 3000;
const databasePath = process.env.DB_PATH || "C:\\Users\\02187\\AppData\\Roaming\\DBeaverData\\workspace6\\.metadata\\sample-database-sqlite-1\\Chinook.db";
const translationsPath = path.join(__dirname, "title-translations.json");
let titleTranslations = {};

try {
  titleTranslations = JSON.parse(fs.readFileSync(translationsPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") console.warn("번역 캐시를 읽지 못했습니다:", error.message);
}

let database;
try {
  if (!fs.existsSync(databasePath)) {
    throw new Error("데이터베이스 파일이 없습니다.");
  }
  database = new DatabaseSync(databasePath, { readOnly: true });
  database.prepare("SELECT 1 FROM Album LIMIT 1").get();
} catch (error) {
  console.error(`SQLite 데이터베이스를 열 수 없습니다: ${databasePath}`);
  console.error("DB_PATH 환경 변수로 Chinook.db 파일 경로를 지정할 수도 있습니다.");
  console.error(error.message);
  process.exit(1);
}

app.get("/api/albums", async (request, response) => {
  try {
    const albums = database.prepare(`
      SELECT Album.AlbumId, Album.Title, Album.ArtistId, Artist.Name AS ArtistName
      FROM Album
      LEFT JOIN Artist ON Album.ArtistId = Artist.ArtistId
      ORDER BY Album.AlbumId
    `).all();

    const titles = [...new Set(albums.map((album) => album.Title).filter(Boolean))];
    const pendingTitles = titles.filter((title) => !titleTranslations[title]);
    let nextTitleIndex = 0;
    let translationFailures = 0;

    async function translateNextTitles() {
      while (nextTitleIndex < pendingTitles.length) {
        const title = pendingTitles[nextTitleIndex++];
        try {
          const url = new URL("https://translate.googleapis.com/translate_a/single");
          url.search = new URLSearchParams({ client: "gtx", sl: "en", tl: "ko", dt: "t", q: title });
          const translationResponse = await fetch(url, { signal: AbortSignal.timeout(15000) });
          if (!translationResponse.ok) throw new Error(`번역 서비스 응답 ${translationResponse.status}`);
          const result = await translationResponse.json();
          const translated = result[0].map((part) => part[0] || "").join("").trim();
          if (!translated) throw new Error("번역 결과가 비어 있습니다.");
          titleTranslations[title] = translated;
        } catch (error) {
          translationFailures++;
          console.warn(`앨범 제목 번역 실패 (${title}):`, error.message);
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(5, pendingTitles.length) }, translateNextTitles));
    if (pendingTitles.length > 0) {
      try {
        await fs.promises.writeFile(translationsPath, JSON.stringify(titleTranslations, null, 2), "utf8");
      } catch (error) {
        console.warn("번역 캐시를 저장하지 못했습니다:", error.message);
      }
    }

    const translatedAlbums = albums.map((album) => ({
      AlbumId: album.AlbumId,
      Title: album.Title,
      TitleKo: titleTranslations[album.Title] || "",
      ArtistId: album.ArtistId,
      ArtistName: album.ArtistName,
    }));
    response.json({ albums: translatedAlbums, translationFailures });
  } catch (error) {
    console.error("Album 테이블 조회 실패:", error.message);
    response.status(500).json({ error: "Album 테이블을 조회하지 못했습니다." });
  }
});

app.get("/", (request, response) => {
  response.sendFile(path.join(__dirname, "index.html"));
});

/* ───────────── 회의록 관리 ─────────────
 * 회의록은 읽기 전용인 Chinook.db 가 아니라, 프로젝트 폴더의 meetings.db 에 저장합니다.
 * (MEETINGS_DB_PATH 환경 변수로 위치를 바꿀 수 있습니다.)
 */
const meetingsDbPath = process.env.MEETINGS_DB_PATH || path.join(__dirname, "meetings.db");
const meetingsDb = new DatabaseSync(meetingsDbPath);
// 회의록 양식(1.회의 개요 ~ 8.첨부)에 맞춘 테이블입니다.
// 표 형태 항목(안건·이슈·리스크·액션 아이템)은 JSON 문자열로 저장합니다.
meetingsDb.exec(`
  CREATE TABLE IF NOT EXISTS Meeting (
    MeetingId    INTEGER PRIMARY KEY AUTOINCREMENT,
    Title        TEXT NOT NULL,           -- 회의명
    MeetingDate  TEXT NOT NULL,           -- 일시(날짜) YYYY-MM-DD
    StartTime    TEXT DEFAULT '',         -- 시작 HH:MM
    EndTime      TEXT DEFAULT '',         -- 종료 HH:MM
    Location     TEXT DEFAULT '',         -- 장소
    Category     TEXT DEFAULT '일반',     -- 목록 분류용
    Attendees    TEXT DEFAULT '',         -- 참석자 (쉼표로 구분)
    Author       TEXT DEFAULT '',         -- 작성자
    Agenda       TEXT DEFAULT '[]',       -- 2·3. 안건과 주요 논의 내용 [{ title, discussion }]
    Notes        TEXT DEFAULT '',         -- (이전 버전 호환용, 사용 안 함)
    Issues       TEXT DEFAULT '[]',       -- 4. 이슈 사항 [{ code, text, raiser, date }]
    Risks        TEXT DEFAULT '[]',       -- 5. 리스크 사항 [{ code, text, raiser, date }]
    Decisions    TEXT DEFAULT '',         -- 6. 결정 사항 (한 줄에 하나)
    ActionItems  TEXT DEFAULT '[]',       -- 7. 액션 아이템 [{ task, owner, due, status }]
    Attachments  TEXT DEFAULT '',         -- 8. 첨부
    CreatedAt    TEXT DEFAULT (datetime('now','localtime')),
    UpdatedAt    TEXT DEFAULT (datetime('now','localtime'))
  )
`);

// 예전 형식으로 만들어진 meetings.db 에 없는 열을 추가합니다.
const existingColumns = meetingsDb.prepare("PRAGMA table_info(Meeting)").all().map((c) => c.name);
for (const [name, type] of [["EndTime", "TEXT DEFAULT ''"], ["Author", "TEXT DEFAULT ''"], ["Issues", "TEXT DEFAULT '[]'"],
  ["Risks", "TEXT DEFAULT '[]'"], ["Attachments", "TEXT DEFAULT ''"]]) {
  if (!existingColumns.includes(name)) meetingsDb.exec(`ALTER TABLE Meeting ADD COLUMN ${name} ${type}`);
}

app.use(express.json());

const ACTION_STATUSES = ["미착수", "진행중", "완료", "지연", "보류"];
const text = (value) => (typeof value === "string" ? value.trim() : "");
const list = (value) => (Array.isArray(value) ? value : []);

// 브라우저에서 받은 값을 DB에 넣을 수 있는 형태로 정리합니다. 빈 줄은 버립니다.
function readMeetingBody(body = {}) {
  const raisedItems = (items) => JSON.stringify(list(items)
    .map((i) => ({ code: text(i.code), text: text(i.text), raiser: text(i.raiser), date: text(i.date) }))
    .filter((i) => i.text));
  return {
    title: text(body.title),
    meetingDate: text(body.meetingDate),
    startTime: text(body.startTime),
    endTime: text(body.endTime),
    location: text(body.location),
    category: text(body.category) || "일반",
    attendees: text(body.attendees),
    author: text(body.author),
    agenda: JSON.stringify(list(body.agenda)
      .map((a) => ({ title: text(a.title), discussion: text(a.discussion) }))
      .filter((a) => a.title || a.discussion)),
    issues: raisedItems(body.issues),
    risks: raisedItems(body.risks),
    decisions: text(body.decisions),
    actionItems: JSON.stringify(list(body.actionItems)
      .map((i) => ({ task: text(i.task), owner: text(i.owner), due: text(i.due),
        status: ACTION_STATUSES.includes(i.status) ? i.status : "미착수" }))
      .filter((i) => i.task)),
    attachments: text(body.attachments),
  };
}

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

// DB 한 줄을 화면에서 쓰기 좋은 객체로 바꿉니다.
function toMeeting(row) {
  // 이전 버전은 안건이 일반 글, 논의 내용이 Notes 열에 있었으므로 새 형식으로 바꿔 줍니다.
  let agenda = parseJson(row.Agenda, null);
  if (!Array.isArray(agenda)) agenda = row.Agenda || row.Notes ? [{ title: row.Agenda || "", discussion: row.Notes || "" }] : [];
  const actionItems = list(parseJson(row.ActionItems, [])).map((i) => ({
    task: i.task, owner: i.owner || "", due: i.due || "", status: i.status || (i.done ? "완료" : "미착수"),
  }));
  return {
    id: row.MeetingId, title: row.Title, meetingDate: row.MeetingDate, startTime: row.StartTime, endTime: row.EndTime || "",
    location: row.Location, category: row.Category, attendees: row.Attendees, author: row.Author || "",
    agenda, issues: list(parseJson(row.Issues, [])), risks: list(parseJson(row.Risks, [])),
    decisions: row.Decisions, actionItems, attachments: row.Attachments || "",
    createdAt: row.CreatedAt, updatedAt: row.UpdatedAt,
  };
}

const MEETING_COLUMNS = ["Title", "MeetingDate", "StartTime", "EndTime", "Location", "Category", "Attendees", "Author",
  "Agenda", "Issues", "Risks", "Decisions", "ActionItems", "Attachments"];
const meetingValues = (m) => [m.title, m.meetingDate, m.startTime, m.endTime, m.location, m.category, m.attendees, m.author,
  m.agenda, m.issues, m.risks, m.decisions, m.actionItems, m.attachments];

// 회의록 관리(목록) 화면
app.get("/meetings", (request, response) => {
  response.sendFile(path.join(__dirname, "meetings.html"));
});

// 회의록 작성·보기 화면 (관리 화면에서 팝업으로 열고, 단독으로도 열 수 있습니다)
//   /meetings/form          → 새 회의록 작성
//   /meetings/form?id=3     → 3번 회의록 보기 (mode=edit 이면 바로 수정)
app.get("/meetings/form", (request, response) => {
  response.sendFile(path.join(__dirname, "meeting-form.html"));
});

// 회의록 관리2: 카드·캘린더로 보는 관리 화면과, 옆 패널에서 여는 문서형 작성 화면
// (같은 meetings.db 의 회의록을 다른 모양으로 보여 줍니다)
//   /meetings2                 → 관리 화면
//   /meetings2/note?id=3       → 3번 회의록 문서 (id 가 없으면 새로 작성, date=YYYY-MM-DD 로 날짜 지정)
app.get("/meetings2", (request, response) => {
  response.sendFile(path.join(__dirname, "meetings2.html"));
});
app.get("/meetings2/note", (request, response) => {
  response.sendFile(path.join(__dirname, "meeting-note.html"));
});

// 회의록 한 건 조회
app.get("/api/meetings/:id", (request, response) => {
  const row = meetingsDb.prepare("SELECT * FROM Meeting WHERE MeetingId = ?").get(Number(request.params.id));
  if (!row) return response.status(404).json({ error: "회의록을 찾을 수 없습니다." });
  response.json(toMeeting(row));
});

// 목록 조회 (최근 회의가 위로)
app.get("/api/meetings", (request, response) => {
  const rows = meetingsDb.prepare("SELECT * FROM Meeting ORDER BY MeetingDate DESC, StartTime DESC, MeetingId DESC").all();
  response.json(rows.map(toMeeting));
});

// 새 회의록 저장
app.post("/api/meetings", (request, response) => {
  const m = readMeetingBody(request.body);
  if (!m.title || !m.meetingDate) return response.status(400).json({ error: "회의명과 날짜는 꼭 입력해야 합니다." });
  const result = meetingsDb.prepare(`
    INSERT INTO Meeting (${MEETING_COLUMNS.join(", ")}) VALUES (${MEETING_COLUMNS.map(() => "?").join(", ")})
  `).run(...meetingValues(m));
  const row = meetingsDb.prepare("SELECT * FROM Meeting WHERE MeetingId = ?").get(Number(result.lastInsertRowid));
  response.status(201).json(toMeeting(row));
});

// 회의록 수정
app.put("/api/meetings/:id", (request, response) => {
  const m = readMeetingBody(request.body);
  if (!m.title || !m.meetingDate) return response.status(400).json({ error: "회의명과 날짜는 꼭 입력해야 합니다." });
  const result = meetingsDb.prepare(`
    UPDATE Meeting SET ${MEETING_COLUMNS.map((c) => `${c} = ?`).join(", ")}, UpdatedAt = datetime('now','localtime')
    WHERE MeetingId = ?
  `).run(...meetingValues(m), Number(request.params.id));
  if (result.changes === 0) return response.status(404).json({ error: "회의록을 찾을 수 없습니다." });
  response.json(toMeeting(meetingsDb.prepare("SELECT * FROM Meeting WHERE MeetingId = ?").get(Number(request.params.id))));
});

// 회의록 삭제
app.delete("/api/meetings/:id", (request, response) => {
  const result = meetingsDb.prepare("DELETE FROM Meeting WHERE MeetingId = ?").run(Number(request.params.id));
  if (result.changes === 0) return response.status(404).json({ error: "회의록을 찾을 수 없습니다." });
  response.status(204).end();
});

app.listen(port, () => {
  console.log(`프로그램 실행 중: http://localhost:${port}`);
  console.log(`SQLite DB: ${databasePath}`);
  console.log(`회의록 화면: http://localhost:${port}/meetings  (DB: ${meetingsDbPath})`);
});

function closeDatabase() {
  if (database && database.open) database.close();
  if (meetingsDb && meetingsDb.open) meetingsDb.close();
}

process.on("SIGINT", closeDatabase);
process.on("SIGTERM", closeDatabase);

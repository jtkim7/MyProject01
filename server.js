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

app.listen(port, () => {
  console.log(`프로그램 실행 중: http://localhost:${port}`);
  console.log(`SQLite DB: ${databasePath}`);
});

function closeDatabase() {
  if (database && database.open) database.close();
}

process.on("SIGINT", closeDatabase);
process.on("SIGTERM", closeDatabase);

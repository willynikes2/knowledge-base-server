// cdc-search: the catalog's own SQLite file. Catalog data only (titles of an On Demand library); it never shares
// storage with the notes KB, and nothing here imports db.js or paths.js.
import Database from 'better-sqlite3';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS catalog_titles (
  id INTEGER PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  tmdb_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  decade INTEGER,
  release_date TEXT,
  trending INTEGER NOT NULL DEFAULT 0,
  popularity REAL NOT NULL DEFAULT 0,
  overview TEXT NOT NULL DEFAULT '',
  genres TEXT NOT NULL DEFAULT '',
  cast_names TEXT NOT NULL DEFAULT '',
  text_hash TEXT NOT NULL,
  generation TEXT NOT NULL,
  UNIQUE (media_type, tmdb_id)
);
CREATE INDEX IF NOT EXISTS ix_catalog_titles_scope ON catalog_titles (media_type, decade);
CREATE TABLE IF NOT EXISTS catalog_title_services (
  service_id INTEGER NOT NULL, title_id INTEGER NOT NULL, PRIMARY KEY (service_id, title_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS catalog_title_genres (
  genre_id INTEGER NOT NULL, title_id INTEGER NOT NULL, PRIMARY KEY (genre_id, title_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS catalog_vectors (title_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS catalog_fts USING fts5(
  title, overview, genres, cast_names, content='catalog_titles', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS catalog_titles_ai AFTER INSERT ON catalog_titles BEGIN
  INSERT INTO catalog_fts (rowid, title, overview, genres, cast_names)
  VALUES (new.id, new.title, new.overview, new.genres, new.cast_names);
END;
CREATE TRIGGER IF NOT EXISTS catalog_titles_ad AFTER DELETE ON catalog_titles BEGIN
  INSERT INTO catalog_fts (catalog_fts, rowid, title, overview, genres, cast_names)
  VALUES ('delete', old.id, old.title, old.overview, old.genres, old.cast_names);
  DELETE FROM catalog_title_services WHERE title_id = old.id;
  DELETE FROM catalog_title_genres WHERE title_id = old.id;
  DELETE FROM catalog_vectors WHERE title_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS catalog_titles_au AFTER UPDATE OF title, overview, genres, cast_names ON catalog_titles BEGIN
  INSERT INTO catalog_fts (catalog_fts, rowid, title, overview, genres, cast_names)
  VALUES ('delete', old.id, old.title, old.overview, old.genres, old.cast_names);
  INSERT INTO catalog_fts (rowid, title, overview, genres, cast_names)
  VALUES (new.id, new.title, new.overview, new.genres, new.cast_names);
END;
`;

/** Open (and create) the catalog database at `path`. The caller passes the path; there is no default. */
export function openCatalog(path) {
  if (typeof path !== 'string' || !path) throw new Error('catalog database path required');
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM catalog_meta WHERE key = ?').get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO catalog_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

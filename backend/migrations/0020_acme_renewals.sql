CREATE TABLE acme_renewals (
  domain         TEXT    PRIMARY KEY,
  email          TEXT    NOT NULL,
  directory_url  TEXT    NOT NULL,
  cert_id        INTEGER NOT NULL,
  state          TEXT    NOT NULL DEFAULT 'ok',
  message        TEXT    NOT NULL DEFAULT '',
  attempts       INTEGER NOT NULL DEFAULT 0,
  retry_at       INTEGER,
  updated_at     INTEGER NOT NULL
);

from __future__ import annotations

import asyncio
import hashlib
import hmac
import io
import json
import os
import secrets
import sqlite3
import threading
import time
from datetime import date, datetime, timedelta, timezone
from email import policy
from email.parser import BytesParser
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlencode, urlparse
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from concurrent.futures import ThreadPoolExecutor, as_completed
from uuid import NAMESPACE_URL, uuid5

from cryptography.fernet import Fernet, InvalidToken
from fastapi import FastAPI, Request
from starlette.responses import Response
from vercel.headers import set_headers as set_vercel_headers

ROOT = Path(__file__).resolve().parent


def load_local_environment() -> None:
    """Load ignored local secrets for the standalone Python server."""
    env_path = ROOT / ".env"
    try:
        entries = env_path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for entry in entries:
        line = entry.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip()
        if key.startswith("ILLYRICOM_") and key not in os.environ:
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '\"'):
                value = value[1:-1]
            os.environ[key] = value


load_local_environment()


def initial_worker_password(number: int) -> str:
    prefix = os.environ.get("ILLYRICOM_WORKER_PASSWORD_PREFIX", "").strip()
    return f"{prefix}{number}" if prefix else ""


DATA = ROOT / "data"
DB_PATH = DATA / "illyricom.sqlite3"
ATTACHMENTS_PATH = DATA / "attachments"
ATTACHMENT_KEY_PATH = DATA / ".attachment.key"
IS_VERCEL = os.environ.get("VERCEL") == "1"
MAX_ATTACHMENT_SIZE = (4 if IS_VERCEL else 10) * 1024 * 1024
GRAPH_API = "https://graph.microsoft.com/v1.0"
GRAPH_TOKEN_TIMEOUT = 15
GRAPH_EVENT_TIMEOUT = 15
HOST = os.environ.get("ILLYRICOM_HOST", "0.0.0.0")
PORT = int(os.environ.get("ILLYRICOM_PORT", "8000"))
SESSION_TTL = 60 * 60 * 12
COOKIE_SECURE = os.environ.get("ILLYRICOM_SECURE_COOKIE", "1" if IS_VERCEL else "0") == "1"
PUBLIC_ORIGIN = os.environ.get("ILLYRICOM_PUBLIC_ORIGIN", "")
ADMINS = [("arditi", "Arditi"), ("orgesa", "Orgesa"), ("altrim", "Altrim"), ("hajdin", "Hajdin")]
WORKERS = [
    ("e01", "dorian", "Dorian Krasniqi"), ("e02", "triumf", "Triumf Kurti"), ("e03", "dion", "Dion Bogaj"),
    ("e04", "adhurim", "Adhurim Gashi"), ("e05", "fion", "Fion Islami"), ("e06", "rinor", "Rinor Halili"),
    ("e07", "orgesa-e07", "Orgesa Berisha"), ("e08", "rinesa", "Rinesa Ibishi"),
    ("e09", "hamdi", "Hamdi Rexha"), ("e10", "ernis", "Ernis Kasumi"),
    ("e11", "hajdin-e11", "Hajdin Veliqi"), ("e12", "altrim-e12", "Altrim Havolli"),
    ("e13", "ardit-kuci", "Ardit Kuci"),
]
INITIAL_LEAVE_BALANCES_2026 = {
    "altrim-e12": 11, "hajdin-e11": 11, "hamdi": 6, "ernis": 11, "rinesa": 7, "fion": 7,
    "adhurim": 7, "orgesa-e07": 5, "dion": 7, "dorian": 7, "rinor": 5, "triumf": 6, "ardit-kuci": 0,
}
PBKDF2_ROUNDS = 310_000
ATTACHMENT_TYPES = {
    ".pdf": ("application/pdf", lambda data: data.startswith(b"%PDF-")),
    ".png": ("image/png", lambda data: data.startswith(b"\x89PNG\r\n\x1a\n")),
    ".jpg": ("image/jpeg", lambda data: data.startswith(b"\xff\xd8\xff")),
    ".jpeg": ("image/jpeg", lambda data: data.startswith(b"\xff\xd8\xff")),
}


def attachment_cipher() -> Fernet | None:
    configured_key = os.environ.get("ILLYRICOM_ATTACHMENT_KEY", "").strip()
    if configured_key:
        return Fernet(configured_key.encode("ascii"))
    if IS_VERCEL:
        return None
    DATA.mkdir(exist_ok=True)
    if ATTACHMENT_KEY_PATH.exists():
        key = ATTACHMENT_KEY_PATH.read_bytes().strip()
    else:
        key = Fernet.generate_key()
        try:
            with ATTACHMENT_KEY_PATH.open("xb") as key_file:
                key_file.write(key)
            try:
                ATTACHMENT_KEY_PATH.chmod(0o600)
            except OSError:
                pass
        except FileExistsError:
            key = ATTACHMENT_KEY_PATH.read_bytes().strip()
    return Fernet(key)


ATTACHMENT_CIPHER: Fernet | None = None


class HybridRow(dict):
    """A row that works with both SQLite's name and index lookups."""

    def __getitem__(self, key):
        if isinstance(key, int):
            return tuple(self.values())[key]
        return super().__getitem__(key)


class PostgresCursor:
    def __init__(self, cursor):
        self.cursor = cursor

    @property
    def rowcount(self):
        return self.cursor.rowcount

    def _row(self, row):
        if row is None:
            return None
        names = [column.name if hasattr(column, "name") else column[0]
                 for column in self.cursor.description]
        return HybridRow(zip(names, row))

    def fetchone(self):
        return self._row(self.cursor.fetchone())

    def fetchall(self):
        return [self._row(row) for row in self.cursor.fetchall()]


class PostgresConnection:
    """Small adapter so the existing parameterized SQL also works on Neon/Postgres."""

    def __init__(self, connection):
        self.connection = connection
        self.depth = 0

    def execute(self, sql: str, params=()):
        statement = sql.strip()
        if statement.upper() == "BEGIN IMMEDIATE":
            statement = "BEGIN"
        return PostgresCursor(self.connection.execute(statement.replace("?", "%s"), params))

    def executescript(self, sql: str):
        for statement in sql.split(";"):
            if statement.strip():
                self.execute(statement)

    def __enter__(self):
        self.depth += 1
        return self

    def __exit__(self, exc_type, exc, tb):
        self.depth -= 1
        if exc_type is not None:
            self.connection.rollback()
        if self.depth == 0:
            try:
                if exc_type is None:
                    self.connection.commit()
                else:
                    self.connection.rollback()
            finally:
                self.connection.close()
        return False

    def rollback(self):
        self.connection.rollback()


def connect():
    database_url = (os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL") or "").strip()
    if database_url:
        import psycopg
        from psycopg.rows import tuple_row

        return PostgresConnection(psycopg.connect(database_url, connect_timeout=8, row_factory=tuple_row))
    if IS_VERCEL:
        raise RuntimeError("DATABASE_URL nuk është konfiguruar.")
    con = sqlite3.connect(DB_PATH, timeout=15)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    return con


_RUNTIME_READY = False
_RUNTIME_LOCK = threading.Lock()


def ensure_runtime() -> None:
    global _RUNTIME_READY, ATTACHMENT_CIPHER
    if not IS_VERCEL or _RUNTIME_READY:
        return
    with _RUNTIME_LOCK:
        if _RUNTIME_READY:
            return
        if not (os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL")):
            raise RuntimeError("DATABASE_URL nuk është konfiguruar në Vercel.")
        if not os.environ.get("BLOB_STORE_ID"):
            raise RuntimeError("Lidhe një Vercel Blob privat me projektin.")
        ATTACHMENT_CIPHER = attachment_cipher()
        if not ATTACHMENT_CIPHER:
            raise RuntimeError("ILLYRICOM_ATTACHMENT_KEY mungon në Vercel.")
        init_db()
        _RUNTIME_READY = True


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def leave_days_by_year(start: str, end: str, half_day_period: str | None = None) -> dict[int, dict[str, float]]:
    result: dict[int, dict[str, float]] = {}
    current, last = date.fromisoformat(start), date.fromisoformat(end)
    while current <= last:
        if current.weekday() < 5:
            amount = 0.5 if half_day_period and start == end else 1.0
            row = result.setdefault(current.year, {"days": 0.0, "carryoverEligibleDays": 0.0})
            row["days"] += amount
            if current < date(current.year, 6, 30) or current == date(current.year, 6, 30):
                row["carryoverEligibleDays"] += amount
        current += timedelta(days=1)
    return result


def ensure_leave_balance(con, user_id: str, year: int):
    row = con.execute("SELECT * FROM leave_balances WHERE user_id=? AND year=?", (user_id, year)).fetchone()
    if row:
        return row
    carryover = 0.0
    if year > 2026:
        previous = ensure_leave_balance(con, user_id, year - 1)
        carryover = max(0.0, float(previous["remaining_days"] or 0))
    expires = f"{year}-06-30" if year > 2026 else None
    con.execute("INSERT INTO leave_balances(user_id,year,remaining_days,carryover_days,carryover_expires_on,updated_at) VALUES(?,?,0,?,?,?) ON CONFLICT(user_id,year) DO NOTHING",
                (user_id, year, carryover, expires, now()))
    return con.execute("SELECT * FROM leave_balances WHERE user_id=? AND year=?", (user_id, year)).fetchone()


def seed_employee_balances(con) -> None:
    stamp = now()
    for user in con.execute("SELECT id,username FROM users WHERE role='employee'").fetchall():
        amount = INITIAL_LEAVE_BALANCES_2026.get(user["username"], 0)
        con.execute("INSERT INTO leave_balances(user_id,year,remaining_days,updated_at) VALUES(?,2026,?,?) ON CONFLICT(user_id,year) DO NOTHING",
                    (user["id"], amount, stamp))


def take_leave_balance_days(con, user_id: str, year: int, days: float, eligible_days: float = 0.0) -> tuple[float, float]:
    if days <= 0:
        return 0.0, 0.0
    row = ensure_leave_balance(con, user_id, year)
    can_use_carryover = bool(row["carryover_expires_on"] and date.today().isoformat() <= row["carryover_expires_on"])
    carryover_used = min(max(0.0, float(row["carryover_days"] or 0)), min(days, eligible_days)) if can_use_carryover else 0.0
    regular_used = days - carryover_used
    con.execute("UPDATE leave_balances SET remaining_days=remaining_days-?,carryover_days=carryover_days-?,updated_at=? WHERE user_id=? AND year=?",
                (regular_used, carryover_used, now(), user_id, year))
    return regular_used, carryover_used


def record_leave_balance_usage(con, request_row) -> None:
    owner = con.execute("SELECT role FROM users WHERE id=?", (request_row["user_id"],)).fetchone()
    if not owner or owner["role"] != "employee":
        return
    by_year = leave_days_by_year(request_row["start_date"], request_row["end_date"], request_row["half_day_period"])
    for year, usage in by_year.items():
        regular, carryover = take_leave_balance_days(con, request_row["user_id"], year, usage["days"], usage["carryoverEligibleDays"])
        if regular or carryover:
            con.execute("INSERT INTO leave_balance_deductions(request_id,year,remaining_days,carryover_days) VALUES(?,?,?,?) ON CONFLICT(request_id,year) DO UPDATE SET remaining_days=excluded.remaining_days,carryover_days=excluded.carryover_days",
                        (request_row["id"], year, regular, carryover))


def make_hash(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ROUNDS)
    return f"pbkdf2_sha256${PBKDF2_ROUNDS}${salt.hex()}${digest.hex()}"


def verify_hash(password: str, encoded: str) -> bool:
    try:
        algo, rounds, salt_hex, expected = encoded.split("$")
        if algo != "pbkdf2_sha256":
            return False
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(rounds)).hex()
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def store_attachment(storage_name: str, encrypted_data: bytes) -> None:
    if IS_VERCEL:
        from vercel.blob import sync as blob
        blob.put_blob(storage_name, encrypted_data, access="private", content_type="application/octet-stream",
                      cache_control_max_age=60)
        return
    stored_path = ATTACHMENTS_PATH / storage_name
    stored_path.parent.mkdir(parents=True, exist_ok=True)
    stored_path.write_bytes(encrypted_data)


def read_attachment(storage_name: str) -> bytes:
    if IS_VERCEL:
        from vercel.blob import sync as blob
        return blob.get_blob(storage_name, access="private").body
    return (ATTACHMENTS_PATH / storage_name).read_bytes()


def delete_attachment(storage_name: str) -> None:
    if IS_VERCEL:
        from vercel.blob import sync as blob
        blob.delete_blob(storage_name)
        return
    (ATTACHMENTS_PATH / storage_name).unlink(missing_ok=True)


def init_db() -> None:
    if os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL"):
        with connect() as con:
            con.executescript("""
            CREATE TABLE IF NOT EXISTS users (
              id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
              role TEXT NOT NULL CHECK(role IN ('admin','employee')), password_hash TEXT NOT NULL,
              active SMALLINT NOT NULL DEFAULT 1, must_change_password SMALLINT NOT NULL DEFAULT 0, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
              token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              expires_at BIGINT NOT NULL, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS leave_requests (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), type TEXT NOT NULL,
              start_date TEXT NOT NULL, end_date TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL CHECK(status IN ('pending','approved','declined')),
              created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT REFERENCES users(id), admin_comment TEXT NOT NULL DEFAULT '',
              half_day_period TEXT
            );
            CREATE TABLE IF NOT EXISTS audit_log (
              id BIGSERIAL PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES users(id),
              action TEXT NOT NULL, target TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
              request_id TEXT REFERENCES leave_requests(id), detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_requests_user ON leave_requests(user_id, start_date);
            CREATE INDEX IF NOT EXISTS idx_requests_status ON leave_requests(status, created_at);
            CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);
            CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
            CREATE TABLE IF NOT EXISTS attachments (
              id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES leave_requests(id) ON DELETE CASCADE,
              uploader_id TEXT NOT NULL REFERENCES users(id), original_name TEXT NOT NULL,
              content_type TEXT NOT NULL, size BIGINT NOT NULL, storage_name TEXT NOT NULL UNIQUE,
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS teams_calendar_sync (
              request_id TEXT NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
              mailbox TEXT NOT NULL, event_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('synced','failed')),
              error_code TEXT NOT NULL DEFAULT '', transaction_id TEXT NOT NULL, updated_at TEXT NOT NULL,
              PRIMARY KEY(request_id, mailbox)
            );
            ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password SMALLINT NOT NULL DEFAULT 0;
            ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS half_day_period TEXT;
            CREATE TABLE IF NOT EXISTS leave_balances (
              user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              year INTEGER NOT NULL CHECK(year BETWEEN 2000 AND 2200),
              remaining_days NUMERIC(7,2) NOT NULL DEFAULT 0,
              carryover_days NUMERIC(7,2) NOT NULL DEFAULT 0,
              carryover_expires_on TEXT,
              updated_at TEXT NOT NULL,
              updated_by TEXT REFERENCES users(id),
              PRIMARY KEY(user_id,year)
            );
            CREATE TABLE IF NOT EXISTS leave_balance_deductions (
              request_id TEXT NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
              year INTEGER NOT NULL CHECK(year BETWEEN 2000 AND 2200),
              remaining_days NUMERIC(7,2) NOT NULL DEFAULT 0,
              carryover_days NUMERIC(7,2) NOT NULL DEFAULT 0,
              PRIMARY KEY(request_id,year)
            );
            """)
            seed_employee_balances(con)
        return
    DATA.mkdir(exist_ok=True)
    with connect() as con:
        con.execute("PRAGMA journal_mode = WAL")
        con.executescript("""
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('admin','employee')), password_hash TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1, must_change_password INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS leave_requests (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), type TEXT NOT NULL,
          start_date TEXT NOT NULL, end_date TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL CHECK(status IN ('pending','approved','declined')),
          created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT REFERENCES users(id), admin_comment TEXT NOT NULL DEFAULT '',
          half_day_period TEXT
        );
        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL REFERENCES users(id),
          action TEXT NOT NULL, target TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
          request_id TEXT REFERENCES leave_requests(id), detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_requests_user ON leave_requests(user_id, start_date);
        CREATE INDEX IF NOT EXISTS idx_requests_status ON leave_requests(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);
        CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
        CREATE TABLE IF NOT EXISTS attachments (
          id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES leave_requests(id) ON DELETE CASCADE,
          uploader_id TEXT NOT NULL REFERENCES users(id), original_name TEXT NOT NULL,
          content_type TEXT NOT NULL, size INTEGER NOT NULL, storage_name TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS teams_calendar_sync (
          request_id TEXT NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
          mailbox TEXT NOT NULL, event_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('synced','failed')),
          error_code TEXT NOT NULL DEFAULT '', transaction_id TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY(request_id, mailbox)
        );
        CREATE TABLE IF NOT EXISTS leave_balances (
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          year INTEGER NOT NULL CHECK(year BETWEEN 2000 AND 2200),
          remaining_days NUMERIC(7,2) NOT NULL DEFAULT 0,
          carryover_days NUMERIC(7,2) NOT NULL DEFAULT 0,
          carryover_expires_on TEXT,
          updated_at TEXT NOT NULL,
          updated_by TEXT REFERENCES users(id),
          PRIMARY KEY(user_id,year)
        );
        CREATE TABLE IF NOT EXISTS leave_balance_deductions (
          request_id TEXT NOT NULL REFERENCES leave_requests(id) ON DELETE CASCADE,
          year INTEGER NOT NULL CHECK(year BETWEEN 2000 AND 2200),
          remaining_days NUMERIC(7,2) NOT NULL DEFAULT 0,
          carryover_days NUMERIC(7,2) NOT NULL DEFAULT 0,
          PRIMARY KEY(request_id,year)
        );
        """)
        columns = {row[1] for row in con.execute("PRAGMA table_info(users)")}
        if "must_change_password" not in columns:
            con.execute("ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0")
        leave_columns = {row[1] for row in con.execute("PRAGMA table_info(leave_requests)")}
        if "half_day_period" not in leave_columns:
            con.execute("ALTER TABLE leave_requests ADD COLUMN half_day_period TEXT")
        seed_employee_balances(con)


def user_dict(row: sqlite3.Row) -> dict:
    return {"id": row["id"], "username": row["username"], "name": row["display_name"], "role": row["role"],
            "active": bool(row["active"]), "mustChangePassword": bool(row["must_change_password"])}


def request_dict(row: sqlite3.Row) -> dict:
    attachment = None
    if row["attachment_id"]:
        attachment = {"id": row["attachment_id"], "name": row["attachment_name"],
                      "size": row["attachment_size"], "createdAt": row["attachment_created_at"]}
    return {
        "id": row["id"], "userId": row["user_id"], "type": row["type"], "start": row["start_date"],
        "end": row["end_date"], "note": row["note"], "status": row["status"],
        "createdAt": row["created_at"], "createdBy": row["created_by"],
        "decidedAt": row["decided_at"], "decidedBy": row["decided_by_name"], "adminComment": row["admin_comment"],
        "halfDayPeriod": row["half_day_period"],
        "attachment": attachment,
        "teamsSynced": row["teams_synced"], "teamsTotal": row["teams_total"], "teamsFailed": row["teams_failed"],
    }


def audit_dict(row: sqlite3.Row) -> dict:
    return {"id": str(row["id"]), "actor": row["actor"], "action": row["action"], "target": row["target"],
            "userId": row["user_id"], "requestId": row["request_id"], "detail": row["detail"], "at": row["at"]}


def teams_config() -> dict | None:
    tenant = os.environ.get("ILLYRICOM_GRAPH_TENANT_ID", "").strip()
    client_id = os.environ.get("ILLYRICOM_GRAPH_CLIENT_ID", "").strip()
    client_secret = os.environ.get("ILLYRICOM_GRAPH_CLIENT_SECRET", "").strip()
    mailboxes = [value.strip().lower() for value in os.environ.get("ILLYRICOM_TEAMS_ADMIN_EMAILS", "").split(",") if value.strip()]
    if not tenant or not client_id or not client_secret or len(mailboxes) != 4 or len(set(mailboxes)) != 4:
        return None
    if any("@" not in mailbox for mailbox in mailboxes):
        return None
    return {"tenant": tenant, "clientId": client_id, "clientSecret": client_secret,
            "mailboxes": mailboxes,
            "timeZone": os.environ.get("ILLYRICOM_TEAMS_TIME_ZONE", "Central European Standard Time").strip()}


def graph_token(config: dict) -> str:
    url = f"https://login.microsoftonline.com/{quote(config['tenant'], safe='')}/oauth2/v2.0/token"
    body = urlencode({"client_id": config["clientId"], "client_secret": config["clientSecret"],
                      "scope": "https://graph.microsoft.com/.default", "grant_type": "client_credentials"}).encode()
    request = Request(url, data=body, headers={"Content-Type": "application/x-www-form-urlencoded"}, method="POST")
    try:
        with urlopen(request, timeout=GRAPH_TOKEN_TIMEOUT) as response:
            result = json.loads(response.read().decode("utf-8"))
        token = result.get("access_token")
        if not token:
            raise ValueError("token_missing")
        return token
    except HTTPError as exc:
        raise ValueError(f"token_http_{exc.code}") from None
    except (URLError, TimeoutError):
        raise ValueError("token_network_error") from None
    except (json.JSONDecodeError, UnicodeError):
        raise ValueError("token_invalid_response") from None


def create_teams_event(mailbox: str, request_info: dict, token: str, time_zone: str) -> tuple[str, str]:
    first_day = datetime.strptime(request_info["start"], "%Y-%m-%d").date()
    last_day = datetime.strptime(request_info["end"], "%Y-%m-%d").date()
    end_exclusive = last_day + timedelta(days=1)
    transaction_id = str(uuid5(NAMESPACE_URL, f"illyricom-leave:{request_info['id']}:{mailbox}"))
    payload = {
        "subject": f"{request_info['name']} — Pushim",
        "body": {"contentType": "text", "content": "Pushim i miratuar në ILLYRICOM."},
        "start": {"dateTime": f"{first_day.isoformat()}T00:00:00", "timeZone": time_zone},
        "end": {"dateTime": f"{end_exclusive.isoformat()}T00:00:00", "timeZone": time_zone},
        "isAllDay": True,
        "showAs": "free",
        "isReminderOn": False,
        "transactionId": transaction_id,
    }
    url = f"{GRAPH_API}/users/{quote(mailbox, safe='@.-_')}/events"
    request = Request(url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                      headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"}, method="POST")
    try:
        with urlopen(request, timeout=GRAPH_EVENT_TIMEOUT) as response:
            result = json.loads(response.read().decode("utf-8"))
        event_id = result.get("id")
        if not event_id:
            return "", "event_invalid_response"
        return event_id, ""
    except HTTPError as exc:
        return "", f"event_http_{exc.code}"
    except (URLError, TimeoutError):
        return "", "event_network_error"
    except (json.JSONDecodeError, UnicodeError):
        return "", "event_invalid_response"


def sync_teams_calendar(request_id: str, actor_id: str) -> dict:
    config = teams_config()
    if not config:
        return {"configured": False, "synced": 0, "total": 0, "failed": 0}
    with connect() as con:
        req = con.execute("""SELECT r.*, u.display_name FROM leave_requests r
            JOIN users u ON u.id=r.user_id WHERE r.id=? AND r.status='approved'""", (request_id,)).fetchone()
        if not req:
            return {"configured": True, "synced": 0, "total": 0, "failed": 0}
        if req["end_date"] < datetime.now().date().isoformat():
            return {"configured": True, "synced": 0, "total": 0, "failed": 0, "expired": True}
        existing = {row["mailbox"]: row for row in con.execute(
            "SELECT * FROM teams_calendar_sync WHERE request_id=?", (request_id,)).fetchall()}
    mailboxes = config["mailboxes"]
    targets = [mailbox for mailbox in mailboxes
               if not existing.get(mailbox) or existing[mailbox]["status"] != "synced"]
    if targets:
        request_info = {"id": request_id, "name": req["display_name"], "start": req["start_date"], "end": req["end_date"]}
        try:
            token = graph_token(config)
            with ThreadPoolExecutor(max_workers=4) as pool:
                futures = {pool.submit(create_teams_event, mailbox, request_info, token, config["timeZone"]): mailbox
                           for mailbox in targets}
                results = {futures[future]: future.result() for future in as_completed(futures)}
        except ValueError as exc:
            results = {mailbox: ("", str(exc)) for mailbox in targets}
        stamp = now()
        with connect() as con:
            with con:
                for mailbox in targets:
                    event_id, error_code = results[mailbox]
                    transaction_id = str(uuid5(NAMESPACE_URL, f"illyricom-leave:{request_id}:{mailbox}"))
                    con.execute("""INSERT INTO teams_calendar_sync(request_id,mailbox,event_id,status,error_code,transaction_id,updated_at)
                        VALUES(?,?,?,?,?,?,?) ON CONFLICT(request_id,mailbox) DO UPDATE SET
                        event_id=excluded.event_id,status=excluded.status,error_code=excluded.error_code,
                        transaction_id=excluded.transaction_id,updated_at=excluded.updated_at""",
                        (request_id, mailbox, event_id, "synced" if event_id else "failed", error_code, transaction_id, stamp))
                total = con.execute("SELECT COUNT(*) FROM teams_calendar_sync WHERE request_id=?", (request_id,)).fetchone()[0]
                synced = con.execute("SELECT COUNT(*) FROM teams_calendar_sync WHERE request_id=? AND status='synced'", (request_id,)).fetchone()[0]
                owner_id = req["user_id"]
                con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,request_id,detail,at) VALUES(?,?,?,?,?,?,?)",
                            (actor_id, "sinkronizoi", "kalendarët e Teams", owner_id, request_id,
                             f"Pushimi u shtua në {synced} nga {total} kalendarë.", stamp))
    else:
        with connect() as con:
            total = con.execute("SELECT COUNT(*) FROM teams_calendar_sync WHERE request_id=?", (request_id,)).fetchone()[0]
            synced = con.execute("SELECT COUNT(*) FROM teams_calendar_sync WHERE request_id=? AND status='synced'", (request_id,)).fetchone()[0]
    return {"configured": True, "synced": synced, "total": len(mailboxes), "failed": len(mailboxes) - synced}


class AppHandler(BaseHTTPRequestHandler):
    server_version = "ILLYRICOM/1.0"

    def log_message(self, fmt: str, *args) -> None:
        print(f"[{self.log_date_time_string()}] {self.address_string()} {fmt % args}")

    def json(self, code: int, value: dict, headers: dict | None = None) -> None:
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if headers:
            for key, val in headers.items():
                self.send_header(key, val)
        self.end_headers()
        self.wfile.write(body)

    def fail(self, code: int, message: str) -> None:
        self.json(code, {"error": message})

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length > 1_000_000:
            raise ValueError("Kërkesa është tepër e madhe.")
        data = json.loads(self.rfile.read(length) or b"{}")
        if not isinstance(data, dict):
            raise ValueError("Formati i kërkesës nuk është i vlefshëm.")
        return data

    def send_file(self, name: str) -> None:
        path = ROOT / name
        if not path.is_file() or path.parent != ROOT:
            self.send_error(404)
            return
        content_type = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png"}.get(path.suffix, "application/octet-stream")
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.end_headers()
        self.wfile.write(body)

    def cookie_value(self, key: str) -> str | None:
        cookies = SimpleCookie()
        try:
            cookies.load(self.headers.get("Cookie", ""))
            return cookies[key].value if key in cookies else None
        except Exception:
            return None

    def current_user(self) -> sqlite3.Row | None:
        token = self.cookie_value("illyricom_session")
        if not token:
            return None
        with connect() as con:
            return con.execute("""SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
                WHERE s.token_hash=? AND s.expires_at>? AND u.active=1""",
                (hashlib.sha256(token.encode()).hexdigest(), int(time.time()))).fetchone()

    def require_user(self, roles: tuple[str, ...] | None = None, allow_password_change: bool = False) -> sqlite3.Row | None:
        current = self.current_user()
        if not current:
            self.fail(401, "Hyr përsëri për të vazhduar.")
            return None
        if roles and current["role"] not in roles:
            self.fail(403, "Nuk ke leje për këtë veprim.")
            return None
        if current["must_change_password"] and not allow_password_change:
            self.fail(428, "Ndërro fjalëkalimin para se të vazhdosh.")
            return None
        return current

    def check_origin(self) -> bool:
        origin = self.headers.get("Origin")
        if not origin:
            return True
        scheme = self.headers.get("X-Forwarded-Proto", "https" if IS_VERCEL else "http").split(",", 1)[0].strip()
        expected = f"{scheme}://{self.headers.get('Host', '')}"
        if origin == expected or (PUBLIC_ORIGIN and origin == PUBLIC_ORIGIN):
            return True
        self.fail(403, "Origjina e kërkesës nuk lejohet.")
        return False

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path.startswith("/api/attachments/"):
            self.download_attachment(path.rsplit("/", 1)[-1]); return
        if path in ("/", "/index.html", "/login"):
            self.send_file("index.html")
            return
        if path == "/setup.html":
            with connect() as con:
                has_users = con.execute("SELECT EXISTS(SELECT 1 FROM users)").fetchone()[0]
            if has_users:
                self.send_response(303); self.send_header("Location", "/"); self.end_headers(); return
            self.send_file("setup.html"); return
        if path == "/change-password.html":
            u = self.current_user()
            if not u:
                self.send_response(303); self.send_header("Location", "/"); self.end_headers(); return
            self.send_file("change-password.html"); return
        if path == "/admin.html":
            u = self.current_user()
            if not u:
                self.send_response(303); self.send_header("Location", "/"); self.end_headers(); return
            if u["role"] != "admin":
                self.send_response(303); self.send_header("Location", "/worker.html"); self.end_headers(); return
            if u["must_change_password"]:
                self.send_response(303); self.send_header("Location", "/change-password.html"); self.end_headers(); return
            self.send_file("admin.html"); return
        if path == "/worker.html":
            u = self.current_user()
            if not u:
                self.send_response(303); self.send_header("Location", "/"); self.end_headers(); return
            if u["role"] != "employee":
                self.send_response(303); self.send_header("Location", "/admin.html"); self.end_headers(); return
            if u["must_change_password"]:
                self.send_response(303); self.send_header("Location", "/change-password.html"); self.end_headers(); return
            self.send_file("worker.html"); return
        if path in ("/app.js", "/styles.css", "/i18n.js", "/illyricom-logo.png"):
            self.send_file(path.lstrip("/")); return
        if path == "/api/status":
            with connect() as con:
                exists = bool(con.execute("SELECT EXISTS(SELECT 1 FROM users)").fetchone()[0])
            self.json(200, {"setupRequired": not exists, "setupTokenRequired": IS_VERCEL,
                            "maxAttachmentSize": MAX_ATTACHMENT_SIZE,
                            "maxAttachmentMb": MAX_ATTACHMENT_SIZE // (1024 * 1024)}); return
        if path == "/api/me":
            u = self.current_user()
            if not u:
                self.fail(401, "Nuk je i kyçur."); return
            self.json(200, {"user": user_dict(u)}); return
        if path == "/api/snapshot":
            u = self.require_user()
            if not u: return
            with connect() as con:
                where = "" if u["role"] == "admin" else "WHERE r.user_id=?"
                params = () if u["role"] == "admin" else (u["id"],)
                requests = con.execute(f"""SELECT r.*, owner.display_name AS created_by, decider.display_name AS decided_by_name,
                    a.id AS attachment_id, a.original_name AS attachment_name, a.size AS attachment_size,
                    a.created_at AS attachment_created_at,
                    (SELECT COUNT(*) FROM teams_calendar_sync tcs WHERE tcs.request_id=r.id AND tcs.status='synced') AS teams_synced,
                    (SELECT COUNT(*) FROM teams_calendar_sync tcs WHERE tcs.request_id=r.id) AS teams_total,
                    (SELECT COUNT(*) FROM teams_calendar_sync tcs WHERE tcs.request_id=r.id AND tcs.status='failed') AS teams_failed
                    FROM leave_requests r JOIN users owner ON owner.id=r.user_id
                    LEFT JOIN users decider ON decider.id=r.decided_by
                    LEFT JOIN attachments a ON a.request_id=r.id {where} ORDER BY r.created_at DESC""", params).fetchall()
                if u["role"] == "admin":
                    users = con.execute("SELECT * FROM users ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, id").fetchall()
                    audits = con.execute("""SELECT a.*, actor.display_name AS actor FROM audit_log a
                        JOIN users actor ON actor.id=a.actor_id ORDER BY a.at DESC,a.id DESC LIMIT 500""").fetchall()
                else:
                    users = [u]
                    audits = con.execute("""SELECT a.*, actor.display_name AS actor FROM audit_log a
                        JOIN users actor ON actor.id=a.actor_id WHERE a.user_id=? ORDER BY a.at DESC,a.id DESC LIMIT 100""", (u["id"],)).fetchall()
                balance_user_ids = [x["id"] for x in users if x["role"] == "employee"]
                if balance_user_ids:
                    marks = ",".join("?" for _ in balance_user_ids)
                    balances = con.execute(f"SELECT user_id,year,remaining_days,carryover_days,carryover_expires_on FROM leave_balances WHERE user_id IN ({marks}) ORDER BY year", tuple(balance_user_ids)).fetchall()
                else:
                    balances = []
            self.json(200, {"user": user_dict(u), "users": [user_dict(x) for x in users],
                            "requests": [request_dict(x) for x in requests],
                            "leaveBalances": [{"userId": x["user_id"], "year": int(x["year"]), "remainingDays": float(x["remaining_days"]), "carryoverDays": float(x["carryover_days"]), "carryoverExpiresOn": x["carryover_expires_on"]} for x in balances],
                            "audit": [audit_dict(x) for x in audits], "serverTime": now()})
            return
        self.send_error(404)

    def do_POST(self) -> None:
        if not self.check_origin(): return
        path = urlparse(self.path).path
        if path.startswith("/api/requests/") and path.endswith("/attachment"):
            rid = path.strip("/").split("/")[3]
            self.upload_attachment(rid); return
        try:
            data = self.read_json()
        except (ValueError, json.JSONDecodeError) as exc:
            self.fail(400, str(exc)); return
        if path == "/api/setup":
            self.setup_accounts(data); return
        if path == "/api/login":
            self.login(data); return
        if path == "/api/logout":
            token = self.cookie_value("illyricom_session")
            if token:
                with connect() as con:
                    con.execute("DELETE FROM sessions WHERE token_hash=?", (hashlib.sha256(token.encode()).hexdigest(),))
            self.json(200, {"ok": True}, {"Set-Cookie": "illyricom_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"}); return
        if path == "/api/password":
            self.change_password(data); return
        if path == "/api/requests":
            self.create_request(data); return
        if path.startswith("/api/requests/") and path.endswith("/decision"):
            self.decide(path.split("/")[3], data); return
        if path.startswith("/api/requests/") and path.endswith("/teams-sync"):
            self.retry_teams_sync(path.split("/")[3]); return
        if path == "/api/users":
            self.create_user(data); return
        if path.startswith("/api/users/"):
            parts = path.strip("/").split("/")
            if len(parts) == 4 and parts[3] in ("deactivate", "restore"):
                self.set_user_active(parts[2], parts[3] == "restore"); return
        self.send_error(404)

    def do_PATCH(self) -> None:
        if not self.check_origin(): return
        path = urlparse(self.path).path
        try: data = self.read_json()
        except (ValueError, json.JSONDecodeError) as exc: self.fail(400, str(exc)); return
        if path.startswith("/api/users/"):
            parts = path.strip("/").split("/")
            if len(parts) == 4 and parts[3] == "leave-balance":
                self.set_user_leave_balance(parts[2], data); return
            if len(parts) == 3:
                self.update_user(parts[2], data); return
        self.send_error(404)

    def setup_accounts(self, data: dict) -> None:
        if IS_VERCEL:
            expected_token = os.environ.get("ILLYRICOM_SETUP_TOKEN", "")
            supplied_token = data.get("setupToken", "")
            if not expected_token or not isinstance(supplied_token, str) or not hmac.compare_digest(supplied_token, expected_token):
                self.fail(403, "Tokeni i konfigurimit nuk është i saktë."); return
        elif self.client_address[0] not in ("127.0.0.1", "::1"):
            self.fail(403, "Konfigurimi fillestar lejohet vetëm nga kompjuteri ku po punon serveri."); return
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            if con.execute("SELECT EXISTS(SELECT 1 FROM users)").fetchone()[0]:
                self.fail(409, "Konfigurimi fillestar është kryer tashmë."); return
            passwords = data.get("passwords", {})
            for username, _ in ADMINS:
                password = passwords.get(username, "")
                if not isinstance(password, str) or len(password) < 10:
                    self.fail(400, f"Vendos fjalëkalim me të paktën 10 karaktere për {username}."); return
            worker_passwords = [initial_worker_password(i) for i in range(1, len(WORKERS) + 1)]
            if any(not password for password in worker_passwords):
                self.fail(503, "Konfigurimi i prefiksit të fjalëkalimeve të punëtorëve mungon."); return
            stamp = now()
            with con:
                for i, (username, name) in enumerate(ADMINS, start=1):
                    uid = f"a{i}"
                    con.execute("INSERT INTO users(id,username,display_name,role,password_hash,created_at) VALUES(?,?,?,?,?,?)",
                                (uid, username, name, "admin", make_hash(passwords[username]), stamp))
                for i, (uid, username, name) in enumerate(WORKERS, start=1):
                    con.execute("INSERT INTO users(id,username,display_name,role,password_hash,must_change_password,created_at) VALUES(?,?,?,?,?,?,?)",
                                (uid, username, name, "employee", make_hash(worker_passwords[i - 1]), 1, stamp))
                seed_employee_balances(con)
        self.json(201, {"ok": True, "message": "Konfigurimi u ruajt. Tani mund të kyçesh."})

    def login(self, data: dict) -> None:
        username = str(data.get("username", "")).strip().lower()
        password = data.get("password", "")
        with connect() as con:
            u = con.execute("SELECT * FROM users WHERE username=? AND active=1", (username,)).fetchone()
        if not u or not isinstance(password, str) or not verify_hash(password, u["password_hash"]):
            self.fail(401, "Emri i përdoruesit ose fjalëkalimi nuk është i saktë."); return
        token = secrets.token_urlsafe(32)
        expires = int(time.time()) + SESSION_TTL
        with connect() as con:
            con.execute("INSERT INTO sessions(token_hash,user_id,expires_at,created_at) VALUES(?,?,?,?)",
                        (hashlib.sha256(token.encode()).hexdigest(), u["id"], expires, now()))
            con.execute("DELETE FROM sessions WHERE expires_at<?", (int(time.time()),))
        cookie = f"illyricom_session={token}; Path=/; Max-Age={SESSION_TTL}; HttpOnly; SameSite=Strict"
        if COOKIE_SECURE: cookie += "; Secure"
        self.json(200, {"ok": True, "role": u["role"], "mustChangePassword": bool(u["must_change_password"]), "user": user_dict(u)}, {"Set-Cookie": cookie})

    def change_password(self, data: dict) -> None:
        u = self.require_user(allow_password_change=True)
        if not u: return
        current = data.get("currentPassword", "")
        new_password = data.get("newPassword", "")
        if not isinstance(current, str) or not verify_hash(current, u["password_hash"]):
            self.fail(400, "Fjalëkalimi aktual nuk është i saktë."); return
        if not isinstance(new_password, str) or len(new_password) < 10 or len(new_password) > 128:
            self.fail(400, "Fjalëkalimi i ri duhet të ketë 10–128 karaktere."); return
        if hmac.compare_digest(current, new_password):
            self.fail(400, "Fjalëkalimi i ri duhet të jetë ndryshe."); return
        stamp = now()
        with connect() as con:
            with con:
                con.execute("UPDATE users SET password_hash=?,must_change_password=0 WHERE id=?",
                            (make_hash(new_password), u["id"]))
                con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,detail,at) VALUES(?,?,?,?,?,?)",
                            (u["id"], "ndryshoi", "fjalëkalimin", u["id"], "", stamp))
            updated = con.execute("SELECT * FROM users WHERE id=?", (u["id"],)).fetchone()
        self.json(200, {"ok": True, "user": user_dict(updated)})

    def create_request(self, data: dict) -> None:
        u = self.require_user()
        if not u: return
        start, end = str(data.get("start", "")), str(data.get("end", ""))
        typ, note = str(data.get("type", ""))[:80], str(data.get("note", ""))[:1000]
        half_day_period = data.get("halfDayPeriod") or None
        if half_day_period not in (None, "morning", "afternoon") or (half_day_period and start != end):
            self.fail(400, "Gjysmëdita duhet të jetë vetëm në një datë të vlefshme."); return
        try:
            start_day = datetime.strptime(start, "%Y-%m-%d").date()
            end_day = datetime.strptime(end, "%Y-%m-%d").date()
        except ValueError:
            self.fail(400, "Zgjidh data të vlefshme."); return
        if end_day < start_day or start_day < datetime.now().date() or not typ:
            self.fail(400, "Periudha ose lloji i pushimit nuk është i vlefshëm."); return
        rid, stamp = secrets.token_urlsafe(12), now()
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            overlap = con.execute("""SELECT 1 FROM leave_requests WHERE user_id=? AND status!='declined'
                AND start_date<=? AND end_date>=? LIMIT 1""", (u["id"], end, start)).fetchone()
            if overlap:
                self.fail(409, "Kjo periudhë përputhet me një kërkesë tjetër tënden."); return
            with con:
                con.execute("""INSERT INTO leave_requests(id,user_id,type,start_date,end_date,note,status,created_at,half_day_period)
                    VALUES(?,?,?,?,?,?,'pending',?,?)""", (rid, u["id"], typ, start, end, note, stamp, half_day_period))
                con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,request_id,at) VALUES(?,?,?,?,?,?)",
                            (u["id"], "kërkoi", typ, u["id"], rid, stamp))
        self.json(201, {"ok": True, "id": rid})

    def upload_attachment(self, rid: str) -> None:
        u = self.require_user(("employee",))
        if not u: return
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_ATTACHMENT_SIZE + 64_000:
            self.close_connection = True
            self.fail(413, f"Skedari duhet të jetë deri në {MAX_ATTACHMENT_SIZE // (1024 * 1024)} MB."); return
        content_type = self.headers.get("Content-Type", "")
        if "\r" in content_type or "\n" in content_type or not content_type.lower().startswith("multipart/form-data;"):
            self.fail(400, "Formati i dokumentit nuk është i vlefshëm."); return
        try:
            raw = self.rfile.read(length)
            message = BytesParser(policy=policy.default).parsebytes(
                f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("ascii") + raw
            )
            if not message.is_multipart():
                raise ValueError
            uploaded = next((part for part in message.iter_parts()
                             if part.get_param("name", header="content-disposition") == "file"), None)
            if not uploaded or not uploaded.get_filename():
                self.fail(400, "Zgjidh një dokument për ngarkim."); return
            original_name = Path(uploaded.get_filename().replace("\\", "/")).name
            original_name = "".join(ch for ch in original_name if ch.isprintable() and ch not in "\r\n")[:180]
            file_data = uploaded.get_payload(decode=True) or b""
        except (ValueError, TypeError, UnicodeError):
            self.fail(400, "Formati i dokumentit nuk është i vlefshëm."); return
        if not file_data or len(file_data) > MAX_ATTACHMENT_SIZE:
            self.fail(413 if len(file_data) > MAX_ATTACHMENT_SIZE else 400,
                      f"Skedari duhet të jetë deri në {MAX_ATTACHMENT_SIZE // (1024 * 1024)} MB." if len(file_data) > MAX_ATTACHMENT_SIZE else "Skedari është bosh."); return
        suffix = Path(original_name).suffix.lower()
        file_type = ATTACHMENT_TYPES.get(suffix)
        if not file_type or not file_type[1](file_data):
            self.fail(400, "Lejohen vetëm dokumente PDF, JPG/JPEG ose PNG të vlefshme."); return
        mime_type = file_type[0]
        storage_name = ("attachments/" if IS_VERCEL else "") + secrets.token_hex(24) + ".bin"
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            request = con.execute("SELECT * FROM leave_requests WHERE id=?", (rid,)).fetchone()
            if not request:
                self.fail(404, "Kërkesa nuk u gjet."); return
            if request["user_id"] != u["id"]:
                self.fail(403, "Mund të bashkëngjitësh dokument vetëm te kërkesa jote."); return
            if con.execute("SELECT 1 FROM attachments WHERE request_id=?", (rid,)).fetchone():
                self.fail(409, "Kjo kërkesë tashmë ka një dokument."); return
            if not ATTACHMENT_CIPHER:
                self.fail(503, "Ruajtja e sigurt e dokumenteve nuk është gati."); return
            attachment_id, stamp = secrets.token_urlsafe(18), now()
            stored = False
            try:
                store_attachment(storage_name, ATTACHMENT_CIPHER.encrypt(file_data))
                stored = True
                with con:
                    con.execute("""INSERT INTO attachments(id,request_id,uploader_id,original_name,content_type,size,storage_name,created_at)
                        VALUES(?,?,?,?,?,?,?,?)""",
                        (attachment_id, rid, u["id"], original_name, mime_type, len(file_data), storage_name, stamp))
                    con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,request_id,detail,at) VALUES(?,?,?,?,?,?,?)",
                                (u["id"], "bashkëngjiti dokumentin", "dokumentin mbështetës", u["id"], rid, "Dokumenti u ruajt privatisht.", stamp))
            except Exception:
                con.rollback()
                if stored:
                    try:
                        delete_attachment(storage_name)
                    except Exception:
                        pass
                self.fail(500, "Dokumenti nuk u ruajt. Provo përsëri."); return
        self.json(201, {"ok": True, "id": attachment_id})

    def download_attachment(self, aid: str) -> None:
        u = self.require_user()
        if not u: return
        with connect() as con:
            attachment = con.execute("""SELECT a.*, r.user_id AS owner_id FROM attachments a
                JOIN leave_requests r ON r.id=a.request_id WHERE a.id=?""", (aid,)).fetchone()
        if not attachment:
            self.fail(404, "Dokumenti nuk u gjet."); return
        if u["role"] != "admin" and attachment["owner_id"] != u["id"]:
            self.fail(403, "Nuk ke leje ta shohësh këtë dokument."); return
        if not ATTACHMENT_CIPHER:
            self.fail(503, "Çelësi i dokumenteve nuk është i disponueshëm."); return
        try:
            body = ATTACHMENT_CIPHER.decrypt(read_attachment(attachment["storage_name"]))
        except (OSError, InvalidToken):
            self.fail(500, "Dokumenti nuk mund të lexohet. Kontrollo çelësin dhe kopjen rezervë."); return
        name = attachment["original_name"]
        fallback = "".join(ch for ch in name if ch.isascii() and (ch.isalnum() or ch in " ._-")).strip(" .")[:100] or "dokument"
        disposition = f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"
        self.send_response(200)
        self.send_header("Content-Type", attachment["content_type"])
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Disposition", disposition)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def decide(self, rid: str, data: dict) -> None:
        u = self.require_user(("admin",))
        if not u: return
        decision = data.get("status")
        if decision not in ("approved", "declined"):
            self.fail(400, "Zgjidh mirato ose refuzo."); return
        comment = str(data.get("comment", ""))[:1000]
        stamp = now()
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            req = con.execute("SELECT * FROM leave_requests WHERE id=?", (rid,)).fetchone()
            if not req:
                self.fail(404, "Kërkesa nuk u gjet."); return
            if req["status"] != "pending":
                self.fail(409, "Kjo kërkesë është shqyrtuar tashmë."); return
            if req["user_id"] == u["id"]:
                self.fail(403, "Nuk mund ta vendosësh vetë kërkesën tënde."); return
            verb = "miratoi" if decision == "approved" else "refuzoi"
            with con:
                updated = con.execute("UPDATE leave_requests SET status=?,decided_at=?,decided_by=?,admin_comment=? WHERE id=? AND status='pending'",
                                      (decision, stamp, u["id"], comment, rid))
                if updated.rowcount != 1:
                    self.fail(409, "Kjo kërkesë është shqyrtuar tashmë."); return
                if decision == "approved":
                    record_leave_balance_usage(con, req)
                con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,request_id,detail,at) VALUES(?,?,?,?,?,?,?)",
                            (u["id"], verb, req["type"], req["user_id"], rid, comment, stamp))
        teams_sync = sync_teams_calendar(rid, u["id"]) if decision == "approved" else None
        self.json(200, {"ok": True, "teamsSync": teams_sync})

    def retry_teams_sync(self, rid: str) -> None:
        admin = self.require_user(("admin",))
        if not admin: return
        with connect() as con:
            req = con.execute("SELECT status,end_date FROM leave_requests WHERE id=?", (rid,)).fetchone()
        if not req:
            self.fail(404, "Kërkesa nuk u gjet."); return
        if req["status"] != "approved":
            self.fail(409, "Në Teams sinkronizohen vetëm pushimet e miratuara."); return
        if req["end_date"] < datetime.now().date().isoformat():
            self.fail(409, "Në Teams sinkronizohen vetëm pushimet aktuale ose të ardhshme."); return
        self.json(200, {"ok": True, "teamsSync": sync_teams_calendar(rid, admin["id"])})

    def create_user(self, data: dict) -> None:
        admin = self.require_user(("admin",))
        if not admin: return
        name = str(data.get("name", "")).strip()[:100]
        if not name:
            self.fail(400, "Plotëso emrin e punëtorit."); return
        initial_password = initial_worker_password(1)
        if not initial_password:
            self.fail(503, "Konfigurimi i prefiksit të fjalëkalimeve të punëtorëve mungon."); return
        with connect() as con:
            number = con.execute("SELECT COUNT(*) FROM users WHERE role='employee'").fetchone()[0] + 1
            username = name.lower().translate(str.maketrans({"ë": "e", "ç": "c"}))
            username = "-".join(part for part in "".join(ch if ch.isalnum() else " " for ch in username).split() if part)[:28]
            if not username:
                self.fail(400, "Emri duhet të përmbajë shkronja ose numra për username-in."); return
            if con.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
                username = f"{username}-e{number}"
            uid, stamp = "u_" + secrets.token_hex(8), now()
            try:
                with con:
                    con.execute("INSERT INTO users(id,username,display_name,role,password_hash,must_change_password,created_at) VALUES(?,?,?,'employee',?,1,?)",
                                (uid, username, name, make_hash(initial_worker_password(number)), stamp))
                    ensure_leave_balance(con, uid, datetime.now(timezone.utc).year)
                    con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,at) VALUES(?,?,?,?,?)",
                                (admin["id"], "shtoi punëtorin", name, uid, stamp))
            except (sqlite3.IntegrityError, psycopg.IntegrityError):
                self.fail(409, "Nuk u krijua llogaria."); return
        self.json(201, {"ok": True, "id": uid, "username": username, "password": initial_worker_password(number)})

    def update_user(self, uid: str, data: dict) -> None:
        admin = self.require_user(("admin",))
        if not admin: return
        name = str(data.get("name", "")).strip()[:100]
        if not name:
            self.fail(400, "Emri nuk mund të jetë bosh."); return
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            target = con.execute("SELECT * FROM users WHERE id=? AND role='employee'", (uid,)).fetchone()
            if not target:
                self.fail(404, "Punëtori nuk u gjet."); return
            if target["display_name"] != name:
                stamp = now()
                with con:
                    con.execute("UPDATE users SET display_name=? WHERE id=?", (name, uid))
                    con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,detail,at) VALUES(?,?,?,?,?,?)",
                                (admin["id"], "ndryshoi emrin e punëtorit", name, uid, f"nga {target['display_name']} në {name}", stamp))
        self.json(200, {"ok": True})

    def set_user_leave_balance(self, uid: str, data: dict) -> None:
        admin = self.require_user(("admin",))
        if not admin: return
        try:
            days = float(data.get("days"))
            year = int(data.get("year", datetime.now(timezone.utc).year))
        except (TypeError, ValueError):
            self.fail(400, "Vendos numër të vlefshëm të ditëve."); return
        current_year = datetime.now(timezone.utc).year
        if year < current_year or year > current_year + 1:
            self.fail(400, "Zgjidh vitin aktual ose vitin vijues."); return
        if days < 0 or days > 365 or round(days * 2) != days * 2:
            self.fail(400, "Bilanci duhet të jetë nga 0 deri në 365, me hapa prej gjysmë dite."); return
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            target = con.execute("SELECT * FROM users WHERE id=? AND role='employee'", (uid,)).fetchone()
            if not target:
                self.fail(404, "Punëtori nuk u gjet."); return
            row = ensure_leave_balance(con, uid, year)
            active_carry = float(row["carryover_days"] or 0) if row["carryover_expires_on"] and date.today().isoformat() <= row["carryover_expires_on"] else 0.0
            next_carry = min(active_carry, days)
            next_remaining = days - next_carry
            stamp = now()
            with con:
                con.execute("UPDATE leave_balances SET remaining_days=?,carryover_days=?,updated_at=?,updated_by=? WHERE user_id=? AND year=?",
                            (next_remaining, next_carry, stamp, admin["id"], uid, year))
                con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,detail,at) VALUES(?,?,?,?,?,?)",
                            (admin["id"], "ndryshoi bilancin e pushimeve", target["display_name"], uid,
                             f"{year}: {float(row['remaining_days']) + active_carry:g} → {days:g} ditë", stamp))
        self.json(200, {"ok": True})

    def set_user_active(self, uid: str, active: bool) -> None:
        admin = self.require_user(("admin",))
        if not admin: return
        with connect() as con:
            con.execute("BEGIN IMMEDIATE")
            target = con.execute("SELECT * FROM users WHERE id=? AND role='employee'", (uid,)).fetchone()
            if not target:
                self.fail(404, "Punëtori nuk u gjet."); return
            if bool(target["active"]) == active:
                self.json(200, {"ok": True}); return
            stamp = now()
            action = "riaktivizoi llogarinë" if active else "çaktivizoi llogarinë"
            with con:
                con.execute("UPDATE users SET active=? WHERE id=?", (int(active), uid))
                if not active:
                    con.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
                con.execute("INSERT INTO audit_log(actor_id,action,target,user_id,detail,at) VALUES(?,?,?,?,?,?)",
                            (admin["id"], action, target["display_name"], uid,
                             "Qasja u hoq; historiku u ruajt." if not active else "Qasja u rikthye.", stamp))
        self.json(200, {"ok": True})


class InProcessHandler(AppHandler):
    """Run the established HTTP routes inside Vercel's ASGI request lifecycle."""

    def __init__(self, method: str, path: str, headers, body: bytes, client_host: str):
        self.command = method
        self.path = path
        self.headers = headers
        self.request_version = "HTTP/1.1"
        self.requestline = f"{method} {path} HTTP/1.1"
        self.client_address = (client_host, 0)
        self.rfile = io.BytesIO(body)
        self.wfile = io.BytesIO()
        self.response_status = 200
        self.response_headers = {}
        self.close_connection = True

    def send_response(self, code: int, message: str | None = None) -> None:
        self.response_status = code

    def send_header(self, keyword: str, value: str) -> None:
        self.response_headers[keyword] = value

    def end_headers(self) -> None:
        return

    def send_error(self, code: int, message: str | None = None, explain: str | None = None) -> None:
        self.response_status = code
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.wfile.write((explain or message or "Kërkesa nuk u gjet.").encode("utf-8"))


app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@app.api_route("/", methods=["GET", "POST", "PATCH", "PUT", "DELETE"])
@app.api_route("/{path:path}", methods=["GET", "POST", "PATCH", "PUT", "DELETE"])
async def vercel_dispatch(request: Request):
    set_vercel_headers(request.headers)
    path = request.url.path
    if path not in ("/", "/index.html", "/login", "/app.js", "/styles.css"):
        try:
            ensure_runtime()
        except Exception as exc:
            print(f"Vercel runtime configuration error: {type(exc).__name__}: {exc}")
            return Response(
                content=json.dumps({"error": "Backend-u nuk është konfiguruar. Kontrollo DATABASE_URL, Blob privat dhe çelësin e dokumenteve."}),
                status_code=503,
                media_type="application/json",
                headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
            )
    try:
        body = await request.body()
        client_host = request.client.host if request.client else ""

        def dispatch() -> Response:
            handler = InProcessHandler(request.method, request.url.path, request.headers, body, client_host)
            if request.method == "GET":
                handler.do_GET()
            elif request.method == "POST":
                handler.do_POST()
            elif request.method == "PATCH":
                handler.do_PATCH()
            else:
                handler.send_error(405, "Metoda nuk lejohet.")
            return Response(content=handler.wfile.getvalue(), status_code=handler.response_status,
                            headers=handler.response_headers)

        return await asyncio.to_thread(dispatch)
    except Exception as exc:
        print(f"Vercel request error: {type(exc).__name__}: {exc}")
        return Response(content=json.dumps({"error": "Kërkesa nuk u përfundua. Provo përsëri."}),
                        status_code=500, media_type="application/json",
                        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


def main() -> None:
    init_db()
    global ATTACHMENT_CIPHER
    ATTACHMENT_CIPHER = attachment_cipher()
    with connect() as con:
        setup_done = bool(con.execute("SELECT EXISTS(SELECT 1 FROM users)").fetchone()[0])
    print("ILLYRICOM Leave System")
    print(f"Hap: http://127.0.0.1:{PORT}")
    if not setup_done:
        print("Konfigurimi i parë: vendos fjalëkalime për llogaritë në faqen e konfigurimit.")
    httpd = ThreadingHTTPServer((HOST, PORT), AppHandler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nServeri u ndal.")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()

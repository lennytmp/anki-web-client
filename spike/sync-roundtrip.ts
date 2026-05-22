// Spike: prove one sync round-trip against AnkiWeb from Node.
//
// Flow (Anki sync protocol v11, see rslib/src/sync/ in ankitects/anki):
//   1. POST /sync/hostKey  -> host key (auth token)
//   2. POST /sync/meta     -> collection metadata; may 308-redirect to a shard host
//   3. POST /sync/download -> the whole collection as a SQLite DB
// Then open the DB and count cards.
//
// Every request body is zstd-compressed JSON with an `anki-sync` header;
// every response body is zstd-compressed. Run with `npm run spike`.

import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

const SYNC_VERSION = 11;
// AnkiWeb may reject stale client versions — bump if a request 400s on version.
const CLIENT_VERSION = "anki,25.09,linux";
const DEFAULT_BASE = "https://sync.ankiweb.net/";
const MAX_REDIRECTS = 3;

// One stable random session id per process; lets the server detect concurrent syncs.
const sessionKey = randomBytes(6).toString("base64url");

const email = process.env.ANKIWEB_EMAIL;
const password = process.env.ANKIWEB_PASSWORD;
if (!email || !password) {
  console.error(
    "Missing ANKIWEB_EMAIL / ANKIWEB_PASSWORD. Copy .env.example to .env and fill it in.",
  );
  process.exit(1);
}

function describeStatus(status: number): string {
  switch (status) {
    case 400:
      return "bad request (malformed payload or anki-sync header)";
    case 403:
      return "forbidden (bad credentials or host key)";
    case 409:
      return "conflict (another sync in progress for this account)";
    case 501:
      return "unsupported sync version";
    default:
      return `unexpected status`;
  }
}

interface RawResponse {
  status: number;
  location: string | null;
  body: Buffer;
}

async function syncRequest(
  base: string,
  method: string,
  payload: unknown,
  hkey: string,
): Promise<RawResponse> {
  const header = JSON.stringify({
    v: SYNC_VERSION,
    k: hkey, // empty string for the initial hostKey call
    c: CLIENT_VERSION,
    s: sessionKey,
  });
  const body = zstdCompressSync(Buffer.from(JSON.stringify(payload)));
  const url = new URL(`sync/${method}`, base).toString();

  const res = await fetch(url, {
    method: "POST",
    redirect: "manual", // handle 308 ourselves to capture the shard host
    headers: {
      "anki-sync": header,
      "content-type": "application/octet-stream",
    },
    body,
  });
  const raw = Buffer.from(await res.arrayBuffer());

  if (res.status === 308) {
    return { status: 308, location: res.headers.get("location"), body: Buffer.alloc(0) };
  }
  if (!res.ok) {
    throw new Error(
      `${method} failed: HTTP ${res.status} — ${describeStatus(res.status)}` +
        (raw.length ? ` — ${raw.toString("utf8")}` : ""),
    );
  }
  return { status: res.status, location: null, body: zstdDecompressSync(raw) };
}

// Issues a request, following 308 redirects to a shard host. Returns the
// decompressed body and the base URL that ultimately served it.
async function syncRequestFollowingRedirects(
  base: string,
  method: string,
  payload: unknown,
  hkey: string,
): Promise<{ base: string; body: Buffer }> {
  let current = base;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await syncRequest(current, method, payload, hkey);
    if (res.status === 308) {
      if (!res.location) throw new Error(`${method}: 308 redirect without Location header`);
      const loc = new URL(res.location, current);
      current = `${loc.protocol}//${loc.host}/`;
      console.log(`  redirected to shard host: ${current}`);
      continue;
    }
    return { base: current, body: res.body };
  }
  throw new Error(`${method}: too many redirects`);
}

async function main(): Promise<void> {
  // 1. Authenticate.
  console.log("Authenticating...");
  const hostKey = await syncRequestFollowingRedirects(
    DEFAULT_BASE,
    "hostKey",
    { u: email, p: password },
    "",
  );
  const { key: hkey } = JSON.parse(hostKey.body.toString("utf8")) as { key: string };
  console.log("  host key acquired.");

  // 2. Fetch metadata (resolves the shard host via 308).
  console.log("Fetching collection metadata...");
  const metaResult = await syncRequestFollowingRedirects(
    DEFAULT_BASE,
    "meta",
    { v: SYNC_VERSION, cv: CLIENT_VERSION },
    hkey,
  );
  const meta = JSON.parse(metaResult.body.toString("utf8")) as { empty: boolean; usn: number };
  if (meta.empty) {
    console.log("Server collection is empty — 0 cards.");
    return;
  }

  // 3. Download the whole collection (a SQLite database).
  console.log("Downloading collection...");
  const download = await syncRequestFollowingRedirects(metaResult.base, "download", {}, hkey);
  console.log(`  received ${download.body.length} bytes (SQLite DB).`);

  // 4. Count cards.
  const dbPath = join(tmpdir(), `anki-spike-${Date.now()}.anki2`);
  writeFileSync(dbPath, download.body);
  try {
    const db = new DatabaseSync(dbPath);
    const { cards } = db.prepare("SELECT count(*) AS cards FROM cards").get() as {
      cards: number;
    };
    db.close();
    console.log(`\nSync round-trip OK — collection has ${cards} cards.`);
  } finally {
    unlinkSync(dbPath);
  }
}

main().catch((err: unknown) => {
  console.error(`\nSpike failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

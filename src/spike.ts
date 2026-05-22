// Spike: prove one sync round-trip against a test AnkiWeb account from Node.
// Run with `npm run spike`. Credentials come from .env (see .env.example).

const email = process.env.ANKIWEB_EMAIL;
const password = process.env.ANKIWEB_PASSWORD;

if (!email || !password) {
  console.error("Missing ANKIWEB_EMAIL / ANKIWEB_PASSWORD. Copy .env.example to .env.");
  process.exit(1);
}

console.log("Spike placeholder — sync round-trip not implemented yet.");

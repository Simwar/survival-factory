import { afterAll, beforeAll, expect, test } from "bun:test";

// A stand-in for the ALB: an ES256 key whose public half the stubbed key server returns.
const SIGNER = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/test/abc";
const KID = "test-kid";
let keys: CryptoKeyPair;
const realFetch = globalThis.fetch;
let keyFetches = 0;

process.env.ADMIN_EMAILS = "boss@example.com";
const { viewer } = await import("../src/identity");

// ALB segments are base64url with "=" padding, unlike standard JWTs.
const seg = (bytes: Uint8Array | string) => {
  const b64 = Buffer.from(typeof bytes === "string" ? bytes : bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  return b64;
};

async function albJwt(claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const h = seg(JSON.stringify({ alg: "ES256", kid: KID, signer: SIGNER, iss: "https://login.example", client: "c", exp: future(), ...header }));
  const p = seg(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${seg(sig)}`;
}

const req = (headers: Record<string, string>) => new Request("http://factory/api/me", { headers });
const future = () => Math.floor(Date.now() / 1000) + 600;

beforeAll(async () => {
  keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64");
  const pem = `-----BEGIN PUBLIC KEY-----\n${spki.match(/.{1,64}/g)!.join("\n")}\n-----END PUBLIC KEY-----\n`;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `https://public-keys.auth.elb.us-east-1.amazonaws.com/${KID}`) {
      keyFetches++;
      return new Response(pem);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

test("a valid ALB token gives the person, and admins by email", async () => {
  const jwt = await albJwt({ sub: "user_1", email: "Boss@Example.com", email_verified: "true", exp: future() });
  const v = await viewer(req({ "x-amzn-oidc-identity": "user_1", "x-amzn-oidc-data": jwt }));
  expect(v).toEqual({ id: "user_1", email: "boss@example.com", name: "boss", admin: true });

  const other = await albJwt({ sub: "user_2", email: "someone@example.com", exp: future() });
  expect((await viewer(req({ "x-amzn-oidc-identity": "user_2", "x-amzn-oidc-data": other })))?.admin).toBe(false);
  expect(keyFetches).toBe(1); // the key is fetched once and kept
});

test("a changed payload, another person's identity or an expired token gives nobody", async () => {
  const jwt = await albJwt({ sub: "user_1", email: "boss@example.com", exp: future() });
  const [h, , s] = jwt.split(".");
  const forged = `${h}.${seg(JSON.stringify({ sub: "user_1", email: "boss@example.com", exp: future() + 1 }))}.${s}`;
  expect(await viewer(req({ "x-amzn-oidc-identity": "user_1", "x-amzn-oidc-data": forged }))).toBeNull();
  expect(await viewer(req({ "x-amzn-oidc-identity": "user_9", "x-amzn-oidc-data": jwt }))).toBeNull();

  const expired = await albJwt({ sub: "user_1", exp: Math.floor(Date.now() / 1000) - 5 });
  expect(await viewer(req({ "x-amzn-oidc-identity": "user_1", "x-amzn-oidc-data": expired }))).toBeNull();
});

test("an unverified email is not an admin", async () => {
  const jwt = await albJwt({ sub: "user_3", email: "boss@example.com", email_verified: false, exp: future() });
  const v = await viewer(req({ "x-amzn-oidc-identity": "user_3", "x-amzn-oidc-data": jwt }));
  expect(v).toEqual({ id: "user_3", email: undefined, name: undefined, admin: false });
});

test("no headers and no dev user gives nobody", async () => {
  expect(await viewer(req({}))).toBeNull();
});

test("a token from another load balancer gives nobody, once the first signer is pinned", async () => {
  // The tests above pinned SIGNER (no ALB_SIGNER set). Another ALB in the same region, with its own key server entry.
  const other = "arn:aws:elasticloadbalancing:us-east-1:999999999999:loadbalancer/app/attacker/def";
  const jwt = await albJwt({ sub: "user_1", email: "boss@example.com", exp: future() }, { signer: other });
  expect(await viewer(req({ "x-amzn-oidc-identity": "user_1", "x-amzn-oidc-data": jwt }))).toBeNull();
});

test("an expiry in the past, in the header, gives nobody", async () => {
  const jwt = await albJwt({ sub: "user_1", email: "boss@example.com" }, { exp: Math.floor(Date.now() / 1000) - 5 });
  expect(await viewer(req({ "x-amzn-oidc-identity": "user_1", "x-amzn-oidc-data": jwt }))).toBeNull();
});

test("the dev user never stands in for the ALB in production", async () => {
  const [dev, env] = [process.env.DEV_USER_EMAIL, process.env.NODE_ENV];
  try {
    process.env.DEV_USER_EMAIL = "boss@example.com";
    process.env.NODE_ENV = "development";
    expect((await viewer(req({})))?.admin).toBe(true);
    process.env.NODE_ENV = "production";
    expect(await viewer(req({}))).toBeNull();
  } finally {
    process.env.DEV_USER_EMAIL = dev;
    process.env.NODE_ENV = env;
    if (dev === undefined) delete process.env.DEV_USER_EMAIL;
    if (env === undefined) delete process.env.NODE_ENV;
  }
});

// Who is asking. Astropods signs people in before a request reaches the frontend, and its load balancer
// (ALB) adds two headers: x-amzn-oidc-identity (the platform user ID) and x-amzn-oidc-data (an ES256 JWT
// with the user's claims, signed by the ALB). Votes count per platform user ID.
//
// The ALB strips client copies of these headers, so they cannot be forged through it. The signature is
// still checked, because a vote must not be forgeable by anything that reaches the container another way.
// Any AWS load balancer can sign such a token, so the signer is pinned: ALB_SIGNER names the platform's ALB
// (the `signer` ARN the logs print on first sign-in). Without it, the first signer seen is pinned until the
// process restarts.

export interface Viewer {
  id: string;
  email?: string;
  name?: string;
  admin: boolean;
}

const adminEmails = new Set(
  (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);
let pinnedSigner = process.env.ALB_SIGNER?.trim() || "";

// ALB JWTs pad their base64url segments with "=", which strict JWT libraries reject.
function b64url(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(s.replace(/=+$/, ""), "base64url"));
}

const keys = new Map<string, Promise<CryptoKey>>();

function albKey(region: string, kid: string): Promise<CryptoKey> {
  const cacheKey = `${region}/${kid}`;
  let key = keys.get(cacheKey);
  if (!key) {
    key = (async () => {
      const res = await fetch(`https://public-keys.auth.elb.${region}.amazonaws.com/${encodeURIComponent(kid)}`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`ALB key ${kid} answered ${res.status}`);
      const pem = await res.text();
      const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
      return crypto.subtle.importKey("spki", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    })();
    key.catch(() => keys.delete(cacheKey));
    keys.set(cacheKey, key);
  }
  return key;
}

async function verifyAlbJwt(jwt: string): Promise<Record<string, unknown> | null> {
  const [head, body, sig, ...rest] = jwt.split(".");
  if (!head || !body || !sig || rest.length) return null;
  const header = JSON.parse(Buffer.from(b64url(head)).toString("utf8")) as { alg?: string; kid?: string; signer?: string; exp?: unknown };
  if (header.alg !== "ES256" || !header.kid || !header.signer) return null;
  if (pinnedSigner && header.signer !== pinnedSigner) return null;
  // arn:aws:elasticloadbalancing:<region>:<account>:loadbalancer/app/<name>/<id>
  const region = header.signer.split(":")[3];
  if (!region || !/^[a-z0-9-]+$/.test(region)) return null;
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    await albKey(region, header.kid),
    b64url(sig),
    new TextEncoder().encode(`${head}.${body}`),
  );
  if (!ok) return null;
  const claims = JSON.parse(Buffer.from(b64url(body)).toString("utf8")) as Record<string, unknown>;
  // The ALB puts the expiry in the header; check the payload's too, when there is one.
  for (const exp of [header.exp, claims.exp]) if (typeof exp === "number" && exp * 1000 < Date.now()) return null;
  if (!pinnedSigner) {
    pinnedSigner = header.signer;
    console.log(`[identity] ALB signer ${header.signer} pinned until restart (set ALB_SIGNER to pin it for good)`);
  }
  return claims;
}

/** The signed-in person, or null. DEV_USER_EMAIL stands in for the ALB in local development, never in production. */
export async function viewer(req: Request): Promise<Viewer | null> {
  const id = req.headers.get("x-amzn-oidc-identity");
  const data = req.headers.get("x-amzn-oidc-data");
  if (!id || !data) {
    const dev = process.env.DEV_USER_EMAIL;
    if (!dev || process.env.NODE_ENV === "production") return null;
    return { id: `dev:${dev}`, email: dev, name: dev.split("@")[0], admin: adminEmails.has(dev.toLowerCase()) };
  }
  let claims: Record<string, unknown> | null = null;
  try {
    claims = await verifyAlbJwt(data);
  } catch (err) {
    console.error(`[identity] could not verify x-amzn-oidc-data: ${err instanceof Error ? err.message : err}`);
  }
  if (!claims || claims.sub !== id) return null;
  const email = typeof claims.email === "string" && ![false, "false"].includes(claims.email_verified as never) ? claims.email.toLowerCase() : undefined;
  const name = typeof claims.name === "string" ? claims.name : email?.split("@")[0];
  return { id, email, name, admin: !!email && adminEmails.has(email) };
}

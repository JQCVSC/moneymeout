import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import Stripe from "stripe";

process.env.NODE_ENV = "test";
process.env.MONEYMEOUT_DISABLE_AUTOSTART = "1";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_financial_security_secret";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_for_unit_tests";

const { createApiApp, calculatePaymentBreakdown } = await import("../server");

const INCREMENT_SYMBOL = Symbol("increment");
const SERVER_TS_SYMBOL = Symbol("serverTimestamp");

const fakeFieldValue = {
  increment(n: number) {
    return { [INCREMENT_SYMBOL]: n };
  },
  serverTimestamp() {
    return { [SERVER_TS_SYMBOL]: true };
  },
};

function setNestedField(obj: Record<string, any>, dottedKey: string, val: any) {
  const parts = dottedKey.split(".");
  let cursor = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!cursor[part] || typeof cursor[part] !== "object") {
      cursor[part] = {};
    } else {
      cursor[part] = { ...cursor[part] };
    }
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = val;
}

function applyDocUpdate(existing: Record<string, any> | undefined, patch: Record<string, any>, merge: boolean) {
  const base: Record<string, any> = merge && existing ? { ...existing } : {};
  for (const [k, v] of Object.entries(patch)) {
    let resolvedVal: any;
    if (v && typeof v === "object" && INCREMENT_SYMBOL in v) {
      const delta = (v as any)[INCREMENT_SYMBOL] as number;
      resolvedVal = Number((((base[k] as number) || 0) + delta).toFixed(2));
    } else if (v && typeof v === "object" && SERVER_TS_SYMBOL in v) {
      resolvedVal = new Date();
    } else {
      resolvedVal = v;
    }

    if (merge && k.includes(".")) {
      setNestedField(base, k, resolvedVal);
    } else {
      base[k] = resolvedVal;
    }
  }
  return base;
}

class InMemoryFirestore {
  private docs = new Map<string, Record<string, any>>();
  private txChain: Promise<unknown> = Promise.resolve();
  private autoIdCounter = 0;

  seed(path: string, data: Record<string, any>) {
    this.docs.set(path, { ...data });
  }

  read(path: string) {
    const val = this.docs.get(path);
    return val ? { ...val } : undefined;
  }

  listPrefix(prefix: string) {
    const out: Array<{ id: string; path: string; data: Record<string, any> }> = [];
    for (const [path, data] of this.docs.entries()) {
      if (path.startsWith(prefix)) {
        const rest = path.slice(prefix.length);
        if (!rest.includes("/")) {
          out.push({ id: rest, path, data: { ...data } });
        }
      }
    }
    return out;
  }

  private makeDocRef(docPath: string): any {
    const parts = docPath.split("/");
    const id = parts[parts.length - 1];
    const parentColPath = parts.slice(0, -1).join("/");
    const parentDocPath = parts.length >= 3 ? parts.slice(0, -2).join("/") : null;

    return {
      id,
      path: docPath,
      parent: {
        path: parentColPath,
        parent: parentDocPath ? this.makeDocRef(parentDocPath) : null,
      },
      collection: (sub: string) => this.collection(`${docPath}/${sub}`),
      get: async () => {
        const data = this.docs.get(docPath);
        return {
          exists: data !== undefined,
          id,
          ref: this.makeDocRef(docPath),
          data: () => (data ? { ...data } : undefined),
        };
      },
      set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
        const current = this.docs.get(docPath);
        this.docs.set(docPath, applyDocUpdate(current, data, Boolean(opts?.merge)));
      },
      update: async (data: Record<string, any>) => {
        if (!this.docs.has(docPath)) {
          throw new Error(`Document does not exist: ${docPath}`);
        }
        const current = this.docs.get(docPath);
        this.docs.set(docPath, applyDocUpdate(current, data, true));
      },
    };
  }

  private makeQuery(
    colPath: string,
    filters: Array<{ field: string; op: string; value: any }> = [],
    maxLimit?: number
  ): any {
    return {
      where: (field: string, op: string, value: any) =>
        this.makeQuery(colPath, [...filters, { field, op, value }], maxLimit),
      limit: (n: number) => this.makeQuery(colPath, filters, n),
      get: async () => {
        let items = this.listPrefix(`${colPath}/`);
        for (const f of filters) {
          if (f.op === "==") {
            items = items.filter((item) => item.data[f.field] === f.value);
          }
        }
        if (typeof maxLimit === "number") {
          items = items.slice(0, maxLimit);
        }
        const docs = items.map((item) => ({
          id: item.id,
          exists: true,
          ref: this.makeDocRef(item.path),
          data: () => ({ ...item.data }),
        }));
        return {
          docs,
          forEach: (cb: (d: any) => void) => docs.forEach(cb),
        };
      },
    };
  }

  collection(colPath: string): any {
    const baseQuery = this.makeQuery(colPath);
    return {
      path: colPath,
      doc: (id?: string) => {
        const docId = id || `auto_${++this.autoIdCounter}`;
        return this.makeDocRef(`${colPath}/${docId}`);
      },
      where: baseQuery.where,
      limit: baseQuery.limit,
      get: baseQuery.get,
    };
  }

  collectionGroup(colName: string): any {
    return {
      where: (field: string, op: string, value: any) => ({
        get: async () => {
          const docs: any[] = [];
          for (const [docPath, data] of this.docs.entries()) {
            const parts = docPath.split("/");
            if (parts.length >= 2 && parts[parts.length - 2] === colName && op === "==" && data[field] === value) {
              docs.push({
                id: parts[parts.length - 1],
                exists: true,
                ref: this.makeDocRef(docPath),
                data: () => ({ ...data }),
              });
            }
          }
          return { docs };
        },
      }),
    };
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const run = this.txChain.then(async () => {
      const staged = new Map<string, Record<string, any> | undefined>();
      const tx = {
        get: async (docRef: any) => {
          const data = staged.has(docRef.path) ? staged.get(docRef.path) : this.docs.get(docRef.path);
          return {
            exists: data !== undefined,
            id: docRef.id,
            ref: docRef,
            data: () => (data ? { ...data } : undefined),
          };
        },
        set: (docRef: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          const current = staged.has(docRef.path) ? staged.get(docRef.path) : this.docs.get(docRef.path);
          staged.set(docRef.path, applyDocUpdate(current, data, Boolean(opts?.merge)));
        },
        update: (docRef: any, data: Record<string, any>) => {
          const current = staged.has(docRef.path) ? staged.get(docRef.path) : this.docs.get(docRef.path);
          if (!current) throw new Error(`Document does not exist: ${docRef.path}`);
          staged.set(docRef.path, applyDocUpdate(current, data, true));
        },
      };
      const result = await fn(tx);
      for (const [p, v] of staged.entries()) {
        if (v !== undefined) this.docs.set(p, v);
      }
      return result;
    });
    this.txChain = run.catch(() => {});
    return run;
  }

  batch() {
    const ops: Array<() => void> = [];
    return {
      set: (docRef: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
        ops.push(() => {
          const current = this.docs.get(docRef.path);
          this.docs.set(docRef.path, applyDocUpdate(current, data, Boolean(opts?.merge)));
        });
      },
      update: (docRef: any, data: Record<string, any>) => {
        ops.push(() => {
          const current = this.docs.get(docRef.path);
          if (!current) throw new Error(`Document does not exist: ${docRef.path}`);
          this.docs.set(docRef.path, applyDocUpdate(current, data, true));
        });
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  }
}

async function startTestServer(options?: {
  db?: InMemoryFirestore;
  tokens?: Record<string, { uid: string; email?: string; name?: string }>;
  fetchImpl?: typeof fetch;
  stripeOverrides?: Partial<{
    paymentIntentsRetrieve: (id: string) => Promise<any>;
    transfersCreate: (params: any, opts?: any) => Promise<any>;
    accountsCreate: (params: any, opts?: any) => Promise<any>;
    accountsRetrieve: (id: string) => Promise<any>;
    accountLinksCreate: (params: any) => Promise<any>;
  }>;
}) {
  const db = options?.db || new InMemoryFirestore();
  const realStripe = new Stripe("sk_test_dummy_key_for_unit_tests");
  const tokens = options?.tokens || {
    "token-fan": { uid: "fan_1", email: "fan1@example.com", name: "Fan One" },
    "token-creator-a": { uid: "uid_a", email: "a@example.com", name: "Creator A" },
    "token-creator-b": { uid: "uid_b", email: "b@example.com", name: "Creator B" },
  };

  const transferCalls: Array<{ params: any; opts: any }> = [];
  const accountCreateCalls: Array<{ params: any; opts: any }> = [];
  const paymentIntentCreateCalls: Array<{ params: any; opts: any }> = [];

  const mockStripe: any = {
    webhooks: realStripe.webhooks,
    paymentIntents: {
      create: async (params: any, opts?: any) => {
        paymentIntentCreateCalls.push({ params, opts });
        const id = `pi_created_${paymentIntentCreateCalls.length}`;
        return {
          id,
          client_secret: `${id}_secret_test`,
          amount: params.amount,
          currency: params.currency,
          metadata: params.metadata,
        };
      },
      retrieve: options?.stripeOverrides?.paymentIntentsRetrieve || (async (id: string) => ({
        id,
        client_secret: `${id}_secret_test`,
        status: "succeeded",
        currency: "usd",
        amount: 2500,
        amount_received: 2500,
        metadata: {
          creatorId: "creator_a",
          creatorName: "Creator A",
          fanId: "fan_1",
          fanName: "Fan One",
          message: "Great video!",
        },
      })),
    },
    accounts: {
      create: options?.stripeOverrides?.accountsCreate || (async (params: any, opts?: any) => {
        accountCreateCalls.push({ params, opts });
        return { id: "acct_created_123" };
      }),
      retrieve: options?.stripeOverrides?.accountsRetrieve || (async (id: string) => ({
        id,
        details_submitted: true,
        payouts_enabled: true,
      })),
    },
    accountLinks: {
      create: options?.stripeOverrides?.accountLinksCreate || (async () => ({
        url: "https://connect.stripe.com/setup/test",
      })),
    },
    transfers: {
      create: options?.stripeOverrides?.transfersCreate || (async (params: any, opts?: any) => {
        transferCalls.push({ params, opts });
        return { id: `tr_${transferCalls.length}` };
      }),
    },
  };

  const mockAuth: any = {
    verifyIdToken: async (token: string) => {
      const user = tokens[token];
      if (!user) throw new Error("Invalid token");
      return user;
    },
  };

  const app = createApiApp({
    auth: mockAuth,
    db: db as any,
    getStripe: () => mockStripe,
    fieldValue: fakeFieldValue as any,
    fetchImpl: options?.fetchImpl,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    db,
    realStripe,
    transferCalls,
    accountCreateCalls,
    paymentIntentCreateCalls,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test("rejects invalid or missing Stripe webhook signatures without crediting balance", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("creators/creator_a", { name: "Creator A", balance: 10, totalEarnings: 10 });

    const payload = JSON.stringify({
      id: "evt_invalid_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_invalid_1",
          currency: "usd",
          amount: 5000,
          amount_received: 5000,
          metadata: { creatorId: "creator_a", fanId: "fan_1" },
        },
      },
    });

    const missingSigRes = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    assert.equal(missingSigRes.status, 400);

    const badSigRes = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "stripe-signature": "t=12345,v1=deadbeef",
      },
      body: payload,
    });
    assert.equal(badSigRes.status, 400);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 10);
  } finally {
    await ctx.close();
  }
});

test("deduplicates duplicate Stripe webhook deliveries and credits exact net earnings", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("creators/creator_a", { name: "Creator A", balance: 0, totalEarnings: 0 });
    const expectedNet = calculatePaymentBreakdown(25, false).creatorNetAmount; // 25 - 1.25 - 1.03 = 22.72

    const payload = JSON.stringify({
      id: "evt_dup_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_dup_123",
          currency: "usd",
          amount: 2500,
          amount_received: 2500,
          metadata: {
            creatorId: "creator_a",
            creatorName: "Creator A",
            fanId: "fan_1",
            fanName: "Fan One",
            message: "Keep it up!",
          },
        },
      },
    });

    const sig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });

    const res1 = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": sig },
      body: payload,
    });
    assert.equal(res1.status, 200);

    const res2 = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": sig },
      body: payload,
    });
    assert.equal(res2.status, 200);

    const creator = ctx.db.read("creators/creator_a");
    assert.equal(creator?.balance, expectedNet);
    assert.equal(creator?.totalEarnings, expectedNet);
    assert.equal(ctx.db.listPrefix("creators/creator_a/donations/").length, 1);
    assert.equal(ctx.db.listPrefix("users/fan_1/payouts/").length, 1);
    assert.equal(ctx.db.read("users/fan_1/payouts/pi_dup_123")?.amount, 25);
  } finally {
    await ctx.close();
  }
});

test("/api/confirm-payment cannot credit balances using client-controlled fields (webhook is sole crediting path)", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("creators/creator_a", { name: "Creator A", balance: 0, totalEarnings: 0 });
    ctx.db.seed("creators/attacker_creator", { name: "Attacker", balance: 0, totalEarnings: 0 });

    const confirmRes = await fetch(`${ctx.baseUrl}/api/confirm-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-fan",
      },
      body: JSON.stringify({
        paymentIntentId: "pi_legit_1",
        amount: 99999,
        creatorId: "attacker_creator",
        fanId: "someone_else",
      }),
    });
    assert.equal(confirmRes.status, 200);
    const confirmBody = await confirmRes.json();
    assert.equal(confirmBody.credited, false);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 0);
    assert.equal(ctx.db.read("creators/attacker_creator")?.balance, 0);

    const forbiddenRes = await fetch(`${ctx.baseUrl}/api/confirm-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-b",
      },
      body: JSON.stringify({ paymentIntentId: "pi_legit_1" }),
    });
    assert.equal(forbiddenRes.status, 403);
  } finally {
    await ctx.close();
  }
});

test("blocks cross-user Stripe onboarding", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/uid_a", { email: "a@example.com", claimedCreator: { id: "creator_b" } });
    ctx.db.seed("creators/creator_b", { name: "Creator B", ownerUid: "uid_b", balance: 100 });

    const res = await fetch(`${ctx.baseUrl}/api/auth/stripe/onboard`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ creatorId: "creator_b" }),
    });
    assert.equal(res.status, 403);
    assert.equal(ctx.accountCreateCalls.length, 0);
  } finally {
    await ctx.close();
  }
});

test("blocks cross-user withdrawal", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/uid_a", { email: "a@example.com", claimedCreator: { id: "creator_b" } });
    ctx.db.seed("creators/creator_b", {
      name: "Creator B",
      ownerUid: "uid_b",
      balance: 200,
      stripeConnectAccountId: "acct_b",
      stripeOnboardingComplete: true,
    });

    const res = await fetch(`${ctx.baseUrl}/api/withdraw`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ creatorId: "creator_b", amount: 50 }),
    });
    assert.equal(res.status, 403);
    assert.equal(ctx.db.read("creators/creator_b")?.balance, 200);
    assert.equal(ctx.transferCalls.length, 0);
  } finally {
    await ctx.close();
  }
});

test("rejects withdrawal when balance is insufficient", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/uid_a", { email: "a@example.com", claimedCreator: { id: "creator_a" } });
    ctx.db.seed("creators/creator_a", {
      name: "Creator A",
      ownerUid: "uid_a",
      balance: 25,
      stripeConnectAccountId: "acct_a",
      stripeOnboardingComplete: true,
    });

    const res = await fetch(`${ctx.baseUrl}/api/withdraw`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ amount: 50 }),
    });
    assert.equal(res.status, 400);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 25);
    assert.equal(ctx.transferCalls.length, 0);
  } finally {
    await ctx.close();
  }
});

test("prevents concurrent withdrawals from overdrawing creator balance", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/uid_a", { email: "a@example.com", claimedCreator: { id: "creator_a" } });
    ctx.db.seed("creators/creator_a", {
      name: "Creator A",
      ownerUid: "uid_a",
      balance: 100,
      stripeConnectAccountId: "acct_a",
      stripeOnboardingComplete: true,
    });

    const [res1, res2] = await Promise.all([
      fetch(`${ctx.baseUrl}/api/withdraw`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer token-creator-a",
        },
        body: JSON.stringify({ amount: 60 }),
      }),
      fetch(`${ctx.baseUrl}/api/withdraw`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer token-creator-a",
        },
        body: JSON.stringify({ amount: 60 }),
      }),
    ]);

    const statuses = [res1.status, res2.status].sort();
    assert.deepEqual(statuses, [200, 400]);
    assert.equal(ctx.transferCalls.length, 1);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 40);
  } finally {
    await ctx.close();
  }
});

test("compensates reserved creator balance when Stripe transfer fails", async () => {
  const ctx = await startTestServer({
    stripeOverrides: {
      transfersCreate: async () => {
        throw new Error("Stripe network timeout");
      },
    },
  });
  try {
    ctx.db.seed("users/uid_a", { email: "a@example.com", claimedCreator: { id: "creator_a" } });
    ctx.db.seed("creators/creator_a", {
      name: "Creator A",
      ownerUid: "uid_a",
      balance: 100,
      stripeConnectAccountId: "acct_a",
      stripeOnboardingComplete: true,
    });

    const res = await fetch(`${ctx.baseUrl}/api/withdraw`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ amount: 40 }),
    });

    assert.equal(res.status, 500);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 100);
    const withdrawals = ctx.db.listPrefix("creators/creator_a/withdrawals/");
    assert.equal(withdrawals.length, 1);
    assert.equal(withdrawals[0].data.status, "failed");
  } finally {
    await ctx.close();
  }
});

test("blocks unauthorized payout-history access and allows owner", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/fan_1/payouts/pi_1", {
      amount: 15,
      creatorName: "Creator A",
      creatorId: "creator_a",
      timestamp: new Date("2026-10-01T00:00:00Z"),
    });

    const unauthRes = await fetch(`${ctx.baseUrl}/api/users/fan_1/payouts`);
    assert.equal(unauthRes.status, 401);

    const crossUserRes = await fetch(`${ctx.baseUrl}/api/users/fan_1/payouts`, {
      headers: { Authorization: "Bearer token-creator-b" },
    });
    assert.equal(crossUserRes.status, 403);

    const ownerRes = await fetch(`${ctx.baseUrl}/api/users/fan_1/payouts`, {
      headers: { Authorization: "Bearer token-fan" },
    });
    assert.equal(ownerRes.status, 200);
    const body = await ownerRes.json();
    assert.equal(body.totalPayouts, 15);
    assert.equal(body.payouts.length, 1);
  } finally {
    await ctx.close();
  }
});

test("Separate Charges & Transfers E2E lifecycle prevents double-payout and accounts net fees, refunds & disputes", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/fan_1", { name: "Fan One", email: "fan1@example.com" });
    ctx.db.seed("creators/creator_a", {
      name: "Creator A",
      handle: "@creatora",
      handleLower: "creatora",
      avatarUrl: "https://example.com/a.png",
      ownerUid: "uid_a",
      verified: true,
      balance: 0,
      totalEarnings: 0,
      stripeConnectAccountId: "acct_a",
      stripeOnboardingComplete: true,
    });

    // 1. Create PaymentIntent (Separate Charges & Transfers: NO transfer_data or application_fee_amount!)
    const createRes = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-fan",
      },
      body: JSON.stringify({
        creator: { id: "creator_a", name: "Creator A" },
        amount: 40,
        coverFees: false,
        message: "Awesome stream!",
        fanId: "spoofed_fan_id",
      }),
    });
    assert.equal(createRes.status, 200);
    const createBody = await createRes.json();
    assert.ok(createBody.clientSecret);
    assert.equal(ctx.paymentIntentCreateCalls.length, 1);

    const createdPi = ctx.paymentIntentCreateCalls[0];
    assert.equal(createdPi.params.amount, 4000);
    // Crucial: prevents double-payout bug
    assert.equal(createdPi.params.transfer_data, undefined);
    assert.equal(createdPi.params.application_fee_amount, undefined);
    assert.equal(createdPi.params.metadata.fanId, "fan_1");
    assert.ok(createdPi.opts.idempotencyKey.startsWith("pi_"));

    const expectedBreakdown = calculatePaymentBreakdown(40, false); // net = $36.54
    assert.equal(expectedBreakdown.creatorNetAmount, 36.54);

    // 2. Stripe delivers signed payment_intent.succeeded webhook (+ duplicate delivery)
    const piId = "pi_e2e_lifecycle_1";
    const succeededPayload = JSON.stringify({
      id: "evt_e2e_succeeded_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: piId,
          currency: "usd",
          amount: 4000,
          amount_received: 4000,
          metadata: createdPi.params.metadata,
        },
      },
    });
    const succeededSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: succeededPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": succeededSig },
        body: succeededPayload,
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": succeededSig },
        body: succeededPayload,
      })).status,
      200
    );
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 36.54);
    assert.equal(ctx.db.read("creators/creator_a")?.totalEarnings, 36.54);

    // 3. Partial refund webhook ($15.00 of $40.00 = 37.5% -> $13.70 proportional creator net refund) + duplicate
    const refundPayload = JSON.stringify({
      id: "evt_e2e_refund_1",
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_e2e_1",
          payment_intent: piId,
          currency: "usd",
          amount_refunded: 1500,
          metadata: {},
        },
      },
    });
    const refundSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: refundPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": refundSig },
        body: refundPayload,
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": refundSig },
        body: refundPayload,
      })).status,
      200
    );
    const afterRefund = Number((36.54 - Number(((15 / 40) * 36.54).toFixed(2))).toFixed(2)); // 22.84
    assert.equal(ctx.db.read("creators/creator_a")?.balance, afterRefund);
    assert.equal(ctx.db.read("creators/creator_a")?.totalEarnings, afterRefund);

    // 4. Dispute created ($10.00 held) -> won (reinstated back to afterRefund)
    const disputeCreatedWonPayload = JSON.stringify({
      id: "evt_e2e_dispute_created_1",
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_e2e_won",
          payment_intent: piId,
          currency: "usd",
          amount: 1000,
          status: "needs_response",
          reason: "fraudulent",
          metadata: {},
        },
      },
    });
    const dcWonSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: disputeCreatedWonPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": dcWonSig },
        body: disputeCreatedWonPayload,
      })).status,
      200
    );
    assert.equal(ctx.db.read("creators/creator_a")?.balance, Number((afterRefund - 10).toFixed(2)));

    const disputeClosedWonPayload = JSON.stringify({
      id: "evt_e2e_dispute_closed_won",
      type: "charge.dispute.closed",
      data: {
        object: {
          id: "dp_e2e_won",
          payment_intent: piId,
          currency: "usd",
          amount: 1000,
          status: "won",
          metadata: {},
        },
      },
    });
    const dclWonSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: disputeClosedWonPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": dclWonSig },
        body: disputeClosedWonPayload,
      })).status,
      200
    );
    assert.equal(ctx.db.read("creators/creator_a")?.balance, afterRefund);

    // 5. Dispute created ($10.00 held) -> lost (no double debit; totalEarnings drops by $10)
    const disputeCreatedLostPayload = JSON.stringify({
      id: "evt_e2e_dispute_created_2",
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_e2e_lost",
          payment_intent: piId,
          currency: "usd",
          amount: 1000,
          status: "needs_response",
          reason: "general",
          metadata: {},
        },
      },
    });
    const dcLostSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: disputeCreatedLostPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": dcLostSig },
        body: disputeCreatedLostPayload,
      })).status,
      200
    );
    assert.equal(ctx.db.read("creators/creator_a")?.balance, Number((afterRefund - 10).toFixed(2)));

    const disputeClosedLostPayload = JSON.stringify({
      id: "evt_e2e_dispute_closed_lost",
      type: "charge.dispute.closed",
      data: {
        object: {
          id: "dp_e2e_lost",
          payment_intent: piId,
          currency: "usd",
          amount: 1000,
          status: "lost",
          metadata: {},
        },
      },
    });
    const dclLostSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: disputeClosedLostPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": dclLostSig },
        body: disputeClosedLostPayload,
      })).status,
      200
    );
    assert.equal(ctx.db.read("creators/creator_a")?.balance, Number((afterRefund - 10).toFixed(2)));
    assert.equal(ctx.db.read("creators/creator_a")?.totalEarnings, Number((afterRefund - 10).toFixed(2)));
  } finally {
    await ctx.close();
  }
});

test("coverFees=true credits creator 100% of tipAmount and resists metadata amount tampering", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("creators/creator_a", {
      name: "Creator A",
      handle: "@creatora",
      ownerUid: "uid_a",
      verified: true,
      balance: 0,
      totalEarnings: 0,
      stripeConnectAccountId: "acct_a",
      stripeOnboardingComplete: true,
    });

    const res = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        creator: { id: "creator_a" },
        amount: 10,
        coverFees: true,
        fanName: "Generous Guest",
        fanEmail: "guest@example.com",
        message: "Keep 100%!",
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.breakdown.tipAmount, 10);
    assert.equal(body.breakdown.creatorNetAmount, 10);
    assert.equal(body.breakdown.grossAmount, 11.13);
    assert.equal(ctx.paymentIntentCreateCalls[0].params.amount, 1113);
    assert.equal(ctx.paymentIntentCreateCalls[0].params.receipt_email, "guest@example.com");

    // Legitimate webhook credits exact $10.00 to creator
    const legitPayload = JSON.stringify({
      id: "evt_cover_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_cover_1",
          currency: "usd",
          amount: 1113,
          amount_received: 1113,
          metadata: ctx.paymentIntentCreateCalls[0].params.metadata,
        },
      },
    });
    const legitSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: legitPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": legitSig },
        body: legitPayload,
      })).status,
      200
    );
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 10);

    // Tampered metadata claiming tipCents=10000 ($100) on a $5 charge must NOT credit $100
    const tamperedPayload = JSON.stringify({
      id: "evt_cover_tampered",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_cover_tampered",
          currency: "usd",
          amount: 500,
          amount_received: 500,
          metadata: {
            creatorId: "creator_a",
            coverFees: "true",
            tipCents: "10000",
          },
        },
      },
    });
    const tamperedSig = ctx.realStripe.webhooks.generateTestHeaderString({
      payload: tamperedPayload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
    });
    assert.equal(
      (await fetch(`${ctx.baseUrl}/api/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "stripe-signature": tamperedSig },
        body: tamperedPayload,
      })).status,
      200
    );
    // Should only add standard net of $5 ($4.30), resulting in $14.30 total
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 14.3);
  } finally {
    await ctx.close();
  }
});

test("blocks payments to unclaimed, unverified, or not-onboarded creators and enforces guest auth rules", async () => {
  const ctx = await startTestServer({
    stripeOverrides: {
      paymentIntentsRetrieve: async (id: string) => ({
        id,
        client_secret: `${id}_secret_guest`,
        status: "succeeded",
        currency: "usd",
        amount: 500,
        amount_received: 500,
        metadata: {
          creatorId: "creator_ready",
          creatorName: "Ready Creator",
          fanId: "",
          fanName: "Guest Fan",
        },
      }),
    },
  });
  try {
    ctx.db.seed("creators/creator_unverified", {
      name: "Unverified",
      ownerUid: "uid_a",
      verified: false,
      stripeConnectAccountId: "acct_1",
      stripeOnboardingComplete: true,
    });
    ctx.db.seed("creators/creator_no_stripe", {
      name: "No Stripe",
      ownerUid: "uid_a",
      verified: true,
      stripeOnboardingComplete: false,
    });
    ctx.db.seed("creators/creator_ready", {
      name: "Ready Creator",
      ownerUid: "uid_a",
      verified: true,
      stripeConnectAccountId: "acct_ready",
      stripeOnboardingComplete: true,
    });

    // Unclaimed channel
    const unclaimedRes = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ creator: { id: "UC_MRBEAST_UNCLAIMED" }, amount: 10 }),
    });
    assert.equal(unclaimedRes.status, 400);

    // Unverified channel
    const unverifiedRes = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ creator: { id: "creator_unverified" }, amount: 10 }),
    });
    assert.equal(unverifiedRes.status, 400);

    // Verified but Stripe onboarding incomplete
    const noStripeRes = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ creator: { id: "creator_no_stripe" }, amount: 10 }),
    });
    assert.equal(noStripeRes.status, 400);

    // Invalid Bearer token must return 401 (never silently downgrade to guest)
    const badTokenRes = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer bogus-expired-token",
      },
      body: JSON.stringify({ creator: { id: "creator_ready" }, amount: 10 }),
    });
    assert.equal(badTokenRes.status, 401);

    // Guest confirm-payment requires matching clientSecret
    const missingSecretConfirm = await fetch(`${ctx.baseUrl}/api/confirm-payment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paymentIntentId: "pi_guest_1" }),
    });
    assert.equal(missingSecretConfirm.status, 401);

    const validGuestConfirm = await fetch(`${ctx.baseUrl}/api/confirm-payment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        paymentIntentId: "pi_guest_1",
        clientSecret: "pi_guest_1_secret_guest",
      }),
    });
    assert.equal(validGuestConfirm.status, 200);
  } finally {
    await ctx.close();
  }
});

test("YouTube OAuth channel verification proves ownership and blocks spoofing & hijacking", async () => {
  const mockFetch: any = async (url: string, init?: any) => {
    if (url.startsWith("https://www.googleapis.com/oauth2/v3/tokeninfo")) {
      if (url.includes("token_no_scope")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: "a@example.com", scope: "openid email profile" }),
        };
      }
      if (url.includes("token_other_email")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: "someone_else@example.com",
            scope: "https://www.googleapis.com/auth/youtube.readonly",
          }),
        };
      }
      if (url.includes("token_valid_b")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: "b@example.com",
            scope: "openid email https://www.googleapis.com/auth/youtube.readonly",
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          email: "a@example.com",
          scope: "openid email https://www.googleapis.com/auth/youtube.readonly",
        }),
      };
    }

    if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      const authHeader = init?.headers?.Authorization || "";
      if (authHeader === "Bearer token_valid_b") {
        // Suppose Creator B somehow also returns UC_OWNED_A in a hijack test scenario
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                id: "UC_OWNED_A",
                snippet: { title: "Channel A", customUrl: "@ChannelA", description: "Desc" },
                statistics: { subscriberCount: "5000" },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: "UC_OWNED_A",
              snippet: {
                title: "Channel A",
                customUrl: "@ChannelA",
                description: "Official channel bio",
                thumbnails: { high: { url: "https://yt.example.com/avatar.jpg" } },
              },
              statistics: { subscriberCount: "12345" },
              brandingSettings: { image: { bannerExternalUrl: "https://yt.example.com/banner" } },
            },
          ],
        }),
      };
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const ctx = await startTestServer({ fetchImpl: mockFetch });
  try {
    // 1. Missing youtube.readonly scope -> 403
    const noScopeRes = await fetch(`${ctx.baseUrl}/api/youtube/my-channels`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ googleAccessToken: "token_no_scope" }),
    });
    assert.equal(noScopeRes.status, 403);

    // 2. Mismatched Google account email -> 403
    const wrongEmailRes = await fetch(`${ctx.baseUrl}/api/youtube/my-channels`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ googleAccessToken: "token_other_email" }),
    });
    assert.equal(wrongEmailRes.status, 403);

    // 3. Valid token returns owned channel list
    const myChannelsRes = await fetch(`${ctx.baseUrl}/api/youtube/my-channels`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({ googleAccessToken: "token_valid_a" }),
    });
    assert.equal(myChannelsRes.status, 200);
    const myChannelsBody = await myChannelsRes.json();
    assert.equal(myChannelsBody.channels.length, 1);
    assert.equal(myChannelsBody.channels[0].id, "UC_OWNED_A");

    // 4. Attempting to claim MrBeast (not owned) -> 403
    const spoofClaimRes = await fetch(`${ctx.baseUrl}/api/creators/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({
        googleAccessToken: "token_valid_a",
        channelId: "UCX6OQ3DkcsbYNE6H8uQQuVA",
      }),
    });
    assert.equal(spoofClaimRes.status, 403);
    assert.equal(ctx.db.read("creators/UCX6OQ3DkcsbYNE6H8uQQuVA"), undefined);

    // 5. Claiming genuinely owned channel -> 200 & sets verified=true, ownerUid, handleLower
    const claimRes = await fetch(`${ctx.baseUrl}/api/creators/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({
        googleAccessToken: "token_valid_a",
        channelId: "UC_OWNED_A",
      }),
    });
    assert.equal(claimRes.status, 200);
    const creatorDoc = ctx.db.read("creators/UC_OWNED_A");
    assert.equal(creatorDoc?.ownerUid, "uid_a");
    assert.equal(creatorDoc?.verified, true);
    assert.equal(creatorDoc?.handleLower, "channela");
    assert.equal(ctx.db.read("users/uid_a")?.claimedCreator?.id, "UC_OWNED_A");

    // 6. Another user trying to hijack an already-claimed channel -> 409
    const hijackRes = await fetch(`${ctx.baseUrl}/api/creators/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-b",
      },
      body: JSON.stringify({
        googleAccessToken: "token_valid_b",
        channelId: "UC_OWNED_A",
      }),
    });
    assert.equal(hijackRes.status, 409);
    assert.equal(ctx.db.read("creators/UC_OWNED_A")?.ownerUid, "uid_a");
  } finally {
    await ctx.close();
  }
});

test("vanity handle lookup, featured verified creators, PATCH /api/creators/me, and Stripe status sync", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/uid_a", {
      uid: "uid_a",
      email: "a@example.com",
      name: "Creator A",
      claimedCreator: { id: "UC_A", name: "Creator A", handle: "@CreatorA", description: "Old bio" },
    });
    ctx.db.seed("creators/UC_A", {
      ownerUid: "uid_a",
      verified: true,
      name: "Creator A",
      handle: "@CreatorA",
      handleLower: "creatora",
      description: "Old bio",
      balance: 0,
      totalEarnings: 120,
      stripeConnectAccountId: "acct_secret_a",
      stripeOnboardingComplete: false,
    });

    // 1. Vanity handle resolution works case-insensitively and strips private fields
    const byHandleRes = await fetch(`${ctx.baseUrl}/api/creators/by-handle/@CREATORA`);
    assert.equal(byHandleRes.status, 200);
    const byHandleBody = await byHandleRes.json();
    assert.equal(byHandleBody.claimed, true);
    assert.equal(byHandleBody.verified, true);
    assert.equal(byHandleBody.creator.id, "UC_A");
    assert.equal(byHandleBody.creator.ownerUid, undefined);
    assert.equal(byHandleBody.creator.stripeConnectAccountId, undefined);

    // 2. Featured verified creators returns UC_A
    const featuredRes = await fetch(`${ctx.baseUrl}/api/creators/featured`);
    assert.equal(featuredRes.status, 200);
    const featuredBody = await featuredRes.json();
    assert.equal(featuredBody.creators.length, 1);
    assert.equal(featuredBody.creators[0].id, "UC_A");

    // 3. PATCH /api/creators/me updates both public creator doc & user's claimedCreator
    const patchRes = await fetch(`${ctx.baseUrl}/api/creators/me`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-creator-a",
      },
      body: JSON.stringify({
        description: "New updated public bio!",
        goalTitle: "New 4K Camera",
        goalAmount: 1500,
      }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(ctx.db.read("creators/UC_A")?.description, "New updated public bio!");
    assert.equal(ctx.db.read("creators/UC_A")?.goalTitle, "New 4K Camera");
    assert.equal(ctx.db.read("creators/UC_A")?.goalAmount, 1500);
    assert.equal(ctx.db.read("users/uid_a")?.claimedCreator?.description, "New updated public bio!");

    // 4. GET /api/auth/stripe/status syncs Stripe onboarding completion directly
    const statusRes = await fetch(`${ctx.baseUrl}/api/auth/stripe/status`, {
      headers: { Authorization: "Bearer token-creator-a" },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.onboardingComplete, true);
    assert.equal(statusBody.payoutsEnabled, true);
    assert.equal(ctx.db.read("creators/UC_A")?.stripeOnboardingComplete, true);
  } finally {
    await ctx.close();
  }
});

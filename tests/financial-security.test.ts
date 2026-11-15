import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import Stripe from "stripe";

process.env.NODE_ENV = "test";
process.env.MONEYMEOUT_DISABLE_AUTOSTART = "1";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_financial_security_secret";
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_for_unit_tests";

const { createApiApp } = await import("../server");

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

function applyDocUpdate(existing: Record<string, any> | undefined, patch: Record<string, any>, merge: boolean) {
  const base: Record<string, any> = merge && existing ? { ...existing } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && INCREMENT_SYMBOL in v) {
      const delta = (v as any)[INCREMENT_SYMBOL] as number;
      base[k] = Number((((base[k] as number) || 0) + delta).toFixed(2));
    } else if (v && typeof v === "object" && SERVER_TS_SYMBOL in v) {
      base[k] = new Date();
    } else {
      base[k] = v;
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

  collection(colPath: string): any {
    return {
      path: colPath,
      doc: (id?: string) => {
        const docId = id || `auto_${++this.autoIdCounter}`;
        return this.makeDocRef(`${colPath}/${docId}`);
      },
      get: async () => {
        const items = this.listPrefix(`${colPath}/`);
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
  stripeOverrides?: Partial<{
    paymentIntentsRetrieve: (id: string) => Promise<any>;
    transfersCreate: (params: any, opts?: any) => Promise<any>;
    accountsCreate: (params: any, opts?: any) => Promise<any>;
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

test("deduplicates duplicate Stripe webhook deliveries for the same PaymentIntent", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("creators/creator_a", { name: "Creator A", balance: 0, totalEarnings: 0 });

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
    assert.equal(creator?.balance, 25);
    assert.equal(creator?.totalEarnings, 25);
    assert.equal(ctx.db.listPrefix("creators/creator_a/donations/").length, 1);
    assert.equal(ctx.db.listPrefix("users/fan_1/payouts/").length, 1);
  } finally {
    await ctx.close();
  }
});

test("/api/confirm-payment cannot credit balances using client-controlled fields (webhook is sole crediting path)", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("creators/creator_a", { name: "Creator A", balance: 0, totalEarnings: 0 });
    ctx.db.seed("creators/attacker_creator", { name: "Attacker", balance: 0, totalEarnings: 0 });

    // Fan sends spoofed client-controlled fields (amount: 99999, creatorId: attacker_creator)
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

    // Unrelated user cannot even verify the PaymentIntent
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

test("Stripe test-mode E2E lifecycle: create-payment-intent -> webhook -> duplicate webhook -> refund -> dispute won/lost", async () => {
  const ctx = await startTestServer();
  try {
    ctx.db.seed("users/fan_1", { name: "Fan One", email: "fan1@example.com" });
    ctx.db.seed("creators/creator_a", {
      name: "Creator A",
      handle: "@creatora",
      avatarUrl: "https://example.com/a.png",
      ownerUid: "uid_a",
      balance: 0,
      totalEarnings: 0,
      stripeConnectAccountId: "acct_a",
      stripeOnboardingComplete: true,
    });

    // 1. Authenticated fan creates PaymentIntent (server ignores client fanId spoofing & sets idempotency key)
    const createRes = await fetch(`${ctx.baseUrl}/api/create-payment-intent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer token-fan",
      },
      body: JSON.stringify({
        creator: { id: "creator_a", name: "Creator A" },
        amount: 40,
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
    assert.equal(createdPi.params.application_fee_amount, 200);
    assert.equal(createdPi.params.transfer_data.destination, "acct_a");
    assert.equal(createdPi.params.metadata.fanId, "fan_1");
    assert.ok(createdPi.opts.idempotencyKey.startsWith("pi_"));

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
    const wh1 = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": succeededSig },
      body: succeededPayload,
    });
    assert.equal(wh1.status, 200);
    const whDup = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": succeededSig },
      body: succeededPayload,
    });
    assert.equal(whDup.status, 200);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 40);
    assert.equal(ctx.db.read("creators/creator_a")?.totalEarnings, 40);

    // 3. Partial refund webhook ($15.00) + duplicate delivery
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
    const refRes1 = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": refundSig },
      body: refundPayload,
    });
    assert.equal(refRes1.status, 200);
    const refResDup = await fetch(`${ctx.baseUrl}/api/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": refundSig },
      body: refundPayload,
    });
    assert.equal(refResDup.status, 200);
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 25);
    assert.equal(ctx.db.read("creators/creator_a")?.totalEarnings, 25);

    // 4. Dispute created ($10.00 held) -> won (reinstated back to $25.00)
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
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 15);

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
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 25);

    // 5. Dispute created ($10.00 held) -> lost (balance stays $15.00, no double debit; totalEarnings drops to $15.00)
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
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 15);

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
    assert.equal(ctx.db.read("creators/creator_a")?.balance, 15);
    assert.equal(ctx.db.read("creators/creator_a")?.totalEarnings, 15);
  } finally {
    await ctx.close();
  }
});

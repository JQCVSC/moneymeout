import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import Stripe from "stripe";
import { initializeApp as initializeAdminApp, getApps as getAdminApps } from "firebase-admin/app";
import { getAuth as getAdminAuth, DecodedIdToken } from "firebase-admin/auth";
import { getFirestore as getAdminFirestore, FieldValue } from "firebase-admin/firestore";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import nodemailer from "nodemailer";

dotenv.config();

const serverDir = typeof __dirname !== "undefined"
  ? __dirname
  : (typeof import.meta !== "undefined" && import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd());

// Initialize Firebase Admin SDK
let firebaseConfig: any = {
  projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || "cash-me-out-2",
};

try {
  const firebaseConfigPath = fs.existsSync(path.join(serverDir, "firebase-applet-config.json")) 
    ? path.join(serverDir, "firebase-applet-config.json") 
    : path.join(process.cwd(), "firebase-applet-config.json");
  
  if (fs.existsSync(firebaseConfigPath)) {
    const fileContent = fs.readFileSync(firebaseConfigPath, "utf8");
    firebaseConfig = { ...firebaseConfig, ...JSON.parse(fileContent) };
  }
} catch (err) {
  console.warn("Could not load firebase-applet-config.json, using default config:", err);
}

const adminApp = getAdminApps().length > 0
  ? getAdminApps()[0]
  : initializeAdminApp({
      projectId: firebaseConfig.projectId || "cash-me-out-2",
    });

const adminAuth = getAdminAuth(adminApp);
const adminDb = getAdminFirestore(adminApp);

// Initialize Stripe lazily to prevent server crashing on container startup
let stripeClient: Stripe | null = null;

function getStripe(): Stripe {
  if (!stripeClient) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
      throw new Error("STRIPE_SECRET_KEY environment variable is missing on the server.");
    }
    stripeClient = new Stripe(key);
  }
  return stripeClient;
}

const MIN_PAYMENT_USD = 1;
const MAX_PAYMENT_USD = 10000;
const MIN_WITHDRAWAL_USD = 1;
const MAX_WITHDRAWAL_USD = 10000;

function parseValidUsdAmount(rawAmount: unknown, min: number, max: number): number | null {
  if (typeof rawAmount !== "number" || !Number.isFinite(rawAmount)) {
    return null;
  }
  if (rawAmount < min || rawAmount > max) {
    return null;
  }
  const cents = Math.round(rawAmount * 100);
  if (Math.abs(rawAmount * 100 - cents) > 1e-6) {
    return null;
  }
  return cents / 100;
}

type AuthenticatedRequest = express.Request & {
  authUser?: DecodedIdToken;
  headers: Record<string, string | string[] | undefined>;
  body: any;
  params: Record<string, string>;
  ip?: string;
};

export interface ServerDeps {
  auth?: Pick<typeof adminAuth, "verifyIdToken">;
  db?: typeof adminDb;
  getStripe?: () => Stripe;
  fieldValue?: typeof FieldValue;
}

function createRequireAuth(authService: Pick<typeof adminAuth, "verifyIdToken">) {
  return async function requireAuth(
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction
  ) {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Missing or invalid Authorization header" });
    }
    const idToken = authHeader.slice("Bearer ".length).trim();
    if (!idToken) {
      return res.status(401).json({ error: "Missing Firebase ID token" });
    }
    try {
      const decodedToken = await authService.verifyIdToken(idToken);
      req.authUser = decodedToken;
      next();
    } catch (err: any) {
      console.error("Firebase ID token verification failed:", err?.message || err);
      return res.status(401).json({ error: "Invalid or expired authentication token" });
    }
  };
}

function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyGenerator?: (req: AuthenticatedRequest) => string;
  message?: string;
}) {
  const hits = new Map<string, number[]>();
  const cleanupInterval = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, timestamps] of hits.entries()) {
      const recent = timestamps.filter((t) => t > cutoff);
      if (recent.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, recent);
      }
    }
  }, Math.max(options.windowMs, 60_000));
  cleanupInterval.unref?.();

  return (req: AuthenticatedRequest, res: express.Response, next: express.NextFunction) => {
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const key = options.keyGenerator
      ? options.keyGenerator(req)
      : req.authUser?.uid || req.ip || "unknown";
    const recent = (hits.get(key) || []).filter((t) => t > cutoff);
    if (recent.length >= options.maxRequests) {
      return res.status(429).json({
        error: options.message || "Too many requests. Please try again shortly.",
      });
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}

async function updateCreatorBalanceAndNotify(
  creatorId: string,
  amount: number,
  message: string,
  fanName: string,
  fanId: string | null,
  paymentIntentId: string,
  metadata: Record<string, string | undefined>,
  db: typeof adminDb = adminDb,
  fieldValue: typeof FieldValue = FieldValue
) {
  try {
    const creatorRef = db.collection("creators").doc(creatorId);
    const donationRef = creatorRef.collection("donations").doc(paymentIntentId);
    const notificationRef = creatorRef.collection("notifications").doc();

    const effectiveFanId = (fanId && typeof fanId === "string" && fanId.trim() !== "")
      ? fanId.trim()
      : (metadata?.fanId && typeof metadata.fanId === "string" && metadata.fanId.trim() !== "")
        ? metadata.fanId.trim()
        : null;

    let alreadyProcessed = false;

    await db.runTransaction(async (transaction) => {
      const donationDoc = await transaction.get(donationRef);

      if (donationDoc.exists) {
        alreadyProcessed = true;
        return;
      }

      const creatorDoc = await transaction.get(creatorRef);
      const currentBalance = creatorDoc.exists
        ? creatorDoc.data()?.balance || 0
        : 0;
      const currentTotalEarnings = creatorDoc.exists
        ? creatorDoc.data()?.totalEarnings || 0
        : 0;

      transaction.set(
        creatorRef,
        {
          balance: Number((currentBalance + amount).toFixed(2)),
          totalEarnings: Number((currentTotalEarnings + amount).toFixed(2)),
          lastUpdated: fieldValue.serverTimestamp(),
          name: metadata?.creatorName || creatorDoc.data()?.name || "Unknown Creator",
          handle: metadata?.creatorHandle || creatorDoc.data()?.handle || "",
          avatarUrl: metadata?.creatorAvatar || creatorDoc.data()?.avatarUrl || "",
        },
        { merge: true }
      );

      // Log the donation using the Payment Intent ID as the unique Doc ID
      transaction.set(donationRef, {
        amount: amount,
        fanName: fanName,
        fanId: effectiveFanId,
        message: message,
        timestamp: fieldValue.serverTimestamp(),
        stripePaymentIntentId: paymentIntentId,
      });

      // Log payout receipt under the fan's user profile so non-creators can view their total payouts
      if (effectiveFanId) {
        const payoutRef = db
          .collection("users")
          .doc(effectiveFanId)
          .collection("payouts")
          .doc(paymentIntentId);
        transaction.set(payoutRef, {
          amount: amount,
          creatorName: metadata?.creatorName || "Creator",
          creatorId: creatorId,
          timestamp: fieldValue.serverTimestamp(),
          stripePaymentIntentId: paymentIntentId,
        });
      }

      // Create a notification for the creator
      transaction.set(notificationRef, {
        type: "donation",
        title: "New Donation!",
        content: `${fanName} sent you $${amount.toFixed(2)}`,
        message: message,
        amount: amount,
        fanName: fanName,
        isRead: false,
        timestamp: fieldValue.serverTimestamp(),
      });
    });

    if (alreadyProcessed) {
      // Even if creator balance was already updated, backfill the fan payout record if missing
      if (effectiveFanId) {
        try {
          const payoutRef = db
            .collection("users")
            .doc(effectiveFanId)
            .collection("payouts")
            .doc(paymentIntentId);
          const payoutSnap = await payoutRef.get();
          if (!payoutSnap.exists) {
            await payoutRef.set({
              amount: amount,
              creatorName: metadata?.creatorName || "Creator",
              creatorId: creatorId,
              timestamp: fieldValue.serverTimestamp(),
              stripePaymentIntentId: paymentIntentId,
            });
            console.log(`Backfilled fan payout record ${paymentIntentId} for fan ${effectiveFanId}`);
          }
        } catch (e) {
          console.warn("Could not backfill fan payout record:", e);
        }
      }
      console.log(`Payment ${paymentIntentId} already processed, skipping creator balance update.`);
      return;
    }

    console.log(
      `Successfully updated balance for creator ${creatorId} by $${amount}`
    );
  } catch (error) {
    console.error("Error updating Firestore after payment:", error);
    throw error;
  }
}

async function resolveCreatorIdByPaymentIntent(
  metadataCreatorId: string | undefined,
  paymentIntentId: string | null,
  db: typeof adminDb
): Promise<string | null> {
  if (metadataCreatorId && metadataCreatorId.trim() !== "") {
    return metadataCreatorId.trim();
  }
  if (!paymentIntentId) return null;

  const donationsSnap = await db
    .collectionGroup("donations")
    .where("stripePaymentIntentId", "==", paymentIntentId)
    .get();
  if (!donationsSnap.docs || donationsSnap.docs.length === 0) return null;
  const creatorDocRef = donationsSnap.docs[0].ref.parent.parent;
  return creatorDocRef ? creatorDocRef.id : null;
}

async function handleChargeRefunded(
  eventId: string,
  charge: Stripe.Charge,
  db: typeof adminDb,
  fieldValue: typeof FieldValue
) {
  if (charge.currency !== "usd") return;
  const paymentIntentId =
    typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id || null;
  if (!paymentIntentId) return;

  const creatorId = await resolveCreatorIdByPaymentIntent(
    charge.metadata?.creatorId,
    paymentIntentId,
    db
  );
  if (!creatorId) return;

  const totalRefundedUsd = Number(((charge.amount_refunded || 0) / 100).toFixed(2));
  if (totalRefundedUsd <= 0) return;

  const creatorRef = db.collection("creators").doc(creatorId);
  const donationRef = creatorRef.collection("donations").doc(paymentIntentId);
  const refundRef = creatorRef.collection("refunds").doc(eventId);
  const notificationRef = creatorRef.collection("notifications").doc();

  await db.runTransaction(async (transaction) => {
    const [refundSnap, donationSnap, creatorSnap] = await Promise.all([
      transaction.get(refundRef),
      transaction.get(donationRef),
      transaction.get(creatorRef),
    ]);

    if (refundSnap.exists || !creatorSnap.exists) return;

    const previouslyRefunded = Number(donationSnap.data()?.refundedAmount || 0);
    const deltaUsd = Number((totalRefundedUsd - previouslyRefunded).toFixed(2));
    if (deltaUsd <= 0) return;

    const currentBalance = Number(creatorSnap.data()?.balance || 0);
    const currentTotalEarnings = Number(creatorSnap.data()?.totalEarnings || 0);
    const originalAmount = Number(donationSnap.data()?.amount || totalRefundedUsd);

    transaction.update(creatorRef, {
      balance: Number((currentBalance - deltaUsd).toFixed(2)),
      totalEarnings: Number(Math.max(0, currentTotalEarnings - deltaUsd).toFixed(2)),
      lastUpdated: fieldValue.serverTimestamp(),
    });

    if (donationSnap.exists) {
      transaction.update(donationRef, {
        refundedAmount: totalRefundedUsd,
        refunded: totalRefundedUsd >= originalAmount,
        lastUpdated: fieldValue.serverTimestamp(),
      });
    }

    transaction.set(refundRef, {
      eventId,
      chargeId: charge.id,
      paymentIntentId,
      amount: deltaUsd,
      totalRefunded: totalRefundedUsd,
      timestamp: fieldValue.serverTimestamp(),
    });

    transaction.set(notificationRef, {
      type: "refund",
      title: "Donation Refunded",
      content: `A donation of $${deltaUsd.toFixed(2)} was refunded and deducted from your balance.`,
      amount: deltaUsd,
      isRead: false,
      timestamp: fieldValue.serverTimestamp(),
    });
  });
}

async function handleDisputeWebhook(
  eventType: "charge.dispute.created" | "charge.dispute.closed",
  dispute: Stripe.Dispute,
  db: typeof adminDb,
  fieldValue: typeof FieldValue
) {
  if (dispute.currency !== "usd") return;
  const paymentIntentId =
    typeof dispute.payment_intent === "string"
      ? dispute.payment_intent
      : dispute.payment_intent?.id || null;

  const creatorId = await resolveCreatorIdByPaymentIntent(
    dispute.metadata?.creatorId,
    paymentIntentId,
    db
  );
  if (!creatorId) return;

  const disputeUsd = Number(((dispute.amount || 0) / 100).toFixed(2));
  if (disputeUsd <= 0) return;

  const creatorRef = db.collection("creators").doc(creatorId);
  const disputeRef = creatorRef.collection("disputes").doc(dispute.id);
  const notificationRef = creatorRef.collection("notifications").doc();

  await db.runTransaction(async (transaction) => {
    const [disputeSnap, creatorSnap] = await Promise.all([
      transaction.get(disputeRef),
      transaction.get(creatorRef),
    ]);

    if (!creatorSnap.exists) return;

    const currentBalance = Number(creatorSnap.data()?.balance || 0);
    const currentTotalEarnings = Number(creatorSnap.data()?.totalEarnings || 0);
    const existingStatus = disputeSnap.data()?.status;

    if (eventType === "charge.dispute.created") {
      if (disputeSnap.exists && (existingStatus === "withdrawn" || existingStatus === "lost")) {
        return;
      }

      transaction.update(creatorRef, {
        balance: Number((currentBalance - disputeUsd).toFixed(2)),
        lastUpdated: fieldValue.serverTimestamp(),
      });

      transaction.set(disputeRef, {
        disputeId: dispute.id,
        paymentIntentId,
        amount: disputeUsd,
        status: "withdrawn",
        stripeStatus: dispute.status,
        reason: dispute.reason || "",
        timestamp: fieldValue.serverTimestamp(),
      });

      transaction.set(notificationRef, {
        type: "dispute",
        title: "Payment Disputed",
        content: `A $${disputeUsd.toFixed(2)} chargeback dispute was opened and placed on hold.`,
        amount: disputeUsd,
        isRead: false,
        timestamp: fieldValue.serverTimestamp(),
      });
      return;
    }

    // charge.dispute.closed
    if (dispute.status === "won") {
      if (!disputeSnap.exists || existingStatus !== "withdrawn") return;

      transaction.update(creatorRef, {
        balance: Number((currentBalance + disputeUsd).toFixed(2)),
        lastUpdated: fieldValue.serverTimestamp(),
      });
      transaction.update(disputeRef, {
        status: "reinstated",
        stripeStatus: "won",
        lastUpdated: fieldValue.serverTimestamp(),
      });
      transaction.set(notificationRef, {
        type: "dispute_won",
        title: "Dispute Won",
        content: `$${disputeUsd.toFixed(2)} has been returned to your balance after winning the dispute.`,
        amount: disputeUsd,
        isRead: false,
        timestamp: fieldValue.serverTimestamp(),
      });
    } else if (dispute.status === "lost") {
      if (existingStatus === "lost") return;

      const balanceAdjustment = existingStatus === "withdrawn" ? 0 : disputeUsd;
      transaction.update(creatorRef, {
        balance: Number((currentBalance - balanceAdjustment).toFixed(2)),
        totalEarnings: Number(Math.max(0, currentTotalEarnings - disputeUsd).toFixed(2)),
        lastUpdated: fieldValue.serverTimestamp(),
      });
      transaction.set(
        disputeRef,
        {
          disputeId: dispute.id,
          paymentIntentId,
          amount: disputeUsd,
          status: "lost",
          stripeStatus: "lost",
          reason: dispute.reason || "",
          lastUpdated: fieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      transaction.set(notificationRef, {
        type: "dispute_lost",
        title: "Dispute Lost",
        content: `The $${disputeUsd.toFixed(2)} dispute was decided in the cardholder's favor.`,
        amount: disputeUsd,
        isRead: false,
        timestamp: fieldValue.serverTimestamp(),
      });
    }
  });
}

export const app = express();
export const youtubeApiProxy = app;

export function configureApiRoutes(app: express.Application, deps: ServerDeps = {}) {
  const authService = deps.auth || adminAuth;
  const db = deps.db || adminDb;
  const stripeProvider = deps.getStripe || getStripe;
  const fieldValue = deps.fieldValue || FieldValue;
  const requireAuth = createRequireAuth(authService);

  app.set("trust proxy", 1);

  const paymentIntentLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    message: "Too many payment attempts. Please wait a minute and try again.",
  });

  const confirmPaymentLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 15,
    message: "Too many payment confirmation attempts. Please wait a minute.",
  });

  const onboardLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    maxRequests: 10,
    message: "Too many onboarding requests. Please wait a few minutes.",
  });

  const withdrawLimiter = createRateLimiter({
    windowMs: 5 * 60_000,
    maxRequests: 5,
    message: "Too many withdrawal attempts. Please wait a few minutes.",
  });

  const payoutsReadLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    message: "Too many payout requests. Please wait a minute.",
  });

  const contactLimiter = createRateLimiter({
    windowMs: 10 * 60_000,
    maxRequests: 5,
    keyGenerator: (req) => req.ip || "unknown",
    message: "Too many contact messages. Please try again later.",
  });

  // Stripe Webhook (MUST be before express.json() to get raw body)
  app.post(
    "/api/webhook",
    express.raw({ type: "application/json" }),
    async (req, res) => {
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!webhookSecret) {
        console.error("STRIPE_WEBHOOK_SECRET is not configured on the server.");
        return res.status(500).send("Webhook secret not configured");
      }

      const sig = req.headers["stripe-signature"];
      if (!sig || typeof sig !== "string") {
        return res.status(400).send("Missing stripe-signature header");
      }

      let event;

      try {
        event = stripeProvider().webhooks.constructEvent(
          req.body,
          sig,
          webhookSecret
        );
      } catch (err: any) {
        console.error(`Webhook Error: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
      }

      // Handle the event
      if (event.type === "payment_intent.succeeded") {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        const metadata = paymentIntent.metadata || {};

        if (paymentIntent.currency === "usd" && metadata.creatorId) {
          const verifiedCents =
            paymentIntent.amount_received > 0
              ? paymentIntent.amount_received
              : paymentIntent.amount;
          const amount = verifiedCents / 100;

          if (amount > 0) {
            const creatorId = metadata.creatorId;
            const message = metadata.message || "";
            const fanName = metadata.fanName || "Anonymous";
            const fanId = metadata.fanId || null;

            await updateCreatorBalanceAndNotify(
              creatorId,
              amount,
              message,
              fanName,
              fanId,
              paymentIntent.id,
              metadata,
              db,
              fieldValue
            );
          }
        }
      } else if (event.type === "account.updated") {
        const account = event.data.object as Stripe.Account;
        const creatorId = account.metadata?.creatorId;

        if (creatorId && account.details_submitted) {
          try {
            const creatorRef = db.collection("creators").doc(creatorId);
            await creatorRef.set(
              {
                stripeOnboardingComplete: true,
                lastUpdated: fieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            console.log(`Stripe onboarding complete for creator ${creatorId}`);
          } catch (error) {
            console.error("Error updating creator onboarding status:", error);
          }
        }
      } else if (event.type === "charge.refunded") {
        await handleChargeRefunded(
          event.id,
          event.data.object as Stripe.Charge,
          db,
          fieldValue
        );
      } else if (
        event.type === "charge.dispute.created" ||
        event.type === "charge.dispute.closed"
      ) {
        await handleDisputeWebhook(
          event.type,
          event.data.object as Stripe.Dispute,
          db,
          fieldValue
        );
      }

      res.json({ received: true });
    }
  );

  const allowedOrigins = new Set<string>([
    "https://moneymeout.com",
    "https://www.moneymeout.com",
  ]);
  if (process.env.APP_URL) {
    try {
      allowedOrigins.add(new URL(process.env.APP_URL).origin);
    } catch {
      // Ignore malformed APP_URL
    }
  }
  if (process.env.NODE_ENV !== "production") {
    allowedOrigins.add("http://localhost:3000");
    allowedOrigins.add("http://localhost:5173");
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) {
          return callback(null, true);
        }
        if (allowedOrigins.has(origin)) {
          return callback(null, true);
        }
        return callback(new Error("Not allowed by CORS"));
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: "100kb" }));

  // Contact Form API
  app.post("/api/contact", contactLimiter, async (req, res) => {
    const { name, email, subject, message } = req.body;

    // Robust Validation
    if (!name || !email || !subject || !message) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: "Invalid email format" });
    }

    if (name.length > 100 || subject.length > 200 || message.length > 2000) {
      return res.status(400).json({ error: "Input exceeds allowed length" });
    }

    try {
      if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
        console.warn("Gmail credentials not configured. Storing contact message to Firestore.");
        const contactRef = adminDb.collection("contact_messages").doc();
        await contactRef.set({
          name,
          email,
          subject,
          message,
          timestamp: FieldValue.serverTimestamp(),
        });
        return res.json({ success: true });
      }

      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: process.env.GMAIL_USER,
          pass: process.env.GMAIL_APP_PASSWORD,
        },
      });

      const mailOptions = {
        from: `"${name}" <${email}>`,
        to: "contactcashmeout@gmail.com",
        subject: `[Contact Form] ${subject}`,
        text: `Name: ${name}\nEmail: ${email}\n\nMessage:\n${message}`,
        replyTo: email
      };

      await transporter.sendMail(mailOptions);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Email Error:", error);
      res.status(500).json({ error: "Failed to send email" });
    }
  });

  // Support Cloud Function root invocation with ?endpoint=channels / ?endpoint=search / ?endpoint=video
  const handleYouTubeEndpoint = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const { endpoint, q, ids, id, channelId, part, type, maxResults } = req.query;
    if (!endpoint) return next();

    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YOUTUBE_API_KEY environment variable is not set on the server." });
    }

    try {
      let targetUrl = "";
      if (endpoint === "channels") {
        const channelIds = (ids || id || "") as string;
        targetUrl = `https://www.googleapis.com/youtube/v3/channels?part=${encodeURIComponent((part || "snippet,statistics,brandingSettings") as string)}&id=${encodeURIComponent(channelIds)}&key=${apiKey}`;
      } else if (endpoint === "search") {
        if (channelId) {
          targetUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(channelId as string)}&order=date&type=video&maxResults=${encodeURIComponent((maxResults || "12") as string)}&key=${apiKey}`;
        } else {
          targetUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent((q || "") as string)}&type=${encodeURIComponent((type || "channel") as string)}&maxResults=${encodeURIComponent((maxResults || "12") as string)}&key=${apiKey}`;
        }
      } else {
        return res.status(400).json({ error: `Unsupported endpoint: ${endpoint}` });
      }

      const ytRes = await fetch(targetUrl);
      const ytData = await ytRes.json();
      return res.status(ytRes.status).json(ytData);
    } catch (err: any) {
      console.error("YouTube root proxy error:", err);
      return res.status(500).json({ error: err.message || "Proxy request failed" });
    }
  };

  app.get("/", handleYouTubeEndpoint);
  app.get("/youtubeApiProxy", handleYouTubeEndpoint);

  // YouTube API Proxy Endpoints using process.env.YOUTUBE_API_KEY or process.env.YOUTUBE_KEY
  app.get("/api/youtube/channels", async (req, res) => {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YOUTUBE_API_KEY environment variable is not set on the server." });
    }
    const { ids } = req.query;
    if (!ids) {
      return res.status(400).json({ error: "Missing required query parameter: ids" });
    }
    try {
      const url = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,brandingSettings&id=${encodeURIComponent(ids as string)}&key=${apiKey}`;
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) {
        return res.status(response.status).json(data);
      }
      res.json(data);
    } catch (error: any) {
      console.error("YouTube Proxy Error (Channels):", error);
      res.status(500).json({ error: error.message || "Failed to fetch YouTube channel details" });
    }
  });

  app.get("/api/youtube/search", async (req, res) => {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YOUTUBE_API_KEY environment variable is not set on the server." });
    }
    const { q } = req.query;
    if (!q) {
      return res.status(400).json({ error: "Missing required query parameter: q" });
    }
    try {
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(q as string)}&type=channel&maxResults=12&key=${apiKey}`;
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) {
        return res.status(response.status).json(data);
      }
      res.json(data);
    } catch (error: any) {
      console.error("YouTube Proxy Error (Search):", error);
      res.status(500).json({ error: error.message || "Failed to search YouTube creators" });
    }
  });

  app.get("/api/youtube/feed", async (req, res) => {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YOUTUBE_API_KEY environment variable is not set on the server." });
    }
    const { channelId } = req.query;
    if (!channelId) {
      return res.status(400).json({ error: "Missing required query parameter: channelId" });
    }
    try {
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(channelId as string)}&order=date&type=video&maxResults=12&key=${apiKey}`;
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) {
        return res.status(response.status).json(data);
      }
      res.json(data);
    } catch (error: any) {
      console.error("YouTube Proxy Error (Feed):", error);
      res.status(500).json({ error: error.message || "Failed to fetch YouTube feed" });
    }
  });

  // API Routes
  app.post("/api/create-payment-intent", requireAuth, paymentIntentLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = req.authUser!.uid;
    const { creator, amount, fanName, message, idempotencyKey: clientIdempotencyKey } = req.body;

    if (!creator || typeof creator.id !== "string" || !creator.id.trim() || creator.id.length > 128) {
      return res.status(400).json({ error: "Invalid or missing creator" });
    }

    const validAmount = parseValidUsdAmount(amount, MIN_PAYMENT_USD, MAX_PAYMENT_USD);
    if (validAmount === null) {
      return res.status(400).json({
        error: `Amount must be a valid USD number between $${MIN_PAYMENT_USD} and $${MAX_PAYMENT_USD} (max 2 decimal places).`,
      });
    }

    const cleanMessage = typeof message === "string" ? message.trim().slice(0, 500) : "";

    if (!process.env.STRIPE_SECRET_KEY) {
      return res.status(500).json({ error: "Stripe secret key (STRIPE_SECRET_KEY) environment variable is missing on the server." });
    }

    try {
      const creatorId = creator.id.trim();
      const [creatorSnap, userSnap] = await Promise.all([
        db.collection("creators").doc(creatorId).get(),
        db.collection("users").doc(uid).get(),
      ]);

      const creatorData = creatorSnap.exists ? creatorSnap.data() : null;
      const creatorStripeAccountId = creatorData?.stripeConnectAccountId;

      const verifiedFanName = (
        userSnap.data()?.name ||
        req.authUser?.name ||
        (typeof fanName === "string" ? fanName.trim() : "") ||
        "Anonymous"
      ).slice(0, 50);

      // Calculate 5% Platform Fee (in cents)
      const amountInCents = Math.round(validAmount * 100);
      const platformFeeInCents = Math.round(amountInCents * 0.05);

      const paymentIntentOptions: Stripe.PaymentIntentCreateParams = {
        amount: amountInCents,
        currency: "usd",
        automatic_payment_methods: {
          enabled: true,
        },
        metadata: {
          creatorId,
          creatorName: (creatorData?.name || (typeof creator.name === "string" ? creator.name : "Creator")).slice(0, 100),
          creatorHandle: (creatorData?.handle || (typeof creator.handle === "string" ? creator.handle : "")).slice(0, 50),
          creatorAvatar: (creatorData?.avatarUrl || (typeof creator.avatarUrl === "string" ? creator.avatarUrl : "")).slice(0, 500),
          amount: validAmount.toFixed(2),
          fanName: verifiedFanName,
          fanId: uid,
          message: cleanMessage,
        },
      };

      // If the creator has a linked Stripe account, we use the 5% platform fee logic
      if (creatorStripeAccountId && creatorData?.stripeOnboardingComplete) {
        paymentIntentOptions.application_fee_amount = platformFeeInCents;
        paymentIntentOptions.transfer_data = {
          destination: creatorStripeAccountId,
        };
      }

      const headerKey = req.headers["idempotency-key"];
      const rawClientKey =
        typeof clientIdempotencyKey === "string" && clientIdempotencyKey.trim()
          ? clientIdempotencyKey.trim()
          : typeof headerKey === "string" && headerKey.trim()
            ? headerKey.trim()
            : null;

      const timeBucket = Math.floor(Date.now() / 15_000);
      const idempotencyKey =
        rawClientKey && rawClientKey.length <= 255
          ? `pi_${uid}_${rawClientKey}`.slice(0, 255)
          : `pi_${crypto
              .createHash("sha256")
              .update(`${uid}:${creatorId}:${amountInCents}:${cleanMessage}:${timeBucket}`)
              .digest("hex")}`;

      const paymentIntent = await stripeProvider().paymentIntents.create(paymentIntentOptions, {
        idempotencyKey,
      });

      res.json({ clientSecret: paymentIntent.client_secret });
    } catch (error: any) {
      console.error("Stripe Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Strictly protected client confirmation fallback (requires auth + ownership + Stripe metadata as sole source of truth)
  app.post("/api/confirm-payment", requireAuth, confirmPaymentLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = req.authUser!.uid;
    const { paymentIntentId } = req.body;

    if (typeof paymentIntentId !== "string" || !paymentIntentId.startsWith("pi_") || paymentIntentId.length > 128) {
      return res.status(400).json({ error: "Invalid or missing paymentIntentId" });
    }

    try {
      // Retrieve PaymentIntent directly from Stripe — sole source of truth
      const paymentIntent = await stripeProvider().paymentIntents.retrieve(paymentIntentId);

      if (paymentIntent.status !== "succeeded") {
        return res.status(400).json({ error: "Payment has not succeeded" });
      }

      if (paymentIntent.currency !== "usd") {
        return res.status(400).json({ error: "Unsupported payment currency" });
      }

      const metadata = paymentIntent.metadata || {};
      const creatorId = metadata.creatorId;
      if (!creatorId) {
        return res.status(400).json({ error: "PaymentIntent is missing creatorId metadata" });
      }

      // Verify caller is either the paying fan or the claimed creator
      let isAuthorized = metadata.fanId === uid;
      if (!isAuthorized) {
        const userSnap = await db.collection("users").doc(uid).get();
        if (userSnap.exists && userSnap.data()?.claimedCreator?.id === creatorId) {
          isAuthorized = true;
        }
      }
      if (!isAuthorized) {
        return res.status(403).json({ error: "Forbidden: You are not authorized to confirm this payment" });
      }

      const verifiedCents =
        paymentIntent.amount_received > 0
          ? paymentIntent.amount_received
          : paymentIntent.amount;
      const verifiedAmount = verifiedCents / 100;
      if (verifiedAmount <= 0) {
        return res.status(400).json({ error: "Invalid payment amount" });
      }

      // Webhook (/api/webhook) is the sole balance-crediting path.
      // This endpoint only verifies Stripe status & ownership without crediting balances.
      const donationSnap = await db
        .collection("creators")
        .doc(creatorId)
        .collection("donations")
        .doc(paymentIntent.id)
        .get();

      res.json({
        success: true,
        verified: true,
        credited: donationSnap.exists,
        status: paymentIntent.status,
      });
    } catch (error: any) {
      console.error("Confirm Payment Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Endpoint to get all payouts for a fan/user, auto-syncing missing receipts from creator donations
  app.get("/api/users/:userId/payouts", requireAuth, payoutsReadLimiter, async (req: AuthenticatedRequest, res) => {
    const userId = req.params.userId as string;
    if (!userId) return res.status(400).json({ error: "Missing userId" });

    if (req.authUser!.uid !== userId) {
      return res.status(403).json({ error: "Forbidden: Cannot access another user's payouts" });
    }

    try {
      // 1. Fetch existing payouts from users/{userId}/payouts
      const payoutsRef = db.collection("users").doc(userId).collection("payouts");
      const payoutsSnap = await payoutsRef.get();
      const existingPayoutMap = new Map<string, any>();

      payoutsSnap.forEach((docSnap) => {
        existingPayoutMap.set(docSnap.id, docSnap.data());
      });

      // 2. Query all creator donations where fanId == userId to discover any unsynced receipts
      try {
        const donationsSnap = await db
          .collectionGroup("donations")
          .where("fanId", "==", userId)
          .get();

        for (const donDoc of donationsSnap.docs) {
          const data = donDoc.data();
          const pId = data.stripePaymentIntentId || donDoc.id;
          if (!existingPayoutMap.has(pId)) {
            const creatorDocRef = donDoc.ref.parent.parent;
            const creatorId = creatorDocRef ? creatorDocRef.id : (data.creatorId || "unknown");

            let creatorName = data.creatorName || "Creator";
            if (creatorName === "Creator" && creatorDocRef) {
              const cSnap = await creatorDocRef.get();
              if (cSnap.exists && cSnap.data()?.name) {
                creatorName = cSnap.data()?.name;
              }
            }

            const newPayoutData = {
              amount: data.amount || 0,
              creatorName: creatorName,
              creatorId: creatorId,
              timestamp: data.timestamp || fieldValue.serverTimestamp(),
              stripePaymentIntentId: pId,
            };

            await payoutsRef.doc(pId).set(newPayoutData, { merge: true });
            existingPayoutMap.set(pId, newPayoutData);
          }
        }
      } catch (err) {
        console.warn("Could not sync collectionGroup donations for fan:", err);
      }

      // 3. Format response
      const payouts = Array.from(existingPayoutMap.entries()).map(([id, data]) => ({
        id,
        amount: data.amount || 0,
        creatorName: data.creatorName || "Creator",
        creatorId: data.creatorId || "",
        timestamp: data.timestamp?.toDate ? data.timestamp.toDate() : new Date(data.timestamp || Date.now()),
      }));

      payouts.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
      const totalPayouts = payouts.reduce((sum, p) => sum + p.amount, 0);

      res.json({ payouts, totalPayouts });
    } catch (error: any) {
      console.error("Error fetching user payouts:", error);
      res.status(500).json({ error: error.message || "Failed to fetch user payouts" });
    }
  });

  // Endpoint to get creator balance (public)
  app.get("/api/creators/:id/balance", async (req, res) => {
    try {
      const creatorSnap = await db.collection("creators").doc(req.params.id).get();
      if (!creatorSnap.exists) {
        return res.json({ balance: 0 });
      }
      res.json({ balance: creatorSnap.data()?.balance || 0 });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Create a Stripe Connect account and return an onboarding link
  app.post("/api/auth/stripe/onboard", requireAuth, onboardLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const userSnap = await db.collection("users").doc(uid).get();
      if (!userSnap.exists) {
        return res.status(404).json({ error: "User profile not found" });
      }

      const userData = userSnap.data();
      const creatorId = userData?.claimedCreator?.id;
      if (!creatorId) {
        return res.status(403).json({ error: "No claimed creator channel associated with this account" });
      }

      const creatorRef = db.collection("creators").doc(creatorId);
      const creatorSnap = await creatorRef.get();
      if (!creatorSnap.exists) {
        return res.status(404).json({ error: "Creator not found" });
      }

      const creatorData = creatorSnap.data();
      if (creatorData?.ownerUid && creatorData.ownerUid !== uid) {
        return res.status(403).json({ error: "Forbidden: You do not own this creator profile" });
      }

      const verifiedEmail = req.authUser!.email || userData?.email || undefined;
      let accountId = creatorData?.stripeConnectAccountId;

      if (!accountId) {
        const account = await stripeProvider().accounts.create(
          {
            type: "express",
            email: verifiedEmail,
            capabilities: {
              transfers: { requested: true },
            },
            metadata: { creatorId, ownerUid: uid },
          },
          {
            idempotencyKey: `acct_create_${creatorId}`,
          }
        );
        accountId = account.id;
        await creatorRef.update({
          stripeConnectAccountId: accountId,
          ownerUid: creatorData?.ownerUid || uid,
          lastUpdated: fieldValue.serverTimestamp(),
        });
      }

      const appBaseUrl = process.env.APP_URL || "https://moneymeout.com";
      const accountLink = await stripeProvider().accountLinks.create({
        account: accountId,
        refresh_url: `${appBaseUrl}/dashboard`,
        return_url: `${appBaseUrl}/dashboard?stripe_onboarding=success`,
        type: "account_onboarding",
      });

      res.json({ url: accountLink.url });
    } catch (error: any) {
      console.error("Stripe Onboarding Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Handle withdrawals
  app.post("/api/withdraw", requireAuth, withdrawLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const validAmount = parseValidUsdAmount(req.body.amount, MIN_WITHDRAWAL_USD, MAX_WITHDRAWAL_USD);
      if (validAmount === null) {
        return res.status(400).json({
          error: `Withdrawal amount must be a valid USD number between $${MIN_WITHDRAWAL_USD} and $${MAX_WITHDRAWAL_USD} (max 2 decimal places).`,
        });
      }

      const userSnap = await db.collection("users").doc(uid).get();
      if (!userSnap.exists) {
        return res.status(404).json({ error: "User profile not found" });
      }
      const creatorId = userSnap.data()?.claimedCreator?.id;
      if (!creatorId) {
        return res.status(403).json({ error: "No claimed creator channel associated with this account" });
      }

      const creatorRef = db.collection("creators").doc(creatorId);
      const withdrawalRef = creatorRef.collection("withdrawals").doc();

      let accountId = "";
      let creatorName = "Creator";

      // Phase 1: Atomically verify ownership, balance, and reserve funds before calling Stripe
      await db.runTransaction(async (transaction) => {
        const creatorSnap = await transaction.get(creatorRef);
        if (!creatorSnap.exists) throw new Error("Creator not found");

        const creatorData = creatorSnap.data();
        if (creatorData?.ownerUid && creatorData.ownerUid !== uid) {
          throw new Error("Forbidden: You do not own this creator profile");
        }

        const currentBalance = creatorData?.balance || 0;
        accountId = creatorData?.stripeConnectAccountId || "";
        const onboardingComplete = Boolean(creatorData?.stripeOnboardingComplete);
        creatorName = creatorData?.name || "Creator";

        if (validAmount > currentBalance) throw new Error("Insufficient balance");
        if (!accountId || !onboardingComplete) {
          throw new Error("Stripe account not linked or onboarding incomplete");
        }

        transaction.update(creatorRef, {
          balance: Number((currentBalance - validAmount).toFixed(2)),
          lastUpdated: fieldValue.serverTimestamp(),
        });

        transaction.set(withdrawalRef, {
          amount: validAmount,
          status: "processing",
          requestedByUid: uid,
          timestamp: fieldValue.serverTimestamp(),
        });
      });

      // Phase 2: Execute Stripe transfer with deterministic idempotency key
      let transfer: Stripe.Transfer;
      try {
        transfer = await stripeProvider().transfers.create(
          {
            amount: Math.round(validAmount * 100),
            currency: "usd",
            destination: accountId,
            description: `Withdrawal for ${creatorName}`,
            metadata: { creatorId, uid, withdrawalId: withdrawalRef.id },
          },
          {
            idempotencyKey: `withdraw_${creatorId}_${withdrawalRef.id}`,
          }
        );
      } catch (stripeErr: any) {
        // Compensate: restore reserved balance if Stripe transfer failed
        await db.runTransaction(async (transaction) => {
          transaction.update(creatorRef, {
            balance: fieldValue.increment(validAmount),
            lastUpdated: fieldValue.serverTimestamp(),
          });
          transaction.update(withdrawalRef, {
            status: "failed",
            error: stripeErr?.message || "Stripe transfer failed",
          });
        });
        throw stripeErr;
      }

      // Phase 3: Finalize withdrawal & notification
      const notificationRef = creatorRef.collection("notifications").doc();
      const batch = db.batch();
      batch.update(withdrawalRef, {
        status: "completed",
        stripeTransferId: transfer.id,
      });
      batch.set(notificationRef, {
        type: "withdrawal",
        title: "Withdrawal Successful",
        content: `You have successfully withdrawn $${validAmount.toFixed(2)} to your linked Stripe account.`,
        amount: validAmount,
        isRead: false,
        timestamp: fieldValue.serverTimestamp(),
      });
      await batch.commit();

      res.json({ success: true });
    } catch (error: any) {
      console.error("Withdrawal Error:", error);
      const msg = error?.message || "Withdrawal failed";
      const status = msg.startsWith("Forbidden")
        ? 403
        : msg === "Insufficient balance" || msg.includes("not linked")
          ? 400
          : 500;
      res.status(status).json({ error: msg });
    }
  });

  // Catch-all for unhandled API routes (prevents returning index.html for API calls)
  app.all("/api/*all", (req, res) => {
    res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.path}` });
  });
}

export function createApiApp(deps: ServerDeps = {}) {
  const apiApp = express();
  configureApiRoutes(apiApp, deps);
  return apiApp;
}

async function startServer() {
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  configureApiRoutes(app);

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    try {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } catch (err) {
      console.warn("Vite middleware skipped:", err);
    }
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.use((req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  if (!process.env.FUNCTION_TARGET) {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }
}

if (process.env.NODE_ENV !== "test" && !process.env.MONEYMEOUT_DISABLE_AUTOSTART) {
  startServer();
}

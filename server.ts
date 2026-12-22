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
const PLATFORM_FEE_RATE = 0.05; // 5% platform fee
const STRIPE_PERCENT_RATE = 0.029; // 2.9% standard US Stripe card rate
const STRIPE_FIXED_CENTS = 30; // $0.30 standard US Stripe fixed fee

export interface PaymentBreakdown {
  tipCents: number;
  chargeCents: number;
  platformFeeCents: number;
  stripeFeeCents: number;
  creatorNetCents: number;
  coverFees: boolean;
  tipAmount: number;
  grossAmount: number;
  platformFee: number;
  stripeFee: number;
  creatorNetAmount: number;
}

export function calculatePaymentBreakdown(tipAmountUsd: number, coverFees = false): PaymentBreakdown {
  const tipCents = Math.round(tipAmountUsd * 100);
  const platformFeeCents = Math.round(tipCents * PLATFORM_FEE_RATE);

  let chargeCents: number;
  let stripeFeeCents: number;
  let creatorNetCents: number;

  if (coverFees) {
    creatorNetCents = tipCents;
    chargeCents = Math.ceil((tipCents + platformFeeCents + STRIPE_FIXED_CENTS) / (1 - STRIPE_PERCENT_RATE));
    stripeFeeCents = Math.max(0, chargeCents - creatorNetCents - platformFeeCents);
  } else {
    chargeCents = tipCents;
    stripeFeeCents = Math.round(chargeCents * STRIPE_PERCENT_RATE) + STRIPE_FIXED_CENTS;
    creatorNetCents = Math.max(0, chargeCents - platformFeeCents - stripeFeeCents);
  }

  return {
    tipCents,
    chargeCents,
    platformFeeCents,
    stripeFeeCents,
    creatorNetCents,
    coverFees,
    tipAmount: Number((tipCents / 100).toFixed(2)),
    grossAmount: Number((chargeCents / 100).toFixed(2)),
    platformFee: Number((platformFeeCents / 100).toFixed(2)),
    stripeFee: Number((stripeFeeCents / 100).toFixed(2)),
    creatorNetAmount: Number((creatorNetCents / 100).toFixed(2)),
  };
}

function resolveVerifiedBreakdown(
  verifiedChargeCents: number,
  metadata: Record<string, string | undefined>
): PaymentBreakdown {
  const coverFees = metadata?.coverFees === "true";
  if (coverFees && metadata?.tipCents) {
    const parsedTipCents = parseInt(metadata.tipCents, 10);
    if (Number.isInteger(parsedTipCents) && parsedTipCents >= MIN_PAYMENT_USD * 100 && parsedTipCents <= MAX_PAYMENT_USD * 100) {
      const expected = calculatePaymentBreakdown(parsedTipCents / 100, true);
      if (verifiedChargeCents >= expected.chargeCents) {
        return {
          ...expected,
          chargeCents: verifiedChargeCents,
          grossAmount: Number((verifiedChargeCents / 100).toFixed(2)),
        };
      }
    }
  }
  return calculatePaymentBreakdown(verifiedChargeCents / 100, false);
}

function sanitizeHttpUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "";
  let trimmed = rawUrl.trim();
  if (trimmed.startsWith("//")) trimmed = "https:" + trimmed;
  if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) return "";
  return trimmed.slice(0, 2048);
}

function normalizeHandle(rawHandle: unknown, fallbackId: string): { handle: string; handleLower: string } {
  const raw = (typeof rawHandle === "string" ? rawHandle.trim() : "") || fallbackId;
  const withoutAt = raw.replace(/^@+/, "").trim();
  const safeSlug = withoutAt || fallbackId;
  const handle = `@${safeSlug}`.slice(0, 50);
  const handleLower = handle.replace(/^@/, "").toLowerCase();
  return { handle, handleLower };
}

function toPublicCreatorProfile(id: string, data: Record<string, any>) {
  return {
    id,
    name: data.name || "Creator",
    handle: data.handle || `@${id}`,
    subscribers: typeof data.subscribers === "number" ? data.subscribers : 0,
    description: data.description || "",
    avatarUrl: data.avatarUrl || "",
    bannerUrl: data.bannerUrl || "",
    balance: Number(data.balance || 0),
    totalEarnings: Number(data.totalEarnings || 0),
    verified: Boolean(data.verified),
    claimed: Boolean(data.ownerUid),
    stripeOnboardingComplete: Boolean(data.stripeOnboardingComplete),
    goalTitle: typeof data.goalTitle === "string" ? data.goalTitle : "",
    goalAmount: typeof data.goalAmount === "number" ? data.goalAmount : 0,
  };
}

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
  fetchImpl?: typeof fetch;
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

function createOptionalAuth(authService: Pick<typeof adminAuth, "verifyIdToken">) {
  return async function optionalAuth(
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction
  ) {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return next();
    }
    if (!authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Invalid Authorization header" });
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
      console.error("Optional Firebase ID token verification failed:", err?.message || err);
      return res.status(401).json({ error: "Invalid or expired authentication token" });
    }
  };
}

interface VerifiedYouTubeChannel {
  id: string;
  name: string;
  handle: string;
  handleLower: string;
  subscribers: number;
  description: string;
  avatarUrl: string;
  bannerUrl: string;
}

async function fetchOwnedYouTubeChannels(
  googleAccessToken: string,
  authUser: DecodedIdToken,
  fetchFn: typeof fetch
): Promise<{ channels: VerifiedYouTubeChannel[]; error?: string; status?: number }> {
  if (typeof googleAccessToken !== "string" || !googleAccessToken.trim() || googleAccessToken.length > 4096) {
    return { channels: [], error: "Missing or invalid Google OAuth access token", status: 400 };
  }
  const cleanToken = googleAccessToken.trim();

  // 1. Validate Google OAuth token & required YouTube scope
  const tokenInfoRes = await fetchFn(
    `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(cleanToken)}`
  );
  if (!tokenInfoRes.ok) {
    return { channels: [], error: "Google OAuth token is invalid or expired. Please sign in again.", status: 401 };
  }
  const tokenInfo: any = await tokenInfoRes.json();
  const scopeStr = typeof tokenInfo?.scope === "string" ? tokenInfo.scope : "";
  const hasYouTubeScope =
    scopeStr.includes("https://www.googleapis.com/auth/youtube.readonly") ||
    scopeStr.includes("https://www.googleapis.com/auth/youtube");
  if (!hasYouTubeScope) {
    return {
      channels: [],
      error: "YouTube read-only permission was not granted. Please approve YouTube channel access to verify ownership.",
      status: 403,
    };
  }

  // Ensure token email matches authenticated user email (skipping YouTube Brand Account synthetic emails)
  const tokenEmail = typeof tokenInfo?.email === "string" ? tokenInfo.email.trim().toLowerCase() : "";
  const authEmail = typeof authUser?.email === "string" ? authUser.email.trim().toLowerCase() : "";
  if (
    tokenEmail &&
    authEmail &&
    !tokenEmail.endsWith("@pages.plusgoogle.com") &&
    tokenEmail !== authEmail
  ) {
    return {
      channels: [],
      error: "Google OAuth token does not match the signed-in account.",
      status: 403,
    };
  }

  // 2. Fetch channels genuinely owned by this OAuth token
  const ytRes = await fetchFn(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,brandingSettings&mine=true&maxResults=25",
    {
      headers: {
        Authorization: `Bearer ${cleanToken}`,
      },
    }
  );
  if (!ytRes.ok) {
    return {
      channels: [],
      error: "Could not verify YouTube channel ownership with Google. Please try again.",
      status: ytRes.status === 401 || ytRes.status === 403 ? 403 : 502,
    };
  }
  const ytData: any = await ytRes.json();
  const items = Array.isArray(ytData?.items) ? ytData.items : [];

  const channels: VerifiedYouTubeChannel[] = items
    .filter((item: any) => typeof item?.id === "string" && item.id.trim().length > 0 && item.id.trim().length <= 128)
    .map((item: any) => {
      const id = item.id.trim();
      const { handle, handleLower } = normalizeHandle(item.snippet?.customUrl, id);
      const rawBanner = item.brandingSettings?.image?.bannerExternalUrl;
      const bannerUrl = sanitizeHttpUrl(
        rawBanner ? `${rawBanner}=w1707-fcrop64=1,00005a57ffffa5a8-k-c0xffffffff-no-nd-rj` : ""
      );
      const avatarUrl = sanitizeHttpUrl(
        item.snippet?.thumbnails?.high?.url || item.snippet?.thumbnails?.default?.url || ""
      );
      return {
        id,
        name: String(item.snippet?.title || "Creator").trim().slice(0, 100) || "Creator",
        handle,
        handleLower,
        subscribers: Math.max(0, parseInt(String(item.statistics?.subscriberCount || "0"), 10) || 0),
        description: String(item.snippet?.description || "").slice(0, 5000),
        avatarUrl,
        bannerUrl,
      };
    });

  return { channels };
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
  breakdown: PaymentBreakdown,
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
    const netAmount = breakdown.creatorNetAmount;

    if (netAmount <= 0) {
      console.warn(`Skipping zero-net payment ${paymentIntentId} for creator ${creatorId}`);
      return;
    }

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
          balance: Number((currentBalance + netAmount).toFixed(2)),
          totalEarnings: Number((currentTotalEarnings + netAmount).toFixed(2)),
          lastUpdated: fieldValue.serverTimestamp(),
          name: metadata?.creatorName || creatorDoc.data()?.name || "Unknown Creator",
          handle: metadata?.creatorHandle || creatorDoc.data()?.handle || "",
          avatarUrl: metadata?.creatorAvatar || creatorDoc.data()?.avatarUrl || "",
        },
        { merge: true }
      );

      // Log the donation using the Payment Intent ID as the unique Doc ID
      transaction.set(donationRef, {
        amount: netAmount,
        tipAmount: breakdown.tipAmount,
        grossAmount: breakdown.grossAmount,
        platformFee: breakdown.platformFee,
        stripeFee: breakdown.stripeFee,
        coverFees: breakdown.coverFees,
        fanName: fanName,
        fanId: effectiveFanId,
        message: message,
        timestamp: fieldValue.serverTimestamp(),
        stripePaymentIntentId: paymentIntentId,
      });

      // Log payout receipt under the fan's user profile so signed-in fans can view their total support
      if (effectiveFanId) {
        const payoutRef = db
          .collection("users")
          .doc(effectiveFanId)
          .collection("payouts")
          .doc(paymentIntentId);
        transaction.set(payoutRef, {
          amount: breakdown.grossAmount,
          creatorName: metadata?.creatorName || "Creator",
          creatorId: creatorId,
          timestamp: fieldValue.serverTimestamp(),
          stripePaymentIntentId: paymentIntentId,
        });
      }

      // Create a notification for the creator
      transaction.set(notificationRef, {
        type: "donation",
        title: "New Support!",
        content: `${fanName} sent you $${netAmount.toFixed(2)} net ($${breakdown.tipAmount.toFixed(2)} tip)`,
        message: message,
        amount: netAmount,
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
              amount: breakdown.grossAmount,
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
      `Successfully credited creator ${creatorId} by $${netAmount.toFixed(2)} net (gross $${breakdown.grossAmount.toFixed(2)})`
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
    const originalNet = Number(donationSnap.data()?.amount || totalRefundedUsd);
    const originalGross = Number(donationSnap.data()?.grossAmount || originalNet || totalRefundedUsd);
    const proportionalRefunded =
      donationSnap.exists && originalGross > 0
        ? Math.min(originalNet, Number(((totalRefundedUsd / originalGross) * originalNet).toFixed(2)))
        : totalRefundedUsd;
    const deltaUsd = Number((proportionalRefunded - previouslyRefunded).toFixed(2));
    if (deltaUsd <= 0) return;

    const currentBalance = Number(creatorSnap.data()?.balance || 0);
    const currentTotalEarnings = Number(creatorSnap.data()?.totalEarnings || 0);

    transaction.update(creatorRef, {
      balance: Number((currentBalance - deltaUsd).toFixed(2)),
      totalEarnings: Number(Math.max(0, currentTotalEarnings - deltaUsd).toFixed(2)),
      lastUpdated: fieldValue.serverTimestamp(),
    });

    if (donationSnap.exists) {
      transaction.update(donationRef, {
        refundedAmount: proportionalRefunded,
        refunded: proportionalRefunded >= originalNet,
        lastUpdated: fieldValue.serverTimestamp(),
      });
    }

    transaction.set(refundRef, {
      eventId,
      chargeId: charge.id,
      paymentIntentId,
      amount: deltaUsd,
      grossRefunded: totalRefundedUsd,
      totalRefunded: proportionalRefunded,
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
  const fetchFn = deps.fetchImpl || fetch;
  const requireAuth = createRequireAuth(authService);
  const optionalAuth = createOptionalAuth(authService);

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  // App-level IP blocklist (configurable via BLOCKED_IPS comma-separated env var)
  const defaultBlockedIps = ["194.48.154.38"];
  const envBlockedIps = (process.env.BLOCKED_IPS || "")
    .split(",")
    .map((ip) => ip.trim())
    .filter(Boolean);
  const blockedIps = new Set<string>([...defaultBlockedIps, ...envBlockedIps]);

  const getClientIp = (req: express.Request): string => {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      return xff.split(",")[0].trim();
    }
    return (req.ip || "").replace(/^::ffff:/, "");
  };

  app.use((req, res, next) => {
    const clientIp = getClientIp(req);
    if (clientIp && blockedIps.has(clientIp)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    next();
  });

  // Security headers for all responses
  app.use((req, res, next) => {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' https://js.stripe.com https://apis.google.com https://www.gstatic.com",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' https://api.stripe.com https://*.googleapis.com https://*.firebaseio.com https://*.cloudfunctions.net wss://*.firebaseio.com",
        "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://cash-me-out-2.firebaseapp.com https://accounts.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
      ].join("; ")
    );
    next();
  });

  // Global per-IP rate limiter (excludes Stripe webhook)
  const globalLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    keyGenerator: (req) => getClientIp(req) || "unknown",
    message: "Too many requests. Please slow down and try again shortly.",
  });
  app.use((req, res, next) => {
    if (req.path === "/api/webhook") return next();
    return globalLimiter(req as AuthenticatedRequest, res, next);
  });

  const youtubeLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyGenerator: (req) => getClientIp(req) || "unknown",
    message: "Too many YouTube requests. Please wait a minute and try again.",
  });

  const paymentIntentLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    keyGenerator: (req) => req.authUser?.uid || getClientIp(req) || "unknown",
    message: "Too many payment attempts. Please wait a minute and try again.",
  });

  const confirmPaymentLimiter = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 15,
    keyGenerator: (req) => req.authUser?.uid || getClientIp(req) || "unknown",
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

          if (verifiedCents > 0) {
            const breakdown = resolveVerifiedBreakdown(verifiedCents, metadata);
            const creatorId = metadata.creatorId;
            const message = metadata.message || "";
            const fanName = metadata.fanName || "Supporter";
            const fanId = metadata.fanId || null;

            await updateCreatorBalanceAndNotify(
              creatorId,
              breakdown,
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
        return callback(null, false);
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: "100kb" }));

  // Contact Form API
  app.post("/api/contact", contactLimiter, async (req, res) => {
    const { name, email, subject, message } = req.body || {};

    // Robust Type & Presence Validation
    if (
      typeof name !== "string" ||
      typeof email !== "string" ||
      typeof subject !== "string" ||
      typeof message !== "string"
    ) {
      return res.status(400).json({ error: "Invalid or missing required fields" });
    }

    const cleanName = name.replace(/[\r\n]+/g, " ").trim();
    const cleanEmail = email.replace(/[\r\n]+/g, "").trim();
    const cleanSubject = subject.replace(/[\r\n]+/g, " ").trim();
    const cleanMessage = message.trim();

    if (!cleanName || !cleanEmail || !cleanSubject || !cleanMessage) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail) || cleanEmail.length > 256) {
      return res.status(400).json({ error: "Invalid email format" });
    }

    if (cleanName.length > 100 || cleanSubject.length > 200 || cleanMessage.length > 2000) {
      return res.status(400).json({ error: "Input exceeds allowed length" });
    }

    try {
      if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
        console.warn("Gmail credentials not configured. Storing contact message to Firestore.");
        const contactRef = db.collection("contact_messages").doc();
        await contactRef.set({
          name: cleanName,
          email: cleanEmail,
          subject: cleanSubject,
          message: cleanMessage,
          timestamp: fieldValue.serverTimestamp(),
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
        from: `"Money Me Out Contact" <${process.env.GMAIL_USER}>`,
        to: "contactcashmeout@gmail.com",
        subject: `[Contact Form] ${cleanSubject}`,
        text: `Name: ${cleanName}\nEmail: ${cleanEmail}\n\nMessage:\n${cleanMessage}`,
        replyTo: cleanEmail,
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
      return res.status(500).json({ error: "YouTube proxy is not configured." });
    }

    const parsedMax = Math.min(Math.max(parseInt(String(maxResults || "12"), 10) || 12, 1), 25);

    try {
      let targetUrl = "";
      if (endpoint === "channels") {
        const channelIds = String(ids || id || "").trim();
        if (!channelIds || channelIds.length > 512) {
          return res.status(400).json({ error: "Invalid channel ids" });
        }
        const safePart = String(part || "snippet,statistics,brandingSettings").slice(0, 100);
        targetUrl = `https://www.googleapis.com/youtube/v3/channels?part=${encodeURIComponent(safePart)}&id=${encodeURIComponent(channelIds)}&key=${apiKey}`;
      } else if (endpoint === "search") {
        if (channelId) {
          const safeChannelId = String(channelId).trim();
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(safeChannelId)) {
            return res.status(400).json({ error: "Invalid channelId" });
          }
          targetUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(safeChannelId)}&order=date&type=video&maxResults=${parsedMax}&key=${apiKey}`;
        } else {
          const safeQ = String(q || "").trim();
          if (!safeQ || safeQ.length > 200) {
            return res.status(400).json({ error: "Invalid search query" });
          }
          const safeType = type === "video" ? "video" : "channel";
          targetUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(safeQ)}&type=${safeType}&maxResults=${parsedMax}&key=${apiKey}`;
        }
      } else {
        return res.status(400).json({ error: "Unsupported endpoint" });
      }

      const ytRes = await fetch(targetUrl);
      const ytData = await ytRes.json();
      return res.status(ytRes.status).json(ytData);
    } catch (err: any) {
      console.error("YouTube root proxy error:", err);
      return res.status(500).json({ error: "Proxy request failed" });
    }
  };

  app.get("/", (req, res, next) => (req.query.endpoint ? youtubeLimiter(req as AuthenticatedRequest, res, () => handleYouTubeEndpoint(req, res, next)) : next()));
  app.get("/youtubeApiProxy", youtubeLimiter, handleYouTubeEndpoint);

  // YouTube API Proxy Endpoints using process.env.YOUTUBE_API_KEY or process.env.YOUTUBE_KEY
  app.get("/api/youtube/channels", youtubeLimiter, async (req, res) => {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YouTube proxy is not configured." });
    }
    const ids = typeof req.query.ids === "string" ? req.query.ids.trim() : "";
    if (!ids || ids.length > 512) {
      return res.status(400).json({ error: "Invalid or missing query parameter: ids" });
    }
    try {
      const url = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,brandingSettings&id=${encodeURIComponent(ids)}&key=${apiKey}`;
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) {
        return res.status(response.status).json(data);
      }
      res.json(data);
    } catch (error: any) {
      console.error("YouTube Proxy Error (Channels):", error);
      res.status(500).json({ error: "Failed to fetch YouTube channel details" });
    }
  });

  app.get("/api/youtube/search", youtubeLimiter, async (req, res) => {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YouTube proxy is not configured." });
    }
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!q || q.length > 200) {
      return res.status(400).json({ error: "Invalid or missing query parameter: q" });
    }
    try {
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(q)}&type=channel&maxResults=12&key=${apiKey}`;
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) {
        return res.status(response.status).json(data);
      }
      res.json(data);
    } catch (error: any) {
      console.error("YouTube Proxy Error (Search):", error);
      res.status(500).json({ error: "Failed to search YouTube creators" });
    }
  });

  app.get("/api/youtube/feed", youtubeLimiter, async (req, res) => {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.YOUTUBE_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: "YouTube proxy is not configured." });
    }
    const channelId = typeof req.query.channelId === "string" ? req.query.channelId.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(channelId)) {
      return res.status(400).json({ error: "Invalid or missing query parameter: channelId" });
    }
    try {
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&channelId=${encodeURIComponent(channelId)}&order=date&type=video&maxResults=12&key=${apiKey}`;
      const response = await fetch(url);
      const data = await response.json();
      if (!response.ok) {
        return res.status(response.status).json(data);
      }
      res.json(data);
    } catch (error: any) {
      console.error("YouTube Proxy Error (Feed):", error);
      res.status(500).json({ error: "Failed to fetch YouTube feed" });
    }
  });

  // Verified YouTube OAuth: Fetch channels genuinely owned by the signed-in Google account
  app.post("/api/youtube/my-channels", requireAuth, onboardLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const { googleAccessToken } = req.body || {};
      const result = await fetchOwnedYouTubeChannels(googleAccessToken, req.authUser!, fetchFn);
      if (result.error) {
        return res.status(result.status || 400).json({ error: result.error });
      }
      res.json({ channels: result.channels });
    } catch (error: any) {
      console.error("YouTube OAuth my-channels error:", error);
      res.status(500).json({ error: "Failed to verify owned YouTube channels" });
    }
  });

  // Verified YouTube OAuth: Claim a creator channel only after server-side ownership proof
  app.post("/api/creators/claim", requireAuth, onboardLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const { googleAccessToken, channelId } = req.body || {};

      if (typeof channelId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(channelId.trim())) {
        return res.status(400).json({ error: "Invalid or missing channelId" });
      }
      const targetChannelId = channelId.trim();

      const verification = await fetchOwnedYouTubeChannels(googleAccessToken, req.authUser!, fetchFn);
      if (verification.error) {
        return res.status(verification.status || 400).json({ error: verification.error });
      }

      const ownedChannel = verification.channels.find((ch) => ch.id === targetChannelId);
      if (!ownedChannel) {
        return res.status(403).json({
          error: "Forbidden: Your Google account does not own this YouTube channel.",
        });
      }

      const userRef = db.collection("users").doc(uid);
      const creatorRef = db.collection("creators").doc(targetChannelId);
      let claimedProfile: any = null;

      await db.runTransaction(async (transaction) => {
        const [userSnap, creatorSnap] = await Promise.all([
          transaction.get(userRef),
          transaction.get(creatorRef),
        ]);

        const existingUser = userSnap.exists ? userSnap.data() : null;
        const existingClaimedId = existingUser?.claimedCreator?.id;
        if (existingClaimedId && existingClaimedId !== targetChannelId) {
          throw new Error("CONFLICT: This account already owns a different claimed channel.");
        }

        const existingCreator = creatorSnap.exists ? creatorSnap.data() : null;
        if (existingCreator?.ownerUid && existingCreator.ownerUid !== uid) {
          throw new Error("CONFLICT: This YouTube channel is already claimed by another user.");
        }

        const preservedDescription =
          existingCreator?.ownerUid === uid && typeof existingCreator?.description === "string" && existingCreator.description.trim()
            ? existingCreator.description
            : ownedChannel.description;

        const creatorWrite = {
          ownerUid: uid,
          verified: true,
          verifiedAt: fieldValue.serverTimestamp(),
          name: ownedChannel.name,
          handle: ownedChannel.handle,
          handleLower: ownedChannel.handleLower,
          subscribers: ownedChannel.subscribers,
          description: preservedDescription,
          avatarUrl: ownedChannel.avatarUrl,
          bannerUrl: ownedChannel.bannerUrl,
          balance: Number(existingCreator?.balance || 0),
          totalEarnings: Number(existingCreator?.totalEarnings || 0),
          stripeOnboardingComplete: Boolean(existingCreator?.stripeOnboardingComplete),
          lastUpdated: fieldValue.serverTimestamp(),
        };

        transaction.set(creatorRef, creatorWrite, { merge: true });

        const userClaimedCreator = {
          id: ownedChannel.id,
          name: ownedChannel.name,
          handle: ownedChannel.handle,
          subscribers: ownedChannel.subscribers,
          description: preservedDescription,
          avatarUrl: ownedChannel.avatarUrl,
          bannerUrl: ownedChannel.bannerUrl,
          balance: 0,
        };

        const resolvedEmail = (existingUser?.email || req.authUser?.email || "").trim();
        const resolvedName = (
          existingUser?.name ||
          req.authUser?.name ||
          (resolvedEmail ? resolvedEmail.split("@")[0] : "Creator")
        ).slice(0, 100);

        transaction.set(
          userRef,
          {
            uid,
            email: resolvedEmail,
            name: resolvedName,
            claimedCreator: userClaimedCreator,
          },
          { merge: true }
        );

        claimedProfile = {
          ...userClaimedCreator,
          verified: true,
          claimed: true,
          balance: creatorWrite.balance,
          totalEarnings: creatorWrite.totalEarnings,
          stripeOnboardingComplete: creatorWrite.stripeOnboardingComplete,
        };
      });

      res.json({ success: true, creator: claimedProfile });
    } catch (error: any) {
      const msg = error?.message || "Failed to claim YouTube channel";
      if (msg.startsWith("CONFLICT:")) {
        return res.status(409).json({ error: msg.replace(/^CONFLICT:\s*/, "") });
      }
      console.error("Creator claim error:", error);
      res.status(500).json({ error: msg });
    }
  });

  // Update authenticated verified creator's public profile (description + funding goal)
  app.patch("/api/creators/me", requireAuth, onboardLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const { description, goalTitle, goalAmount } = req.body || {};

      const creatorUpdates: Record<string, any> = {};
      const userCreatorUpdates: Record<string, any> = {};

      if (description !== undefined) {
        if (typeof description !== "string" || description.length > 5000) {
          return res.status(400).json({ error: "Description must be a string up to 5000 characters" });
        }
        creatorUpdates.description = description.trim();
        userCreatorUpdates["claimedCreator.description"] = description.trim();
      }

      if (goalTitle !== undefined) {
        if (typeof goalTitle !== "string" || goalTitle.length > 120) {
          return res.status(400).json({ error: "Goal title must be a string up to 120 characters" });
        }
        creatorUpdates.goalTitle = goalTitle.trim();
      }

      if (goalAmount !== undefined) {
        if (goalAmount === null || goalAmount === 0) {
          creatorUpdates.goalAmount = 0;
        } else if (typeof goalAmount === "number" && Number.isFinite(goalAmount) && goalAmount > 0 && goalAmount <= 1000000) {
          creatorUpdates.goalAmount = Number(goalAmount.toFixed(2));
        } else {
          return res.status(400).json({ error: "Goal amount must be a number between 0 and 1,000,000" });
        }
      }

      if (Object.keys(creatorUpdates).length === 0) {
        return res.status(400).json({ error: "No valid profile fields provided to update" });
      }

      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
      const creatorId = userSnap.data()?.claimedCreator?.id;
      if (!creatorId) {
        return res.status(403).json({ error: "No claimed creator channel associated with this account" });
      }

      const creatorRef = db.collection("creators").doc(creatorId);
      const creatorSnap = await creatorRef.get();
      if (!creatorSnap.exists || creatorSnap.data()?.ownerUid !== uid) {
        return res.status(403).json({ error: "Forbidden: You do not own this creator profile" });
      }

      const batch = db.batch();
      batch.update(creatorRef, {
        ...creatorUpdates,
        lastUpdated: fieldValue.serverTimestamp(),
      });
      if (Object.keys(userCreatorUpdates).length > 0) {
        batch.update(userRef, userCreatorUpdates);
      }
      await batch.commit();

      res.json({ success: true, updates: creatorUpdates });
    } catch (error: any) {
      console.error("Update creator profile error:", error);
      res.status(500).json({ error: error.message || "Failed to update profile" });
    }
  });

  // Public discovery: Verified creators on Money Me Out
  app.get("/api/creators/featured", youtubeLimiter, async (_req, res) => {
    try {
      const creatorsSnap = await db
        .collection("creators")
        .where("verified", "==", true)
        .limit(24)
        .get();
      const verifiedCreators = creatorsSnap.docs
        .map((d) => ({ id: d.id, data: d.data() || {} }))
        .filter(({ data }) => Boolean(data.ownerUid) && Boolean(data.verified))
        .sort((a, b) => Number(b.data.totalEarnings || 0) - Number(a.data.totalEarnings || 0))
        .slice(0, 12)
        .map(({ id, data }) => toPublicCreatorProfile(id, data));

      res.json({ creators: verifiedCreators });
    } catch (error: any) {
      console.error("Error fetching featured verified creators:", error);
      res.status(500).json({ error: "Failed to load verified creators" });
    }
  });

  // Public vanity handle lookup: GET /api/creators/by-handle/:handle
  app.get("/api/creators/by-handle/:handle", youtubeLimiter, async (req, res) => {
    const rawHandle = typeof req.params.handle === "string" ? decodeURIComponent(req.params.handle).trim() : "";
    const normalized = rawHandle.replace(/^@+/, "").toLowerCase();
    if (!/^[a-z0-9._-]{1,64}$/.test(normalized)) {
      return res.status(400).json({ error: "Invalid creator handle" });
    }

    try {
      let creatorsSnap = await db
        .collection("creators")
        .where("handleLower", "==", normalized)
        .limit(5)
        .get();

      let match = creatorsSnap.docs.find((d) => Boolean(d.data()?.ownerUid));

      // Fallback for legacy creator documents created before handleLower was indexed
      if (!match) {
        const legacySnap = await db
          .collection("creators")
          .where("handle", "==", `@${rawHandle.replace(/^@+/, "")}`)
          .limit(5)
          .get();
        match = legacySnap.docs.find((d) => Boolean(d.data()?.ownerUid));
      }

      if (!match) {
        return res.status(404).json({ claimed: false, verified: false, payoutsEnabled: false, creator: null });
      }

      const data = match.data() || {};
      res.json({
        claimed: Boolean(data.ownerUid),
        verified: Boolean(data.ownerUid) && Boolean(data.verified),
        payoutsEnabled: Boolean(data.stripeOnboardingComplete),
        creator: toPublicCreatorProfile(match.id, data),
      });
    } catch (error: any) {
      console.error("Error looking up creator by handle:", error);
      res.status(500).json({ error: "Failed to resolve creator handle" });
    }
  });

  // Public verified creator profile + claim/payout status lookup by ID
  app.get("/api/creators/:id/public", youtubeLimiter, async (req, res) => {
    const creatorId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(creatorId)) {
      return res.status(400).json({ error: "Invalid creator id" });
    }
    try {
      const creatorSnap = await db.collection("creators").doc(creatorId).get();
      if (!creatorSnap.exists) {
        return res.json({ claimed: false, verified: false, payoutsEnabled: false, creator: null });
      }
      const data = creatorSnap.data() || {};
      const claimed = Boolean(data.ownerUid);
      const verified = claimed && Boolean(data.verified);
      return res.json({
        claimed,
        verified,
        payoutsEnabled: claimed && Boolean(data.stripeOnboardingComplete),
        creator: claimed ? toPublicCreatorProfile(creatorId, data) : null,
      });
    } catch (error: any) {
      console.error("Error fetching public creator profile:", error);
      res.status(500).json({ error: "Failed to fetch creator status" });
    }
  });

  // API Routes — Supports both signed-in fans and frictionless guest checkout
  app.post("/api/create-payment-intent", optionalAuth, paymentIntentLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = req.authUser?.uid || null;
    const {
      creator,
      amount,
      coverFees,
      fanName,
      fanEmail,
      message,
      idempotencyKey: clientIdempotencyKey,
    } = req.body || {};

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
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const rawEmail =
      typeof fanEmail === "string" && fanEmail.trim()
        ? fanEmail.trim()
        : req.authUser?.email || "";
    const cleanFanEmail = rawEmail && emailRegex.test(rawEmail) && rawEmail.length <= 256 ? rawEmail : undefined;

    if (!process.env.STRIPE_SECRET_KEY) {
      return res.status(500).json({ error: "Stripe secret key (STRIPE_SECRET_KEY) environment variable is missing on the server." });
    }

    try {
      const creatorId = creator.id.trim();
      const [creatorSnap, userSnap] = await Promise.all([
        db.collection("creators").doc(creatorId).get(),
        uid ? db.collection("users").doc(uid).get() : Promise.resolve(null),
      ]);

      const creatorData = creatorSnap.exists ? creatorSnap.data() : null;
      if (!creatorData || !creatorData.ownerUid || !creatorData.verified) {
        return res.status(400).json({
          error: "This YouTube channel has not been claimed and verified on Money Me Out yet.",
        });
      }
      if (!creatorData.stripeConnectAccountId || !creatorData.stripeOnboardingComplete) {
        return res.status(400).json({
          error: "This creator has not finished connecting their Stripe payout account yet.",
        });
      }

      const verifiedFanName = (
        (typeof fanName === "string" && fanName.trim() ? fanName.trim() : "") ||
        userSnap?.data()?.name ||
        req.authUser?.name ||
        "Supporter"
      ).slice(0, 50);

      // Separate Charges & Transfers model:
      // Platform collects gross charge, credits exact net amount on webhook,
      // and transfers net balance on creator withdrawal (prevents double-payouts and negative fee margins).
      const breakdown = calculatePaymentBreakdown(validAmount, Boolean(coverFees));
      if (breakdown.creatorNetCents <= 0) {
        return res.status(400).json({ error: "Support amount is too small after processing fees." });
      }

      const paymentIntentOptions: Stripe.PaymentIntentCreateParams = {
        amount: breakdown.chargeCents,
        currency: "usd",
        automatic_payment_methods: {
          enabled: true,
        },
        ...(cleanFanEmail ? { receipt_email: cleanFanEmail } : {}),
        metadata: {
          feeModel: "separate_charges_and_transfers",
          creatorId,
          creatorName: (creatorData.name || (typeof creator.name === "string" ? creator.name : "Creator")).slice(0, 100),
          creatorHandle: (creatorData.handle || (typeof creator.handle === "string" ? creator.handle : "")).slice(0, 50),
          creatorAvatar: (creatorData.avatarUrl || (typeof creator.avatarUrl === "string" ? creator.avatarUrl : "")).slice(0, 500),
          amount: breakdown.tipAmount.toFixed(2),
          tipCents: String(breakdown.tipCents),
          chargeCents: String(breakdown.chargeCents),
          platformFeeCents: String(breakdown.platformFeeCents),
          stripeFeeCents: String(breakdown.stripeFeeCents),
          creatorNetCents: String(breakdown.creatorNetCents),
          coverFees: breakdown.coverFees ? "true" : "false",
          fanName: verifiedFanName,
          fanId: uid || "",
          message: cleanMessage,
        },
      };

      const headerKey = req.headers["idempotency-key"];
      const rawClientKey =
        typeof clientIdempotencyKey === "string" && clientIdempotencyKey.trim()
          ? clientIdempotencyKey.trim()
          : typeof headerKey === "string" && headerKey.trim()
            ? headerKey.trim()
            : null;

      const actorKey = uid || getClientIp(req) || "guest";
      const timeBucket = Math.floor(Date.now() / 15_000);
      const idempotencyKey =
        rawClientKey && rawClientKey.length <= 255
          ? `pi_${actorKey}_${rawClientKey}`.slice(0, 255)
          : `pi_${crypto
              .createHash("sha256")
              .update(`${actorKey}:${creatorId}:${breakdown.chargeCents}:${breakdown.coverFees}:${cleanMessage}:${timeBucket}`)
              .digest("hex")}`;

      const paymentIntent = await stripeProvider().paymentIntents.create(paymentIntentOptions, {
        idempotencyKey,
      });

      res.json({
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        breakdown,
      });
    } catch (error: any) {
      console.error("Stripe Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Strictly protected client confirmation check (supports signed-in fans, creator owners, or guest clientSecret match)
  app.post("/api/confirm-payment", optionalAuth, confirmPaymentLimiter, async (req: AuthenticatedRequest, res) => {
    const uid = req.authUser?.uid || null;
    const { paymentIntentId, clientSecret } = req.body || {};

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

      // Authorization:
      // - Signed-in payment (metadata.fanId set): must be that fan or the claimed creator
      // - Guest payment (no metadata.fanId): must be the claimed creator OR present matching Stripe client_secret
      let isAuthorized = false;
      if (uid) {
        if (metadata.fanId && metadata.fanId === uid) {
          isAuthorized = true;
        } else {
          const userSnap = await db.collection("users").doc(uid).get();
          if (userSnap.exists && userSnap.data()?.claimedCreator?.id === creatorId) {
            isAuthorized = true;
          }
        }
      }
      if (
        !isAuthorized &&
        !metadata.fanId &&
        typeof clientSecret === "string" &&
        paymentIntent.client_secret &&
        clientSecret === paymentIntent.client_secret
      ) {
        isAuthorized = true;
      }

      if (!isAuthorized) {
        return res.status(uid ? 403 : 401).json({ error: "Forbidden: You are not authorized to confirm this payment" });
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
    const creatorId = typeof req.params.id === "string" ? req.params.id.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(creatorId)) {
      return res.status(400).json({ error: "Invalid creator id" });
    }
    try {
      const creatorSnap = await db.collection("creators").doc(creatorId).get();
      if (!creatorSnap.exists) {
        return res.json({ balance: 0 });
      }
      res.json({ balance: creatorSnap.data()?.balance || 0 });
    } catch (error: any) {
      console.error("Error fetching creator balance:", error);
      res.status(500).json({ error: "Failed to fetch creator balance" });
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

  // Sync Stripe Connect Express onboarding status directly from Stripe (avoids webhook delay after redirect)
  app.get("/api/auth/stripe/status", requireAuth, payoutsReadLimiter, async (req: AuthenticatedRequest, res) => {
    try {
      const uid = req.authUser!.uid;
      const userSnap = await db.collection("users").doc(uid).get();
      const creatorId = userSnap.data()?.claimedCreator?.id;
      if (!creatorId) {
        return res.json({ linked: false, onboardingComplete: false, payoutsEnabled: false });
      }

      const creatorRef = db.collection("creators").doc(creatorId);
      const creatorSnap = await creatorRef.get();
      if (!creatorSnap.exists || creatorSnap.data()?.ownerUid !== uid) {
        return res.status(403).json({ error: "Forbidden: You do not own this creator profile" });
      }

      const creatorData = creatorSnap.data() || {};
      const accountId = creatorData.stripeConnectAccountId;
      if (!accountId) {
        return res.json({ linked: false, onboardingComplete: false, payoutsEnabled: false });
      }

      const account = await stripeProvider().accounts.retrieve(accountId);
      const isComplete = Boolean(account.details_submitted);
      const payoutsEnabled = Boolean(account.payouts_enabled);

      if (isComplete && !creatorData.stripeOnboardingComplete) {
        await creatorRef.set(
          {
            stripeOnboardingComplete: true,
            lastUpdated: fieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      res.json({
        linked: true,
        onboardingComplete: isComplete || Boolean(creatorData.stripeOnboardingComplete),
        payoutsEnabled,
      });
    } catch (error: any) {
      console.error("Stripe status sync error:", error);
      res.status(500).json({ error: error.message || "Failed to check Stripe status" });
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
    app.use((req, res, next) => {
      if (/\.(cjs|map)$/i.test(req.path)) {
        return res.status(404).end();
      }
      next();
    });
    app.use(express.static(distPath, { dotfiles: "deny" }));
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

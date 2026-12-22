import React, { useState, useMemo } from 'react';
import { CreatorProfile, User } from '../types';
import Button from '../components/ui/Button';
import Logo from '../components/ui/Logo';
import { Page } from '../App';
import { auth } from '../firebase';
import { loadStripe } from '@stripe/stripe-js';
import {
  Elements,
  PaymentElement,
  useStripe,
  useElements,
} from '@stripe/react-stripe-js';
import { CheckCircle2, Lock, ShieldCheck, ArrowLeft } from 'lucide-react';

// Only allow fallback Stripe test key in local dev mode
const DEV_FALLBACK_STRIPE_PK =
  'pk_test_51RpdxH3MeCyo3WK3Bsws0jTxP7tTNzLmfl0OGO8fLsOYMRW9tmdEkmzqP2ExfXvDkS4lx6iiwgOT7XJF4cDS8h3n00Cj4zcAc1';
const STRIPE_PK =
  import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY ||
  (import.meta.env.DEV ? DEV_FALLBACK_STRIPE_PK : '');
const stripePromise = STRIPE_PK ? loadStripe(STRIPE_PK) : null;

interface ClientBreakdown {
  tipAmount: number;
  grossAmount: number;
  platformFee: number;
  stripeFee: number;
  creatorNetAmount: number;
  coverFees: boolean;
}

function previewBreakdown(tipAmount: number, coverFees: boolean): ClientBreakdown {
  const safeTip = Number.isFinite(tipAmount) && tipAmount >= 1 ? Math.round(tipAmount * 100) : 100;
  const platformFeeCents = Math.round(safeTip * 0.05);
  let chargeCents: number;
  let stripeFeeCents: number;
  let creatorNetCents: number;

  if (coverFees) {
    creatorNetCents = safeTip;
    chargeCents = Math.ceil((safeTip + platformFeeCents + 30) / (1 - 0.029));
    stripeFeeCents = Math.max(0, chargeCents - creatorNetCents - platformFeeCents);
  } else {
    chargeCents = safeTip;
    stripeFeeCents = Math.round(chargeCents * 0.029) + 30;
    creatorNetCents = Math.max(0, chargeCents - platformFeeCents - stripeFeeCents);
  }

  return {
    tipAmount: Number((safeTip / 100).toFixed(2)),
    grossAmount: Number((chargeCents / 100).toFixed(2)),
    platformFee: Number((platformFeeCents / 100).toFixed(2)),
    stripeFee: Number((stripeFeeCents / 100).toFixed(2)),
    creatorNetAmount: Number((creatorNetCents / 100).toFixed(2)),
    coverFees,
  };
}

interface CheckoutFormProps {
  breakdown: ClientBreakdown;
  creator: CreatorProfile;
  message: string;
  clientSecret: string;
  onEditDetails: () => void;
  navigateTo: (
    page: Page,
    creator?: CreatorProfile,
    options?: {
      donationAmount?: number;
      donationMessage?: string;
      paymentIntentId?: string;
      clientSecret?: string;
    }
  ) => void;
}

const CheckoutForm: React.FC<CheckoutFormProps> = ({
  breakdown,
  creator,
  message,
  clientSecret,
  onEditDetails,
  navigateTo,
}) => {
  const stripe = useStripe();
  const elements = useElements();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isElementReady, setIsElementReady] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (!stripe || !elements) {
      setErrorMessage('Payment service is still initializing. Please wait a moment and try again.');
      return;
    }

    setIsProcessing(true);
    setErrorMessage(null);

    try {
      const returnUrl = `${window.location.origin}/payment-success?creatorId=${encodeURIComponent(creator.id)}&amount=${breakdown.tipAmount.toFixed(2)}&message=${encodeURIComponent(message)}`;
      const { error, paymentIntent } = await stripe.confirmPayment({
        elements,
        confirmParams: {
          return_url: returnUrl,
        },
        redirect: 'if_required',
      });

      if (error) {
        setErrorMessage(error.message || 'An unexpected error occurred with the payment.');
      } else if (paymentIntent && paymentIntent.status === 'succeeded') {
        navigateTo('paymentSuccess', creator, {
          donationAmount: breakdown.tipAmount,
          donationMessage: message,
          paymentIntentId: paymentIntent.id,
          clientSecret,
        });
      }
    } catch (err: any) {
      console.error('Payment confirmation error:', err);
      setErrorMessage(err.message || 'Failed to process payment. Please try again.');
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <div className="glass-panel rounded-2xl p-4 border border-emerald-500/25 flex items-center justify-between">
        <div>
          <p className="text-xs text-slate-400">
            {creator.name} receives <span className="text-emerald-400 font-bold">${breakdown.creatorNetAmount.toFixed(2)}</span>
          </p>
          <p className="text-lg font-black text-white mt-0.5">
            Total due: ${breakdown.grossAmount.toFixed(2)}
          </p>
        </div>
        <button
          type="button"
          onClick={onEditDetails}
          className="text-xs font-bold text-emerald-400 hover:text-emerald-300 underline cursor-pointer"
        >
          Edit details
        </button>
      </div>

      {!isElementReady && (
        <div className="flex items-center justify-center p-6 text-sm text-slate-300 gap-3 bg-[#101626]/80 rounded-2xl border border-white/10">
          <div className="w-5 h-5 border-2 border-emerald-400 border-t-transparent rounded-full animate-spin"></div>
          <span>Loading secure Stripe checkout (Card, Apple Pay, Google Pay)...</span>
        </div>
      )}

      <div className="bg-[#101626]/60 p-4 sm:p-5 rounded-2xl border border-white/10">
        <PaymentElement
          options={{ layout: 'tabs' }}
          onReady={() => setIsElementReady(true)}
        />
      </div>

      {errorMessage && (
        <div className="p-4 bg-red-500/10 border border-red-500/30 text-red-300 rounded-xl text-sm font-medium">
          {errorMessage}
        </div>
      )}

      <div className="flex flex-col gap-3 pt-1">
        <Button
          type="submit"
          variant="success"
          className="w-full !py-4 !text-lg font-black !bg-emerald-500 hover:!bg-emerald-400 !text-black !rounded-xl shadow-lg shadow-emerald-500/25 active:scale-95 transition-all cursor-pointer"
          isLoading={isProcessing}
          disabled={!isElementReady}
        >
          Pay ${breakdown.grossAmount.toFixed(2)}
        </Button>
        <button
          type="button"
          onClick={onEditDetails}
          className="text-sm text-slate-400 hover:text-white transition-colors cursor-pointer py-1"
        >
          ← Back to edit amount or message
        </button>
      </div>
    </form>
  );
};

interface PaymentPageProps {
  creator: CreatorProfile;
  amount: number;
  message: string;
  navigateTo: (
    page: Page,
    creator?: CreatorProfile,
    options?: {
      donationAmount?: number;
      donationMessage?: string;
      paymentIntentId?: string;
      clientSecret?: string;
    }
  ) => void;
  user: User | null;
}

const PaymentPage: React.FC<PaymentPageProps> = ({
  creator,
  amount: initialAmount,
  message: initialMessage,
  navigateTo,
  user,
}) => {
  const [amountInput, setAmountInput] = useState<string>(
    Number.isFinite(initialAmount) && initialAmount >= 1 ? String(initialAmount) : '10'
  );
  const [coverFees, setCoverFees] = useState<boolean>(true);
  const [fanName, setFanName] = useState<string>(user?.name || '');
  const [fanEmail, setFanEmail] = useState<string>(user?.email || '');
  const [localMessage, setLocalMessage] = useState<string>(initialMessage || '');

  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [serverBreakdown, setServerBreakdown] = useState<ClientBreakdown | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState(false);

  const parsedAmount = useMemo(() => {
    const n = parseFloat(amountInput);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100) / 100;
  }, [amountInput]);

  const isAmountValid = parsedAmount >= 1 && parsedAmount <= 10000;
  const liveBreakdown = useMemo(
    () => previewBreakdown(isAmountValid ? parsedAmount : 5, coverFees),
    [parsedAmount, isAmountValid, coverFees]
  );

  const handleContinueToPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAmountValid) {
      setError('Please enter a valid support amount between $1 and $10,000.');
      return;
    }
    if (!stripePromise) {
      setError('Stripe publishable key is not configured for this environment.');
      return;
    }

    setIsInitializing(true);
    setError(null);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      // Attach Firebase auth token only when signed in; guests proceed with zero login!
      const idToken = await auth.currentUser?.getIdToken();
      if (idToken) {
        headers.Authorization = `Bearer ${idToken}`;
      }

      const response = await fetch('/api/create-payment-intent', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          creator: {
            id: creator.id,
            name: creator.name,
            handle: creator.handle,
            avatarUrl: creator.avatarUrl,
          },
          amount: parsedAmount,
          coverFees,
          fanName: fanName.trim() || user?.name || 'Supporter',
          fanEmail: fanEmail.trim() || undefined,
          message: localMessage.trim(),
        }),
      });

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        throw new Error(
          response.status === 404
            ? 'Payment API endpoint not found (HTTP 404). Please verify backend deployment.'
            : `Payment service returned an unexpected response (${response.status}).`
        );
      }

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to initialize payment.');
      }
      if (!data.clientSecret) {
        throw new Error('No payment token returned. Please try again.');
      }

      setServerBreakdown(data.breakdown || liveBreakdown);
      setClientSecret(data.clientSecret);
    } catch (err: any) {
      console.error('Error creating PaymentIntent:', err);
      setError(err?.message || 'Failed to initialize secure checkout.');
    } finally {
      setIsInitializing(false);
    }
  };

  const totalFees = Number((liveBreakdown.platformFee + liveBreakdown.stripeFee).toFixed(2));

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-[#090d16] text-white">
      {/* Left Side: Checkout Form */}
      <div className="w-full md:w-1/2 p-6 sm:p-10 md:p-14 flex flex-col justify-center bg-[#090d16] order-2 md:order-1 border-r border-white/5">
        <div className="max-w-md mx-auto w-full">
          <div className="mb-6">
            <div className="flex items-center justify-between">
              <span className="text-xs sm:text-sm font-bold uppercase tracking-widest text-emerald-400">
                {user ? 'Direct Support' : 'Guest Checkout · No Account Needed'}
              </span>
            </div>
            <h1 className="text-3xl sm:text-4xl font-black text-white mt-1.5 tracking-tight">
              Support {creator.name}
            </h1>
          </div>

          {!clientSecret ? (
            <form onSubmit={handleContinueToPayment} className="space-y-5">
              {/* Amount Card */}
              <div className="glass-panel rounded-3xl p-5 sm:p-6 border border-white/10 space-y-4">
                <div>
                  <label htmlFor="custom-amount" className="text-xs font-bold text-slate-400 uppercase tracking-wider block mb-2">
                    Support Amount (USD)
                  </label>
                  <div className="relative">
                    <span className="absolute left-4 top-1/2 -translate-y-1/2 text-2xl font-black text-emerald-400">$</span>
                    <input
                      id="custom-amount"
                      type="number"
                      min="1"
                      max="10000"
                      step="0.01"
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      className="w-full rounded-2xl border border-white/10 bg-slate-900/90 py-3.5 pl-10 pr-4 text-2xl font-black text-white focus:border-emerald-400 focus:ring-2 focus:ring-emerald-400/30 outline-none transition"
                      placeholder="10.00"
                      required
                    />
                  </div>
                </div>

                {/* Preset Chips */}
                <div className="grid grid-cols-5 gap-2">
                  {[5, 10, 25, 50, 100].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setAmountInput(String(preset))}
                      className={`py-2 rounded-xl font-bold text-xs transition-all cursor-pointer ${
                        parsedAmount === preset
                          ? 'bg-emerald-500 text-black shadow-md shadow-emerald-500/20'
                          : 'bg-white/5 text-slate-300 hover:bg-white/10 border border-white/5'
                      }`}
                    >
                      ${preset}
                    </button>
                  ))}
                </div>

                {/* Supporter Covers Fees Toggle */}
                <label className="flex items-start gap-3 p-3.5 rounded-2xl bg-emerald-500/5 border border-emerald-500/20 cursor-pointer hover:border-emerald-500/40 transition-colors">
                  <input
                    type="checkbox"
                    checked={coverFees}
                    onChange={(e) => setCoverFees(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded accent-emerald-500 cursor-pointer"
                  />
                  <div className="text-xs leading-relaxed">
                    <span className="font-bold text-white block">
                      Cover fees (+${totalFees.toFixed(2)}) so {creator.name} keeps 100%
                    </span>
                    <span className="text-slate-400">
                      Covers Stripe card processing & Money Me Out's 5% platform fee.
                    </span>
                  </div>
                </label>

                {/* Supporter Name + Optional Email */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div>
                    <label htmlFor="fan-name" className="text-xs font-bold text-slate-400 uppercase tracking-wider block mb-1.5">
                      Your Name (Optional)
                    </label>
                    <input
                      id="fan-name"
                      type="text"
                      maxLength={50}
                      value={fanName}
                      onChange={(e) => setFanName(e.target.value)}
                      placeholder="Supporter"
                      className="w-full rounded-xl border border-white/10 bg-slate-900/90 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-emerald-400 focus:ring-1 focus:ring-emerald-400 outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="fan-email" className="text-xs font-bold text-slate-400 uppercase tracking-wider block mb-1.5">
                      Email for Receipt (Optional)
                    </label>
                    <input
                      id="fan-email"
                      type="email"
                      maxLength={256}
                      value={fanEmail}
                      onChange={(e) => setFanEmail(e.target.value)}
                      placeholder="you@example.com"
                      className="w-full rounded-xl border border-white/10 bg-slate-900/90 px-3.5 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-emerald-400 focus:ring-1 focus:ring-emerald-400 outline-none"
                    />
                  </div>
                </div>

                {/* Message */}
                <div>
                  <label htmlFor="payment-message" className="text-xs font-bold text-slate-400 uppercase tracking-wider block mb-1.5">
                    Message (Optional)
                  </label>
                  <textarea
                    id="payment-message"
                    rows={2}
                    maxLength={500}
                    className="w-full rounded-xl border border-white/10 bg-slate-900/90 p-3 text-sm text-white placeholder:text-slate-500 focus:border-emerald-400 focus:ring-1 focus:ring-emerald-400 transition-all outline-none"
                    placeholder="Say something nice..."
                    value={localMessage}
                    onChange={(e) => setLocalMessage(e.target.value)}
                  />
                </div>
              </div>

              {/* Transparent Fee Summary */}
              {isAmountValid && (
                <div className="bg-slate-900/60 border border-white/10 rounded-2xl p-4 space-y-2 text-xs">
                  <div className="flex justify-between text-slate-300">
                    <span>Support amount</span>
                    <span className="font-semibold">${liveBreakdown.tipAmount.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-slate-400">
                    <span>Platform (5%) + Stripe processing</span>
                    <span>
                      {coverFees
                        ? `+$${totalFees.toFixed(2)}`
                        : `-$${totalFees.toFixed(2)} (deducted)`}
                    </span>
                  </div>
                  <div className="border-t border-white/10 pt-2 flex justify-between text-sm font-bold">
                    <span className="text-emerald-400">{creator.name} receives</span>
                    <span className="text-emerald-400">${liveBreakdown.creatorNetAmount.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm font-black text-white">
                    <span>You pay</span>
                    <span>${liveBreakdown.grossAmount.toFixed(2)}</span>
                  </div>
                </div>
              )}

              {error && (
                <div className="p-4 bg-red-500/10 border border-red-500/30 text-red-300 rounded-xl text-sm font-medium">
                  {error}
                </div>
              )}

              <Button
                type="submit"
                variant="success"
                className="w-full !py-4 !text-lg font-black !bg-emerald-500 hover:!bg-emerald-400 !text-black !rounded-xl shadow-lg shadow-emerald-500/25 active:scale-95 transition-all cursor-pointer"
                isLoading={isInitializing}
                disabled={!isAmountValid}
              >
                Continue to Payment — ${isAmountValid ? liveBreakdown.grossAmount.toFixed(2) : '0.00'}
              </Button>
            </form>
          ) : (
            <div className="animate-in fade-in slide-in-from-bottom-4 duration-300">
              {stripePromise && (
                <Elements
                  stripe={stripePromise}
                  options={{
                    clientSecret,
                    appearance: {
                      theme: 'night',
                      variables: {
                        colorPrimary: '#00c565',
                        colorBackground: '#101626',
                        colorText: '#f8fafc',
                        colorDanger: '#ef4444',
                        fontFamily: 'Inter, sans-serif',
                        borderRadius: '12px',
                      },
                    },
                  }}
                >
                  <CheckoutForm
                    breakdown={serverBreakdown || liveBreakdown}
                    creator={creator}
                    message={localMessage}
                    clientSecret={clientSecret}
                    onEditDetails={() => {
                      setClientSecret(null);
                      setError(null);
                    }}
                    navigateTo={navigateTo}
                  />
                </Elements>
              )}
            </div>
          )}

          <p className="text-center text-xs text-slate-500 mt-6 flex items-center justify-center gap-1.5">
            <Lock className="w-3.5 h-3.5 text-emerald-400" />
            256-bit encrypted checkout via Stripe. No Money Me Out account required.
          </p>
        </div>
      </div>

      {/* Right Side: Creator Showcase & Verification */}
      <div className="w-full md:w-1/2 bg-[#0c111e] p-6 sm:p-10 md:p-16 flex flex-col justify-between relative overflow-hidden order-1 md:order-2 min-h-[300px] md:min-h-screen">
        <div className="absolute top-0 right-0 w-80 h-80 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none"></div>
        <div className="absolute bottom-0 left-0 w-80 h-80 bg-blue-500/5 rounded-full blur-3xl pointer-events-none"></div>

        <div className="relative z-10">
          <button
            onClick={() => navigateTo('profile', creator)}
            className="mb-8 md:mb-12 inline-flex items-center gap-2 text-slate-400 hover:text-white transition-colors group text-sm sm:text-base font-medium cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4 transform group-hover:-translate-x-1 transition-transform" />
            <span>Back to profile</span>
          </button>

          <Logo className="scale-90 sm:scale-100 origin-left mb-10" />

          {/* Creator Card Preview */}
          <div className="glass-panel p-5 rounded-3xl border border-white/10 flex items-center gap-4 max-w-md shadow-xl">
            <img
              src={creator.avatarUrl}
              alt={creator.name}
              className="w-16 h-16 rounded-full object-cover ring-2 ring-emerald-500/40 bg-slate-800 shadow-md"
              referrerPolicy="no-referrer"
            />
            <div>
              <p className="font-black text-xl text-white">{creator.name}</p>
              <p className="text-xs font-semibold text-emerald-400 mt-0.5">{creator.handle}</p>
              {creator.verified ? (
                <p className="text-xs text-emerald-300 mt-1 inline-flex items-center gap-1 font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  YouTube Ownership Verified
                </p>
              ) : (
                <p className="text-xs text-amber-300 mt-1 inline-flex items-center gap-1 font-semibold">
                  <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
                  Verification status checked at payment
                </p>
              )}
            </div>
          </div>

          <div className="mt-10 md:mt-14">
            <h2 className="text-3xl sm:text-4xl md:text-5xl font-black text-white leading-tight tracking-tight">
              Directly Supporting <br />
              <span className="bg-gradient-to-r from-emerald-400 to-green-500 bg-clip-text text-transparent">
                {creator.name}
              </span>
            </h2>
            <p className="mt-4 text-base sm:text-lg text-slate-300 max-w-md leading-relaxed">
              Skip the 30% YouTube Super Chat tax. Your contribution goes straight to {creator.name}'s verified balance with transparent fees.
            </p>
          </div>
        </div>

        <div className="relative z-10 mt-8 md:mt-12 pt-6 border-t border-white/10 flex items-center justify-between text-xs text-slate-400">
          <span>Secure payment powered by Stripe</span>
          <span className="text-emerald-400 font-bold">Money Me Out</span>
        </div>
      </div>
    </div>
  );
};

export default PaymentPage;

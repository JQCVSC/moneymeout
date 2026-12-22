import React, { useState, useEffect } from 'react';
import { useAuth } from '../hooks/useAuth';
import { useCreatorData } from '../hooks/useCreatorData';
import { Page } from '../App';
import Header from '../components/layout/Header';
import Button from '../components/ui/Button';
import TabNavigator from '../components/layout/TabNavigator';
import WithdrawModal from '../components/WithdrawModal';
import CreatorBrowser from '../components/CreatorBrowser';
import { CreatorProfile } from '../types';
import Footer from '../components/layout/Footer';
import toast from 'react-hot-toast';
import { Copy, ExternalLink, CheckCircle2, Clock, Sparkles } from 'lucide-react';

interface DashboardPageProps {
  navigateTo: (page: Page, creator?: CreatorProfile) => void;
  onSelectCreator: (creator: CreatorProfile) => void;
}

const DashboardPage: React.FC<DashboardPageProps> = ({ navigateTo, onSelectCreator }) => {
  const { user } = useAuth();
  const {
    balance,
    totalEarnings,
    donations,
    notifications,
    markNotificationAsRead,
    updateProfile,
    stripeConnectAccountId,
    stripeOnboardingComplete,
    verified,
    goalTitle,
    goalAmount,
    onboardStripe,
    refreshStripeStatus,
    withdrawFunds,
  } = useCreatorData();

  const isCreator = !!user?.claimedCreator;
  const earningsTabLabel = isCreator ? 'Earnings' : 'Total Support Sent';
  const tabs = isCreator
    ? ['My Page', 'Browse', earningsTabLabel, 'Notifications', 'Settings']
    : ['Browse', 'Total Support Sent', 'Settings'];

  const [activeTab, setActiveTab] = useState(isCreator ? 'My Page' : 'Browse');
  const [editableDescription, setEditableDescription] = useState(user?.claimedCreator?.description || '');
  const [editableGoalTitle, setEditableGoalTitle] = useState(goalTitle || '');
  const [editableGoalAmount, setEditableGoalAmount] = useState(goalAmount > 0 ? String(goalAmount) : '');
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [isWithdrawModalOpen, setIsWithdrawModalOpen] = useState(false);
  const [isWithdrawing, setIsWithdrawing] = useState(false);
  const [isOnboarding, setIsOnboarding] = useState(false);

  const queryParams = new URLSearchParams(window.location.search);
  const stripeOnboardingSuccess = queryParams.get('stripe_onboarding') === 'success';

  useEffect(() => {
    if (!user) {
      navigateTo('search');
    }
  }, [user, navigateTo]);

  useEffect(() => {
    setEditableGoalTitle(goalTitle || '');
    setEditableGoalAmount(goalAmount > 0 ? String(goalAmount) : '');
  }, [goalTitle, goalAmount]);

  // Immediately verify Stripe onboarding completion upon returning from Stripe Connect Express
  useEffect(() => {
    if (!isCreator) return;
    if (stripeOnboardingSuccess || (stripeConnectAccountId && !stripeOnboardingComplete)) {
      refreshStripeStatus().catch((err) => console.warn('Stripe status refresh failed:', err));
    }
  }, [isCreator, stripeOnboardingSuccess, stripeConnectAccountId, stripeOnboardingComplete, refreshStripeStatus]);

  if (!user) {
    return null;
  }

  const vanityPath =
    user.claimedCreator?.handle && /^@[A-Za-z0-9._-]{1,64}$/.test(user.claimedCreator.handle)
      ? `/${user.claimedCreator.handle}`
      : user.claimedCreator?.id
        ? `/c/${encodeURIComponent(user.claimedCreator.id)}`
        : '/';
  const publicShareUrl = `${window.location.origin}${vanityPath}`;

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(publicShareUrl);
      toast.success('Your public creator link is copied!');
    } catch {
      toast.error('Unable to copy link automatically.');
    }
  };

  const handleProfileUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setSaveSuccess(false);
    setSaveError('');
    try {
      const parsedGoal = editableGoalAmount.trim() === '' ? 0 : parseFloat(editableGoalAmount);
      if (Number.isNaN(parsedGoal) || parsedGoal < 0 || parsedGoal > 1000000) {
        throw new Error('Goal target must be a valid USD amount between 0 and 1,000,000.');
      }
      await updateProfile({
        description: editableDescription,
        goalTitle: editableGoalTitle.trim(),
        goalAmount: parsedGoal,
      });
      setSaveSuccess(true);
      toast.success('Public page updated!');
      setTimeout(() => setSaveSuccess(false), 2500);
    } catch (error: any) {
      console.error('Failed to update profile', error);
      setSaveError(error?.message || 'Failed to update profile.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleWithdrawClick = () => {
    setIsWithdrawModalOpen(true);
  };

  const handleOnboardStripe = async () => {
    setIsOnboarding(true);
    try {
      const url = await onboardStripe();
      window.location.href = url;
    } catch (error: any) {
      console.error('Onboarding failed', error);
      toast.error(error.message || 'Failed to start Stripe onboarding. Please try again.');
    } finally {
      setIsOnboarding(false);
    }
  };

  const confirmWithdraw = async () => {
    if (balance <= 0) {
      toast.error('No balance available to withdraw.');
      return;
    }
    setIsWithdrawing(true);
    try {
      await withdrawFunds(balance);
      setIsWithdrawModalOpen(false);
      toast.success(`Withdrawal of $${balance.toFixed(2)} sent to your Stripe Express account!`);
    } catch (error: any) {
      console.error('Withdrawal failed', error);
      toast.error(error.message || 'Withdrawal failed. Please try again later.');
    } finally {
      setIsWithdrawing(false);
    }
  };

  const renderContent = () => {
    switch (activeTab) {
      case 'Browse':
        return <CreatorBrowser onSelectCreator={onSelectCreator} />;
      case 'Earnings':
      case 'Total Support Sent':
        return (
          <div className="space-y-8">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div>
                <h2 className="text-lg font-bold text-slate-300 mb-2">
                  {isCreator ? 'Available Balance' : 'Total Support Sent'}
                </h2>
                <div className="glass-panel p-7 rounded-3xl border border-emerald-500/30 glow-emerald-sm h-full flex flex-col justify-between relative overflow-hidden">
                  <div className="absolute top-0 right-0 w-36 h-36 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />
                  <div>
                    <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                      {isCreator ? 'Net available to withdraw' : 'Total sent to creators'}
                    </p>
                    <p className="text-4xl sm:text-5xl font-black tracking-tight text-white mt-2">
                      ${balance.toFixed(2)}
                    </p>
                  </div>
                  {isCreator && (
                    <div className="mt-6 pt-4 border-t border-white/10">
                      {!stripeOnboardingComplete ? (
                        <div className="bg-white/5 p-4 rounded-2xl border border-white/10">
                          <p className="text-xs font-medium text-slate-300 mb-3">
                            Connect Stripe Express to accept tips & withdraw funds directly to your bank.
                          </p>
                          <Button
                            className="!bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black w-full !rounded-xl shadow-lg shadow-emerald-500/20"
                            onClick={handleOnboardStripe}
                            isLoading={isOnboarding}
                          >
                            Link Stripe Account
                          </Button>
                        </div>
                      ) : (
                        <Button
                          className="!bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black w-full !rounded-xl shadow-lg shadow-emerald-500/20"
                          onClick={handleWithdrawClick}
                          disabled={balance < 1}
                        >
                          Withdraw Funds
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {isCreator && (
                <div>
                  <h2 className="text-lg font-bold text-slate-300 mb-2">Lifetime Net Earnings</h2>
                  <div className="glass-panel p-7 rounded-3xl border border-white/10 h-full flex flex-col justify-between relative overflow-hidden">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wider text-slate-400">
                        Total net revenue earned
                      </p>
                      <p className="text-4xl sm:text-5xl font-black tracking-tight text-white mt-2">
                        ${totalEarnings.toFixed(2)}
                      </p>
                    </div>
                    <div className="mt-6 pt-4 border-t border-white/10 flex items-center gap-2 text-sm text-emerald-400 font-bold">
                      <span className="flex items-center justify-center w-6 h-6 bg-emerald-500/15 border border-emerald-500/30 rounded-full text-xs">
                        ↗
                      </span>
                      <span>No $100 Threshold · 5% Platform Fee</span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div>
              <h2 className="text-lg font-bold text-slate-300 mb-4">
                {isCreator ? 'Recent Supporters' : 'Recent Support'}
              </h2>
              <div className="glass-panel rounded-3xl border border-white/10 overflow-hidden">
                <ul className="divide-y divide-white/5">
                  {donations.length > 0 ? (
                    donations.map((donation) => (
                      <li key={donation.id} className="p-5 hover:bg-white/5 transition-colors">
                        <div className="flex justify-between items-start gap-3">
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="font-bold text-white text-base">
                                {isCreator ? donation.fanName : donation.creatorName || 'Creator'}
                              </p>
                              {isCreator && donation.coverFees && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 rounded-full">
                                  <Sparkles className="w-3 h-3" />
                                  100% kept (fees covered)
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-400 mt-0.5">
                              {donation.timestamp.toLocaleDateString()}
                              {isCreator && donation.tipAmount && donation.tipAmount !== donation.amount
                                ? ` · $${donation.tipAmount.toFixed(2)} tip`
                                : ''}
                            </p>
                          </div>
                          <p className={`font-black text-lg ${isCreator ? 'text-emerald-400' : 'text-blue-400'}`}>
                            {isCreator ? '+' : '-'}${donation.amount.toFixed(2)}
                          </p>
                        </div>
                        {donation.message && (
                          <div className="mt-3 p-3.5 bg-slate-900/90 rounded-xl border border-white/5 italic text-slate-300 text-sm">
                            "{donation.message}"
                          </div>
                        )}
                      </li>
                    ))
                  ) : (
                    <div className="p-10 text-center text-slate-400">
                      <p className="text-base font-medium">
                        {isCreator
                          ? 'No support received yet. Drop your vanity link in your YouTube description to get started!'
                          : "You haven't supported any creators yet."}
                      </p>
                      {isCreator ? (
                        <button
                          onClick={handleCopyLink}
                          className="mt-4 px-5 py-2.5 bg-emerald-500 text-black font-bold rounded-xl text-sm hover:bg-emerald-400 transition-all shadow-md shadow-emerald-500/20 cursor-pointer"
                        >
                          Copy My Link ({vanityPath})
                        </button>
                      ) : (
                        <button
                          onClick={() => setActiveTab('Browse')}
                          className="mt-4 px-5 py-2.5 bg-emerald-500 text-black font-bold rounded-xl text-sm hover:bg-emerald-400 transition-all shadow-md shadow-emerald-500/20 cursor-pointer"
                        >
                          Explore Creators
                        </button>
                      )}
                    </div>
                  )}
                </ul>
              </div>
            </div>
          </div>
        );
      case 'Notifications':
        return (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <h2 className="text-2xl font-black text-white tracking-tight">Notifications</h2>
              <span className="bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider">
                {notifications.filter((n) => !n.isRead).length} New
              </span>
            </div>

            <div className="space-y-4">
              {notifications.length === 0 ? (
                <div className="text-center py-16 glass-panel rounded-3xl border border-dashed border-white/10">
                  <p className="text-slate-400 font-medium">No notifications yet.</p>
                </div>
              ) : (
                notifications.map((notification) => (
                  <div
                    key={notification.id}
                    className={`p-6 rounded-3xl border transition-all ${
                      notification.isRead
                        ? 'bg-[#101626]/60 border-white/5 opacity-75'
                        : 'bg-[#101626]/90 border-emerald-500/40 shadow-lg shadow-emerald-500/10'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1">
                        <div className="flex items-center gap-2 mb-1">
                          <h3 className="font-bold text-white">{notification.title}</h3>
                          {!notification.isRead && (
                            <span className="w-2 h-2 bg-emerald-400 rounded-full animate-pulse"></span>
                          )}
                        </div>
                        <p className="text-sm text-slate-300 mb-3">{notification.content}</p>
                        {notification.message && (
                          <div className="bg-slate-900/90 p-4 rounded-2xl text-sm italic text-slate-200 border border-white/5">
                            "{notification.message}"
                          </div>
                        )}
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mt-4">
                          {notification.timestamp ? new Date(notification.timestamp).toLocaleString() : ''}
                        </p>
                      </div>
                      {!notification.isRead && (
                        <button
                          onClick={() => markNotificationAsRead(notification.id)}
                          className="text-xs font-bold text-emerald-400 hover:underline uppercase tracking-wider cursor-pointer"
                        >
                          Mark as read
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        );
      case 'Settings':
        return (
          <div>
            <h2 className="text-xl font-black text-white mb-4">Customize Your Public Page</h2>
            <div className="glass-panel p-6 md:p-8 rounded-3xl border border-white/10">
              {isCreator ? (
                <form onSubmit={handleProfileUpdate} className="space-y-6">
                  <div>
                    <label htmlFor="description" className="block text-sm font-bold text-slate-300 mb-2">
                      Public Bio / Support Pitch
                    </label>
                    <textarea
                      id="description"
                      rows={5}
                      maxLength={5000}
                      className="w-full p-4 bg-slate-900/80 border border-white/10 rounded-2xl text-white placeholder:text-slate-400 focus:ring-2 focus:ring-emerald-400 focus:border-emerald-400 outline-none transition"
                      value={editableDescription}
                      onChange={(e) => setEditableDescription(e.target.value)}
                      placeholder="Tell supporters what their contributions help you create..."
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-white/10">
                    <div>
                      <label htmlFor="goal-title" className="block text-sm font-bold text-slate-300 mb-2">
                        Funding Goal Title (Optional)
                      </label>
                      <input
                        id="goal-title"
                        type="text"
                        maxLength={120}
                        className="w-full p-3.5 bg-slate-900/80 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:ring-2 focus:ring-emerald-400 outline-none"
                        value={editableGoalTitle}
                        onChange={(e) => setEditableGoalTitle(e.target.value)}
                        placeholder="e.g. New 4K Studio Camera"
                      />
                    </div>
                    <div>
                      <label htmlFor="goal-amount" className="block text-sm font-bold text-slate-300 mb-2">
                        Goal Target in USD (Optional)
                      </label>
                      <input
                        id="goal-amount"
                        type="number"
                        min="0"
                        max="1000000"
                        step="1"
                        className="w-full p-3.5 bg-slate-900/80 border border-white/10 rounded-xl text-white placeholder:text-slate-500 focus:ring-2 focus:ring-emerald-400 outline-none"
                        value={editableGoalAmount}
                        onChange={(e) => setEditableGoalAmount(e.target.value)}
                        placeholder="1000"
                      />
                    </div>
                  </div>

                  {saveError && (
                    <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 p-3 rounded-xl">
                      {saveError}
                    </p>
                  )}

                  <div className="flex items-center gap-4">
                    <Button
                      type="submit"
                      variant="primary"
                      className="!bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black !rounded-xl !py-3 !px-6 cursor-pointer"
                      isLoading={isSaving}
                    >
                      Save Public Page
                    </Button>
                    {saveSuccess && <p className="text-emerald-400 font-semibold text-sm">Saved live!</p>}
                  </div>
                </form>
              ) : (
                <div className="text-center py-6 space-y-4">
                  <p className="text-slate-300">You are currently signed in as a Fan ({user.email}).</p>
                  <Button
                    onClick={() => navigateTo('signup')}
                    variant="success"
                    className="!bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black !rounded-xl"
                  >
                    Verify & Claim a YouTube Channel
                  </Button>
                </div>
              )}
            </div>
          </div>
        );
      case 'My Page':
      default: {
        const rawBannerUrl = user.claimedCreator?.bannerUrl;
        const safeBannerUrl =
          rawBannerUrl && /^https?:\/\/[^"'()\r\n]+$/.test(rawBannerUrl)
            ? rawBannerUrl
            : 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?q=80&w=1964&auto=format&fit=crop';

        return user.claimedCreator ? (
          <div className="space-y-6">
            {/* Share Link & Launch Readiness Card */}
            <div className="glass-panel rounded-3xl border border-emerald-500/30 p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                    Your Shareable Creator Link
                  </p>
                  <p className="text-base sm:text-lg font-mono font-bold text-white mt-1 break-all">
                    {publicShareUrl}
                  </p>
                </div>
                <div className="flex items-center gap-2.5 flex-shrink-0">
                  <button
                    type="button"
                    onClick={handleCopyLink}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-black text-sm transition-all shadow-md shadow-emerald-500/20 cursor-pointer"
                  >
                    <Copy className="w-4 h-4" />
                    Copy Link
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onSelectCreator({
                        ...user.claimedCreator!,
                        verified,
                        claimed: true,
                        stripeOnboardingComplete,
                        totalEarnings,
                        goalTitle,
                        goalAmount,
                      })
                    }
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 text-white font-bold text-sm transition-all cursor-pointer"
                  >
                    <ExternalLink className="w-4 h-4" />
                    View Page
                  </button>
                </div>
              </div>

              {/* Readiness Checklist */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-4 border-t border-white/10">
                <div className="flex items-center gap-2.5 text-sm">
                  {verified ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                  ) : (
                    <Clock className="w-4 h-4 text-amber-400 flex-shrink-0" />
                  )}
                  <span className={verified ? 'text-slate-200 font-semibold' : 'text-amber-300 font-semibold'}>
                    {verified ? 'YouTube Ownership Verified' : 'Re-verify YouTube Channel'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <div className="flex items-center gap-2.5">
                    {stripeOnboardingComplete ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                    ) : (
                      <Clock className="w-4 h-4 text-amber-400 flex-shrink-0" />
                    )}
                    <span
                      className={
                        stripeOnboardingComplete ? 'text-slate-200 font-semibold' : 'text-amber-300 font-semibold'
                      }
                    >
                      {stripeOnboardingComplete ? 'Stripe Payouts Active' : 'Connect Stripe to Enable Tips'}
                    </span>
                  </div>
                  {!stripeOnboardingComplete && (
                    <button
                      type="button"
                      onClick={handleOnboardStripe}
                      disabled={isOnboarding}
                      className="text-xs font-black text-black bg-emerald-400 hover:bg-emerald-300 px-3 py-1 rounded-lg cursor-pointer"
                    >
                      {isOnboarding ? 'Loading...' : 'Connect →'}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Profile Preview Card */}
            <div className="glass-panel rounded-3xl border border-white/10 overflow-hidden shadow-xl">
              <div
                className="w-full h-48 md:h-64 bg-cover bg-center relative"
                style={{ backgroundImage: `url("${safeBannerUrl}")` }}
              >
                <div className="absolute inset-0 bg-gradient-to-t from-[#101626] via-[#101626]/40 to-transparent" />
              </div>
              <div className="p-6 md:p-8">
                <div className="flex flex-col sm:flex-row items-center sm:items-end -mt-20 relative z-10">
                  <img
                    className="w-28 h-28 md:w-32 md:h-32 rounded-full ring-4 ring-[#101626] bg-slate-800 object-cover shadow-2xl"
                    src={user.claimedCreator.avatarUrl}
                    alt={`${user.claimedCreator.name} avatar`}
                    referrerPolicy="no-referrer"
                  />
                  <div className="sm:ml-6 mt-4 sm:mt-0 text-center sm:text-left flex-grow">
                    <h2 className="text-2xl md:text-3xl font-black text-white">{user.claimedCreator.name}</h2>
                    <p className="text-sm font-medium text-emerald-400 mt-0.5">{user.claimedCreator.handle}</p>
                  </div>
                </div>
                <div className="mt-8 pt-6 border-t border-white/5">
                  <h3 className="font-bold text-slate-300 text-sm uppercase tracking-wider">Your Public Description:</h3>
                  <p className="text-slate-300 mt-2 whitespace-pre-wrap leading-relaxed">
                    {user.claimedCreator.description || "You haven't added a description yet."}
                  </p>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="text-center glass-panel p-10 md:p-14 rounded-3xl border border-white/10">
            <h2 className="text-2xl font-black text-white">Welcome to Money Me Out!</h2>
            <p className="text-slate-400 mt-2">You can now support your favorite verified creators directly.</p>
            <div className="mt-8 pt-8 border-t border-white/5">
              <p className="text-sm text-slate-400 mb-4">Are you a YouTube creator?</p>
              <Button
                onClick={() => navigateTo('signup')}
                variant="secondary"
                className="!bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black !rounded-xl !py-3 !px-6"
              >
                Verify & Claim Your Creator Page
              </Button>
            </div>
          </div>
        );
      }
    }
  };

  return (
    <div className="bg-[#090d16] min-h-screen text-white flex flex-col">
      <Header navigateTo={navigateTo} />
      <main className="container mx-auto p-4 md:p-8 flex-grow">
        <div className="max-w-4xl mx-auto">
          {stripeOnboardingSuccess && (
            <div className="mb-6 p-5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 rounded-2xl flex items-center gap-4 shadow-lg">
              <div className="w-9 h-9 bg-emerald-500 rounded-full flex items-center justify-center text-black font-bold flex-shrink-0">
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path
                    fillRule="evenodd"
                    d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                    clipRule="evenodd"
                  />
                </svg>
              </div>
              <div>
                <p className="font-bold text-white">Stripe Account Linked!</p>
                <p className="text-xs md:text-sm text-emerald-300/80">
                  We synced your Stripe Express status. Your page is ready to receive fan support and direct bank withdrawals.
                </p>
              </div>
            </div>
          )}
          <h1 className="text-3xl md:text-4xl font-black text-white tracking-tight">Welcome, {user.name}!</h1>
          <p className="mt-2 text-base md:text-lg text-slate-400">
            Manage your public page, share your vanity link, and track verified earnings.
          </p>

          <div className="my-8">
            <TabNavigator tabs={tabs} activeTab={activeTab} setActiveTab={setActiveTab} />
          </div>

          <div className="mt-8">{renderContent()}</div>

          {isWithdrawModalOpen && (
            <WithdrawModal
              balance={balance}
              onClose={() => setIsWithdrawModalOpen(false)}
              onConfirm={confirmWithdraw}
              isLoading={isWithdrawing}
            />
          )}
        </div>
      </main>
      <Footer navigateTo={navigateTo} />
    </div>
  );
};

export default DashboardPage;

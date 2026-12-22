import React, { useState, useEffect } from 'react';
import { CreatorProfile, CreatorPost } from '../types';
import Button from '../components/ui/Button';
import { getCreatorFeed, getPublicCreatorStatus, PublicCreatorStatus } from '../services/youtubeService';
import Spinner from '../components/ui/Spinner';
import FeedPostCard from '../components/CreatorCard';
import LogoIcon from '../components/ui/LogoIcon';
import { Page } from '../App';
import Footer from '../components/layout/Footer';
import { useAuth } from '../hooks/useAuth';
import { CheckCircle2, ShieldAlert, Share2, Target, Sparkles } from 'lucide-react';
import toast from 'react-hot-toast';

interface CreatorProfilePageProps {
  creator: CreatorProfile;
  navigateTo: (
    page: Page,
    creator?: CreatorProfile,
    options?: { donationAmount?: number; donationMessage?: string }
  ) => void;
}

const CreatorProfilePage: React.FC<CreatorProfilePageProps> = ({ creator, navigateTo }) => {
  const { user } = useAuth();
  const [feed, setFeed] = useState<CreatorPost[]>([]);
  const [isLoadingFeed, setIsLoadingFeed] = useState(true);
  const [activeTab, setActiveTab] = useState<'feed' | 'about'>('feed');
  const [publicStatus, setPublicStatus] = useState<PublicCreatorStatus | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(true);

  // Quick support widget state
  const [selectedAmount, setSelectedAmount] = useState<number>(10);
  const [quickMessage, setQuickMessage] = useState<string>('');

  useEffect(() => {
    let active = true;
    const fetchStatus = async () => {
      setIsLoadingStatus(true);
      const status = await getPublicCreatorStatus(creator.id);
      if (active) {
        setPublicStatus(status);
        setIsLoadingStatus(false);
      }
    };
    fetchStatus();
    return () => {
      active = false;
    };
  }, [creator.id]);

  useEffect(() => {
    if (creator && activeTab === 'feed' && feed.length === 0) {
      const fetchFeed = async () => {
        setIsLoadingFeed(true);
        const feedResult = await getCreatorFeed(creator.id);
        if (!feedResult.isError) {
          setFeed(feedResult.posts);
        }
        setIsLoadingFeed(false);
      };
      fetchFeed();
    }
  }, [creator, activeTab, feed.length]);

  const mergedCreator: CreatorProfile = publicStatus?.creator
    ? {
        ...creator,
        ...publicStatus.creator,
        avatarUrl: publicStatus.creator.avatarUrl || creator.avatarUrl,
        bannerUrl: publicStatus.creator.bannerUrl || creator.bannerUrl,
        subscribers: publicStatus.creator.subscribers || creator.subscribers,
        claimed: publicStatus.claimed,
        verified: publicStatus.verified,
        stripeOnboardingComplete: publicStatus.payoutsEnabled,
      }
    : creator;

  const isClaimed = Boolean(publicStatus?.claimed ?? creator.claimed);
  const isVerified = Boolean(publicStatus?.verified ?? creator.verified);
  const payoutsEnabled = Boolean(publicStatus?.payoutsEnabled ?? creator.stripeOnboardingComplete);
  const isOwnerViewing = Boolean(user?.claimedCreator?.id === creator.id);
  const totalRaised = Number(mergedCreator.totalEarnings ?? mergedCreator.balance ?? 0);
  const goalAmount = Number(mergedCreator.goalAmount || 0);
  const goalTitle = mergedCreator.goalTitle || '';
  const goalProgressPct = goalAmount > 0 ? Math.min(100, Math.round((totalRaised / goalAmount) * 100)) : 0;

  const handleBack = () => {
    navigateTo(user ? 'dashboard' : 'search');
  };

  const handleCopyShareLink = async () => {
    const vanityPath =
      mergedCreator.handle && /^@[A-Za-z0-9._-]{1,64}$/.test(mergedCreator.handle)
        ? `/${mergedCreator.handle}`
        : `/c/${encodeURIComponent(mergedCreator.id)}`;
    const shareUrl = `${window.location.origin}${vanityPath}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      toast.success('Creator link copied to clipboard!');
    } catch {
      toast.error('Could not copy link. Copy it from your browser address bar.');
    }
  };

  const bannerUrl =
    mergedCreator.bannerUrl ||
    'https://images.unsplash.com/photo-1511376777868-611b54f68947?q=80&w=2070&auto=format&fit=crop';

  return (
    <div className="bg-[#090d16] min-h-screen text-white flex flex-col">
      {/* Back button */}
      <button
        onClick={handleBack}
        className="fixed top-5 left-5 z-50 bg-[#101626]/80 backdrop-blur-md p-3 rounded-full text-slate-200 hover:text-white border border-white/10 hover:border-white/20 shadow-xl transition-all hover:scale-105 cursor-pointer"
        aria-label="Go back"
      >
        <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
        </svg>
      </button>

      {/* Banner */}
      <div
        className="relative w-full h-52 md:h-72 bg-cover bg-center overflow-hidden"
        style={{ backgroundImage: `url("${bannerUrl}")` }}
      >
        <div className="absolute inset-0 bg-gradient-to-t from-[#090d16] via-[#090d16]/40 to-transparent" />
      </div>

      <main className="container mx-auto p-4 md:p-8 flex-grow">
        <div className="flex flex-col md:flex-row items-center md:items-end -mt-16 md:-mt-28 relative z-10 px-4">
          <img
            className="w-24 h-24 sm:w-32 sm:h-32 md:w-40 md:h-40 rounded-full ring-4 ring-[#090d16] bg-slate-800 object-cover shadow-2xl"
            src={mergedCreator.avatarUrl}
            alt={`${mergedCreator.name} avatar`}
            referrerPolicy="no-referrer"
          />
          <div className="md:ml-6 mt-4 md:mt-0 text-center md:text-left flex-grow">
            <div className="flex flex-wrap items-center justify-center md:justify-start gap-2.5">
              <h1 className="text-2xl sm:text-3xl md:text-4xl font-black text-white tracking-tight">
                {mergedCreator.name}
              </h1>
              {!isLoadingStatus && isVerified && (
                <span className="inline-flex items-center gap-1.5 text-xs font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 px-3 py-1 rounded-full">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Verified YouTube Creator
                </span>
              )}
              {!isLoadingStatus && !isClaimed && (
                <span className="inline-flex items-center gap-1.5 text-xs font-bold bg-amber-500/10 text-amber-300 border border-amber-500/30 px-3 py-1 rounded-full">
                  <ShieldAlert className="w-3.5 h-3.5" />
                  Unclaimed Channel
                </span>
              )}
            </div>

            <div className="flex flex-col md:flex-row md:items-center gap-2 md:gap-4 mt-2">
              <a
                href={`https://youtube.com/${mergedCreator.handle}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-base sm:text-lg text-slate-400 hover:text-emerald-400 transition-colors"
              >
                {`youtube.com/${mergedCreator.handle}`}
              </a>
              {isVerified && totalRaised > 0 && (
                <div className="flex items-center gap-1.5 text-emerald-400 font-bold bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-1 rounded-full text-xs sm:text-sm w-fit mx-auto md:mx-0 shadow-sm">
                  <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                  <span>Total Raised: ${totalRaised.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                </div>
              )}
            </div>
          </div>

          <div className="mt-5 md:mt-0 flex items-center gap-3">
            <button
              type="button"
              onClick={handleCopyShareLink}
              className="inline-flex items-center gap-2 px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-sm font-bold text-slate-200 transition-all cursor-pointer"
            >
              <Share2 className="w-4 h-4 text-emerald-400" />
              Share
            </button>
          </div>
        </div>

        {/* Two-column layout: Bio/Goal + Support Action Card */}
        <div className="mt-8 grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-6">
            <div className="glass-panel rounded-2xl p-6 border border-white/10">
              <p className="text-base md:text-lg text-slate-300 leading-relaxed whitespace-pre-wrap">
                {mergedCreator.description
                  ? `${mergedCreator.description.substring(0, 320)}${mergedCreator.description.length > 320 ? '...' : ''}`
                  : 'YouTube Content Creator'}
              </p>
            </div>

            {isVerified && goalAmount > 0 && (
              <div className="glass-panel rounded-2xl p-6 border border-emerald-500/25">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    <Target className="w-5 h-5 text-emerald-400" />
                    <h2 className="font-bold text-white text-base sm:text-lg">
                      {goalTitle || 'Creator Goal'}
                    </h2>
                  </div>
                  <span className="text-sm font-black text-emerald-400">{goalProgressPct}%</span>
                </div>
                <div className="w-full h-3 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-emerald-500 to-green-400 rounded-full transition-all duration-500"
                    style={{ width: `${goalProgressPct}%` }}
                  />
                </div>
                <p className="text-xs text-slate-400 mt-2">
                  <span className="text-white font-bold">${totalRaised.toFixed(2)}</span> raised of{' '}
                  <span className="text-white font-bold">${goalAmount.toLocaleString()}</span> goal
                </p>
              </div>
            )}
          </div>

          {/* Direct Support Card */}
          <div className="glass-panel rounded-3xl p-6 border border-emerald-500/30 shadow-xl">
            {isLoadingStatus ? (
              <div className="py-10 flex justify-center">
                <Spinner />
              </div>
            ) : isVerified && payoutsEnabled ? (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-xl font-black text-white flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-emerald-400" />
                    Support {mergedCreator.name}
                  </h2>
                </div>
                <p className="text-xs text-slate-400">
                  No account needed · Card, Apple Pay & Google Pay · Option to cover fees so {mergedCreator.name} keeps 100%.
                </p>

                <div className="grid grid-cols-4 gap-2">
                  {[5, 10, 25, 50].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setSelectedAmount(preset)}
                      className={`py-2.5 rounded-xl font-black text-sm transition-all cursor-pointer ${
                        selectedAmount === preset
                          ? 'bg-emerald-500 text-black shadow-md shadow-emerald-500/20'
                          : 'bg-white/5 text-slate-300 hover:bg-white/10 border border-white/10'
                      }`}
                    >
                      ${preset}
                    </button>
                  ))}
                </div>

                <textarea
                  rows={2}
                  maxLength={500}
                  value={quickMessage}
                  onChange={(e) => setQuickMessage(e.target.value)}
                  placeholder={`Leave a note for ${mergedCreator.name} (optional)...`}
                  className="w-full rounded-xl border border-white/10 bg-slate-900/90 p-3 text-sm text-white placeholder:text-slate-500 focus:border-emerald-400 focus:ring-1 focus:ring-emerald-400 outline-none"
                />

                <Button
                  variant="success"
                  className="w-full !py-4 text-lg font-black !bg-emerald-500 hover:!bg-emerald-400 !text-black !rounded-xl shadow-lg shadow-emerald-500/25 active:scale-95 transition-all cursor-pointer"
                  onClick={() =>
                    navigateTo('payment', mergedCreator, {
                      donationAmount: selectedAmount,
                      donationMessage: quickMessage,
                    })
                  }
                >
                  <LogoIcon className="w-5 h-5 mr-2" />
                  Money me out · ${selectedAmount}
                </Button>
              </div>
            ) : isVerified && !payoutsEnabled ? (
              <div className="space-y-4 text-center py-2">
                <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-400">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <h2 className="text-lg font-black text-white">Payout Setup In Progress</h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  {mergedCreator.name} has verified their YouTube channel and is finishing Stripe payout onboarding.
                </p>
                {isOwnerViewing && (
                  <Button
                    variant="success"
                    className="w-full !py-3 !bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black !rounded-xl"
                    onClick={() => navigateTo('dashboard')}
                  >
                    Finish Stripe Setup in Dashboard →
                  </Button>
                )}
              </div>
            ) : (
              <div className="space-y-4 text-center py-2">
                <div className="inline-flex items-center justify-center w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/25 text-amber-300">
                  <ShieldAlert className="w-6 h-6" />
                </div>
                <h2 className="text-lg font-black text-white">Channel Not Yet Claimed</h2>
                <p className="text-sm text-slate-400 leading-relaxed">
                  Money Me Out only enables fan tips after a creator cryptographically verifies channel ownership via Google OAuth & YouTube.
                </p>
                <Button
                  variant="success"
                  className="w-full !py-3.5 !bg-emerald-500 hover:!bg-emerald-400 !text-black !font-black !rounded-xl cursor-pointer"
                  onClick={() => navigateTo('signup')}
                >
                  Are you {mergedCreator.name}? Claim Channel →
                </Button>
              </div>
            )}
          </div>
        </div>

        {/* Feed / About Tabs */}
        <div className="mt-10">
          <div className="border-b border-white/10 mb-6">
            <nav className="-mb-px flex space-x-8" aria-label="Tabs">
              <button
                onClick={() => setActiveTab('feed')}
                className={`whitespace-nowrap py-4 px-2 border-b-2 font-bold text-base md:text-lg transition-colors cursor-pointer ${
                  activeTab === 'feed'
                    ? 'border-emerald-400 text-emerald-400'
                    : 'border-transparent text-slate-400 hover:text-white'
                }`}
              >
                Recent Videos
              </button>
              <button
                onClick={() => setActiveTab('about')}
                className={`whitespace-nowrap py-4 px-2 border-b-2 font-bold text-base md:text-lg transition-colors cursor-pointer ${
                  activeTab === 'about'
                    ? 'border-emerald-400 text-emerald-400'
                    : 'border-transparent text-slate-400 hover:text-white'
                }`}
              >
                About
              </button>
            </nav>
          </div>

          {activeTab === 'feed' && (
            <div>
              {isLoadingFeed ? (
                <Spinner />
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                  {feed.map((post) => (
                    <FeedPostCard key={post.id} post={post} />
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'about' && (
            <div className="glass-panel rounded-2xl p-6 border border-white/10">
              <h2 className="text-2xl font-bold text-white mb-4">About {mergedCreator.name}</h2>
              <p className="text-base text-slate-300 leading-relaxed whitespace-pre-wrap">
                {mergedCreator.description || 'No description available.'}
              </p>
            </div>
          )}
        </div>
      </main>
      <Footer navigateTo={navigateTo} />
    </div>
  );
};

export default CreatorProfilePage;

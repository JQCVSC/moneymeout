import React, { useState } from 'react';
import { Page } from '../App';
import { useAuth } from '../hooks/useAuth';
import Logo from '../components/ui/Logo';
import Button from '../components/ui/Button';
import { CreatorProfile } from '../types';
import GoogleIcon from '../components/ui/GoogleIcon';
import Footer from '../components/layout/Footer';
import { ShieldCheck, CheckCircle2, RefreshCw } from 'lucide-react';

interface SignUpPageProps {
  navigateTo: (page: Page) => void;
}

const SignUpPage: React.FC<SignUpPageProps> = ({ navigateTo }) => {
  const [isCreator, setIsCreator] = useState(true);
  const [error, setError] = useState('');
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const { signInWithGoogle, connectYouTubeWithGoogle, claimVerifiedChannel, user, isAuthenticated } = useAuth();

  const [ownedChannels, setOwnedChannels] = useState<CreatorProfile[] | null>(null);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);
  const [selectedCreator, setSelectedCreator] = useState<CreatorProfile | null>(null);

  const handleConnectYouTube = async () => {
    setError('');
    setIsGoogleLoading(true);
    setSelectedCreator(null);
    setOwnedChannels(null);
    try {
      const result = await connectYouTubeWithGoogle();
      if (!result.success) {
        setError(result.error || 'Could not verify your YouTube channel with Google.');
        return;
      }
      const channels = result.channels || [];
      setOwnedChannels(channels);
      setGoogleAccessToken(result.googleAccessToken || null);
      if (channels.length === 1) {
        setSelectedCreator(channels[0]);
      } else if (channels.length === 0) {
        setError('No YouTube channel was found on this Google account. Sign in with the Google account that owns your channel.');
      }
    } catch (err: any) {
      setError(err?.message || 'An unexpected error occurred during YouTube verification.');
    } finally {
      setIsGoogleLoading(false);
    }
  };

  const handleClaimChannel = async () => {
    if (!selectedCreator || !googleAccessToken) {
      setError('Please connect your YouTube account and select an owned channel first.');
      return;
    }
    setError('');
    setIsClaiming(true);
    try {
      const result = await claimVerifiedChannel(selectedCreator.id, googleAccessToken);
      if (result.success) {
        navigateTo('dashboard');
      } else {
        setError(result.error || 'Failed to claim your verified YouTube channel.');
      }
    } catch (err: any) {
      setError(err?.message || 'An unexpected error occurred while claiming your channel.');
    } finally {
      setIsClaiming(false);
    }
  };

  const handleFanGoogleSignUp = async () => {
    setError('');
    setIsGoogleLoading(true);
    try {
      const result = await signInWithGoogle();
      if (result.success) {
        navigateTo('dashboard');
      } else {
        setError(result.error || 'Could not complete Google sign-up. Please try again.');
      }
    } catch (err: any) {
      setError(err?.message || 'An unexpected error occurred. Please try again.');
    } finally {
      setIsGoogleLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-[#090d16] text-white p-4 relative overflow-hidden">
       {/* Background ambient glow */}
       <div className="absolute top-1/4 left-1/2 -translate-x-1/2 w-96 h-96 bg-emerald-500/10 rounded-full blur-[120px] pointer-events-none"></div>

       <button 
            onClick={() => navigateTo('search')}
            className="fixed top-5 left-5 z-50 bg-[#101626]/80 backdrop-blur-md p-3 rounded-full text-slate-200 hover:text-white border border-white/10 hover:border-white/20 shadow-xl transition-all hover:scale-105"
            aria-label="Go back to search"
        >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
        </button>
      <div className="w-full max-w-lg relative z-10">
        <div className="flex justify-center mb-8">
            <Logo />
        </div>
        <div className="glass-panel p-8 md:p-10 rounded-3xl shadow-2xl border border-white/10">
          <div className="flex justify-center mb-6">
            <div className="inline-flex p-1.5 bg-white/5 border border-white/10 rounded-2xl">
              <button 
                onClick={() => { setIsCreator(true); setError(''); }}
                className={`px-6 py-2.5 rounded-xl font-bold text-sm transition-all ${isCreator ? 'bg-emerald-500 text-black shadow-md shadow-emerald-500/20' : 'text-slate-400 hover:text-white'}`}
              >
                Creator
              </button>
              <button 
                onClick={() => { setIsCreator(false); setError(''); setSelectedCreator(null); }}
                className={`px-6 py-2.5 rounded-xl font-bold text-sm transition-all ${!isCreator ? 'bg-emerald-500 text-black shadow-md shadow-emerald-500/20' : 'text-slate-400 hover:text-white'}`}
              >
                Fan
              </button>
            </div>
          </div>

          <h1 className="font-heading text-2xl md:text-3xl font-black text-white text-center tracking-tight">
            {isCreator ? 'Verify & Claim Your Channel' : 'Track Your Creator Support'}
          </h1>
          <p className="mt-2.5 text-sm sm:text-base text-center text-slate-400 max-w-md mx-auto mb-8">
            {isCreator
              ? 'We verify channel ownership directly via Google OAuth & the YouTube API so fans know every dollar goes to the real you.'
              : 'Optional for fans — you can tip any verified creator as a guest, or sign in to view your support history.'}
          </p>
          
          {isAuthenticated && user?.claimedCreator ? (
            <div className="text-center py-6 space-y-4">
              <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-2xl p-5 text-left">
                <p className="text-emerald-400 font-bold mb-1 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4" />
                  Verified Creator Account Active
                </p>
                <p className="text-slate-300 text-sm">
                  Signed in as <span className="text-white font-semibold">{user.name}</span> with verified channel <span className="text-emerald-400 font-semibold">{user.claimedCreator.name}</span> ({user.claimedCreator.handle}).
                </p>
              </div>
              <Button 
                onClick={() => navigateTo('dashboard')} 
                variant="primary" 
                className="w-full !py-4 !text-base !font-bold rounded-xl shadow-lg !bg-emerald-500 !text-black hover:!bg-emerald-400 hover:scale-[1.01] active:scale-95 transition-all"
              >
                Go to Creator Dashboard →
              </Button>
            </div>
          ) : isCreator ? (
            <div className="space-y-6">
              {/* Step 1: Google OAuth + YouTube Ownership Proof */}
              <div className="bg-emerald-500/5 border border-emerald-500/20 rounded-2xl p-4 flex items-start gap-3">
                <ShieldCheck className="w-5 h-5 text-emerald-400 flex-shrink-0 mt-0.5" />
                <div className="text-xs text-slate-300 leading-relaxed">
                  <span className="font-bold text-white block mb-0.5">Cryptographic Channel Verification</span>
                  Sign in with the Google account that manages your YouTube channel. We request read-only YouTube access solely to verify channel ownership—we can never post or edit your channel.
                </div>
              </div>

              {!ownedChannels || ownedChannels.length === 0 ? (
                <div className="space-y-4">
                  {error && <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 p-3.5 rounded-xl text-center">{error}</p>}
                  <Button
                    onClick={handleConnectYouTube}
                    variant="secondary"
                    className="w-full !py-4 !text-base !font-bold rounded-xl shadow-lg !bg-white hover:!bg-slate-100 !text-black hover:scale-[1.01] active:scale-95 transition-all"
                    isLoading={isGoogleLoading}
                  >
                    <GoogleIcon className="w-5 h-5 mr-3" />
                    Verify YouTube Channel with Google
                  </Button>
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
                    <span className="text-xs sm:text-sm font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4" />
                      {ownedChannels.length === 1 ? 'Verified Channel Found' : 'Select Your Owned Channel'}
                    </span>
                    <button
                      type="button"
                      onClick={handleConnectYouTube}
                      className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white transition-colors"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Switch Google Account
                    </button>
                  </div>

                  <div className="space-y-2 max-h-64 overflow-y-auto">
                    {ownedChannels.map((channel) => {
                      const isSelected = selectedCreator?.id === channel.id;
                      return (
                        <button
                          key={channel.id}
                          type="button"
                          onClick={() => setSelectedCreator(channel)}
                          className={`w-full flex items-center gap-3.5 p-4 rounded-2xl text-left transition-all border ${
                            isSelected
                              ? 'bg-emerald-500/15 border-emerald-500/50 shadow-md shadow-emerald-500/10'
                              : 'bg-white/5 border-white/10 hover:bg-white/10'
                          }`}
                        >
                          <img
                            src={channel.avatarUrl}
                            className="w-12 h-12 rounded-full object-cover flex-shrink-0 ring-2 ring-emerald-500/40 bg-slate-800"
                            alt=""
                            referrerPolicy="no-referrer"
                          />
                          <div className="truncate flex-grow">
                            <p className="font-bold text-white text-base truncate">{channel.name}</p>
                            <p className="text-xs text-emerald-400 font-medium">{channel.handle}</p>
                            <p className="text-xs text-slate-400 mt-0.5">
                              {Number(channel.subscribers || 0).toLocaleString()} subscribers
                            </p>
                          </div>
                          {isSelected && (
                            <span className="text-xs font-black text-black bg-emerald-400 px-2.5 py-1 rounded-full">
                              Selected
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {error && <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 p-3.5 rounded-xl text-center">{error}</p>}

                  <Button
                    onClick={handleClaimChannel}
                    variant="success"
                    className="w-full !py-4 !text-base !font-black !rounded-xl shadow-lg shadow-emerald-500/20 !bg-emerald-500 hover:!bg-emerald-400 !text-black active:scale-95 transition-all"
                    isLoading={isClaiming}
                    disabled={!selectedCreator}
                  >
                    Claim Verified Channel →
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {error && <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 p-3 rounded-xl text-center">{error}</p>}
              <Button 
                onClick={handleFanGoogleSignUp} 
                variant="secondary" 
                className="w-full !py-4 !text-base !font-bold rounded-xl shadow-lg !bg-white hover:!bg-slate-100 !text-black hover:scale-[1.01] active:scale-95 transition-all" 
                isLoading={isGoogleLoading}
              >
                <GoogleIcon className="w-5 h-5 mr-3" />
                Sign up with Google
              </Button>
              <button
                type="button"
                onClick={() => navigateTo('search')}
                className="w-full text-center text-xs text-slate-400 hover:text-emerald-400 transition-colors pt-1"
              >
                Or skip sign-up and support creators as a guest →
              </button>
            </div>
          )}
        </div>
        <p className="text-center text-slate-400 mt-6 text-sm">
          Already have an account?{' '}
          <button onClick={() => navigateTo('login')} className="font-bold text-emerald-400 hover:underline">
            Log In
          </button>
        </p>
      </div>
      <Footer navigateTo={navigateTo} />
    </div>
  );
};

export default SignUpPage;

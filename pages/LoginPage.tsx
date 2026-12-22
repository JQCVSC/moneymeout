import React, { useState } from 'react';
import { Page } from '../App';
import { useAuth } from '../hooks/useAuth';
import Logo from '../components/ui/Logo';
import Button from '../components/ui/Button';
import GoogleIcon from '../components/ui/GoogleIcon';
import Footer from '../components/layout/Footer';

import { CreatorProfile } from '../types';

interface LoginPageProps {
  navigateTo: (page: Page, creator?: CreatorProfile, options?: { donationAmount?: number; donationMessage?: string }) => void;
  redirectPage?: Page;
  redirectOptions?: {
    creator?: CreatorProfile;
    donationAmount?: number;
    donationMessage?: string;
  };
}

const LoginPage: React.FC<LoginPageProps> = ({ navigateTo, redirectPage, redirectOptions }) => {
  const [error, setError] = useState('');
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const { signInWithGoogle } = useAuth();

  const handleGoogleSignIn = async () => {
    setError('');
    setIsGoogleLoading(true);
    const result = await signInWithGoogle();
    if (result.success) {
      if (redirectPage) {
        navigateTo(redirectPage, redirectOptions?.creator, { donationAmount: redirectOptions?.donationAmount, donationMessage: redirectOptions?.donationMessage });
      } else {
        navigateTo('dashboard');
      }
    } else {
      setError(result.error || 'Could not sign in with Google. Please try again.');
    }
    setIsGoogleLoading(false);
  };

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-[#090d16] text-white p-4 relative overflow-hidden">
       {/* Ambient glow */}
       <div className="absolute top-1/4 left-1/2 -translate-x-1/2 w-96 h-96 bg-emerald-500/10 rounded-full blur-[120px] pointer-events-none"></div>

       <button 
            onClick={() => navigateTo('search')}
            className="fixed top-5 left-5 z-50 bg-[#101626]/80 backdrop-blur-md p-3 rounded-full text-slate-200 hover:text-white border border-white/10 hover:border-white/20 shadow-xl transition-all hover:scale-105"
            aria-label="Go back to search"
        >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
        </button>

      <div className="w-full max-w-md relative z-10">
        <div className="flex justify-center mb-8">
            <Logo />
        </div>
        <div className="glass-panel p-8 md:p-10 rounded-3xl shadow-2xl border border-white/10">
          <h1 className="text-2xl md:text-3xl font-black text-center text-white mb-2 tracking-tight">Welcome Back!</h1>
          <p className="text-center text-slate-400 mb-6 text-sm">Sign in securely with Google to support creators or manage your page.</p>
          <div className="space-y-4">
            <Button
              type="button"
              onClick={handleGoogleSignIn}
              variant="secondary"
              className="w-full !py-3.5 !text-base !font-bold !bg-white hover:!bg-slate-100 !text-black rounded-xl shadow-lg transition-all"
              isLoading={isGoogleLoading}
            >
              <GoogleIcon className="w-5 h-5 mr-3" />
              Sign in with Google
            </Button>
            {error && <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 p-3 rounded-xl text-center">{error}</p>}
          </div>
        </div>
        <p className="text-center text-slate-400 mt-6 text-sm">
          Don't have an account?{' '}
          <button onClick={() => navigateTo('signup')} className="font-bold text-emerald-400 hover:underline">
            Sign up
          </button>
        </p>
      </div>
      <Footer navigateTo={navigateTo} />
    </div>
  );
};

export default LoginPage;
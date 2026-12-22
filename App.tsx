import React, { useState, useEffect, useCallback } from 'react';
import SearchPage from './pages/SearchPage';
import CreatorProfilePage from './pages/CreatorProfilePage';
import LoginPage from './pages/LoginPage';
import SignUpPage from './pages/SignUpPage';
import DashboardPage from './pages/DashboardPage';
import PaymentPage from './pages/PaymentPage';
import PaymentSuccessPage from './pages/PaymentSuccessPage';
import ContactPage from './pages/ContactPage';
import TermsPage from './pages/TermsPage';
import PrivacyPage from './pages/PrivacyPage';
import { CreatorProfile } from './types';
import { useAuth } from './hooks/useAuth';
import Spinner from './components/ui/Spinner';
import {
  fetchChannelDetailsByIds,
  getCreatorByHandle,
  getPublicCreatorStatus,
  searchCreators,
} from './services/youtubeService';
import { Toaster } from 'react-hot-toast';

export type Page =
  | 'search'
  | 'profile'
  | 'login'
  | 'signup'
  | 'dashboard'
  | 'payment'
  | 'paymentSuccess'
  | 'contact'
  | 'terms'
  | 'privacy';

export type Route = {
  page: Page;
  creatorProfile?: CreatorProfile;
  donationAmount?: number;
  donationMessage?: string;
  paymentIntentId?: string;
  clientSecret?: string;
};

function buildUrlForRoute(
  page: Page,
  creatorProfile?: CreatorProfile,
  options?: { donationAmount?: number; donationMessage?: string; paymentIntentId?: string }
): string {
  switch (page) {
    case 'profile': {
      if (creatorProfile?.handle && /^@[A-Za-z0-9._-]{1,64}$/.test(creatorProfile.handle)) {
        return `/${creatorProfile.handle}`;
      }
      if (creatorProfile?.id) {
        return `/c/${encodeURIComponent(creatorProfile.id)}`;
      }
      return '/';
    }
    case 'payment': {
      const params = new URLSearchParams();
      if (options?.donationAmount) params.set('amount', options.donationAmount.toString());
      if (options?.donationMessage) params.set('message', options.donationMessage);
      const qs = params.toString();
      if (creatorProfile?.id) {
        return `/support/${encodeURIComponent(creatorProfile.id)}${qs ? `?${qs}` : ''}`;
      }
      return '/';
    }
    case 'paymentSuccess': {
      const params = new URLSearchParams();
      if (creatorProfile?.id) params.set('creatorId', creatorProfile.id);
      if (options?.donationAmount) params.set('amount', options.donationAmount.toString());
      if (options?.donationMessage) params.set('message', options.donationMessage);
      if (options?.paymentIntentId) params.set('payment_intent', options.paymentIntentId);
      const qs = params.toString();
      return `/payment-success${qs ? `?${qs}` : ''}`;
    }
    case 'dashboard':
      return '/dashboard';
    case 'login':
      return '/login';
    case 'signup':
      return '/signup';
    case 'contact':
      return '/contact';
    case 'terms':
      return '/terms';
    case 'privacy':
      return '/privacy';
    case 'search':
    default:
      return '/';
  }
}

async function resolveCreatorById(creatorId: string): Promise<CreatorProfile | null> {
  const [publicStatus, ytResult] = await Promise.all([
    getPublicCreatorStatus(creatorId),
    fetchChannelDetailsByIds([creatorId]),
  ]);

  const ytCreator = ytResult.creators[0] || null;
  if (publicStatus.claimed && publicStatus.creator) {
    return {
      ...(ytCreator || {}),
      ...publicStatus.creator,
      subscribers: publicStatus.creator.subscribers || ytCreator?.subscribers || 0,
      bannerUrl: publicStatus.creator.bannerUrl || ytCreator?.bannerUrl || '',
      avatarUrl: publicStatus.creator.avatarUrl || ytCreator?.avatarUrl || '',
      claimed: true,
      verified: publicStatus.verified,
      stripeOnboardingComplete: publicStatus.payoutsEnabled,
    };
  }
  return ytCreator;
}

async function resolveCreatorByHandle(rawHandle: string): Promise<CreatorProfile | null> {
  const cleanHandle = rawHandle.replace(/^@+/, '').trim();
  if (!cleanHandle) return null;

  const byHandle = await getCreatorByHandle(cleanHandle);
  if (byHandle.claimed && byHandle.creator) {
    return {
      ...byHandle.creator,
      claimed: true,
      verified: byHandle.verified,
      stripeOnboardingComplete: byHandle.payoutsEnabled,
    };
  }

  // Fallback to YouTube channel search so unclaimed /@handle links still render gracefully
  const ytSearch = await searchCreators(`@${cleanHandle}`);
  if (!ytSearch.isError && ytSearch.creators.length > 0) {
    const exactMatch = ytSearch.creators.find(
      (c) => c.handle.replace(/^@+/, '').toLowerCase() === cleanHandle.toLowerCase()
    );
    return exactMatch || ytSearch.creators[0];
  }
  return null;
}

const App: React.FC = () => {
  const [route, setRoute] = useState<Route>({ page: 'search' });
  const [isResolvingRoute, setIsResolvingRoute] = useState<boolean>(true);
  const { isAuthenticated, user, isLoading: isAuthLoading } = useAuth();

  const resolveCurrentLocation = useCallback(async () => {
    setIsResolvingRoute(true);
    try {
      const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
      const params = new URLSearchParams(window.location.search);
      const queryPage = params.get('page') as Page | null;
      const queryCreatorId = params.get('creatorId');
      const amount = params.get('amount');
      const message = params.get('message');
      const paymentIntentId = params.get('payment_intent');

      // 1. Vanity handle path: /@handle
      if (pathname.startsWith('/@') && pathname.length > 2) {
        const handle = decodeURIComponent(pathname.slice(1));
        const creator = await resolveCreatorByHandle(handle);
        if (creator) {
          setRoute({ page: 'profile', creatorProfile: creator });
          return;
        }
        setRoute({ page: 'search' });
        return;
      }

      // 2. Creator ID path: /c/:creatorId
      if (pathname.startsWith('/c/') && pathname.length > 3) {
        const creatorId = decodeURIComponent(pathname.slice(3));
        const creator = await resolveCreatorById(creatorId);
        if (creator) {
          setRoute({ page: 'profile', creatorProfile: creator });
          return;
        }
        setRoute({ page: 'search' });
        return;
      }

      // 3. Support / checkout path: /support/:creatorId
      if (pathname.startsWith('/support/') && pathname.length > 9) {
        const creatorId = decodeURIComponent(pathname.slice(9));
        const creator = await resolveCreatorById(creatorId);
        if (creator) {
          setRoute({
            page: 'payment',
            creatorProfile: creator,
            donationAmount: amount ? parseFloat(amount) : 10,
            donationMessage: message || undefined,
          });
          return;
        }
        setRoute({ page: 'search' });
        return;
      }

      // 4. Clean path routes
      if (pathname === '/dashboard') {
        setRoute({ page: 'dashboard' });
        return;
      }
      if (pathname === '/login') {
        setRoute({ page: 'login' });
        return;
      }
      if (pathname === '/signup') {
        setRoute({ page: 'signup' });
        return;
      }
      if (pathname === '/contact') {
        setRoute({ page: 'contact' });
        return;
      }
      if (pathname === '/terms') {
        setRoute({ page: 'terms' });
        return;
      }
      if (pathname === '/privacy') {
        setRoute({ page: 'privacy' });
        return;
      }
      if (pathname === '/payment-success' && queryCreatorId && amount) {
        const creator = await resolveCreatorById(queryCreatorId);
        if (creator) {
          setRoute({
            page: 'paymentSuccess',
            creatorProfile: creator,
            donationAmount: parseFloat(amount),
            donationMessage: message || undefined,
            paymentIntentId: paymentIntentId || undefined,
          });
          return;
        }
      }

      // 5. Legacy query-parameter routing (?page=...)
      if (queryPage === 'paymentSuccess' && queryCreatorId && amount) {
        const creator = await resolveCreatorById(queryCreatorId);
        if (creator) {
          setRoute({
            page: 'paymentSuccess',
            creatorProfile: creator,
            donationAmount: parseFloat(amount),
            donationMessage: message || undefined,
            paymentIntentId: paymentIntentId || undefined,
          });
          return;
        }
      } else if (queryPage === 'payment' && queryCreatorId) {
        const creator = await resolveCreatorById(queryCreatorId);
        if (creator) {
          setRoute({
            page: 'payment',
            creatorProfile: creator,
            donationAmount: amount ? parseFloat(amount) : 10,
            donationMessage: message || undefined,
          });
          return;
        }
      } else if (queryPage === 'profile' && queryCreatorId) {
        const creator = await resolveCreatorById(queryCreatorId);
        if (creator) {
          setRoute({ page: 'profile', creatorProfile: creator });
          return;
        }
      } else if (queryPage) {
        setRoute({ page: queryPage });
        return;
      }

      setRoute({ page: 'search' });
    } finally {
      setIsResolvingRoute(false);
    }
  }, []);

  useEffect(() => {
    resolveCurrentLocation();

    const handlePopState = (event: PopStateEvent) => {
      if (event.state && event.state.page) {
        setRoute(event.state);
      } else {
        resolveCurrentLocation();
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [resolveCurrentLocation]);

  // Redirect signed-in users landing on root `/` to `/dashboard`, without hijacking deep links (/@handle, /support, etc.)
  useEffect(() => {
    if (isAuthLoading || isResolvingRoute) return;

    const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
    const params = new URLSearchParams(window.location.search);
    const pageParam = params.get('page');

    if (isAuthenticated && user && route.page === 'search' && pathname === '/' && (!pageParam || pageParam === 'search')) {
      setRoute({ page: 'dashboard' });
      window.history.replaceState({ page: 'dashboard' }, '', '/dashboard');
    } else if (!isAuthenticated && route.page === 'dashboard') {
      setRoute({ page: 'login' });
      window.history.replaceState({ page: 'login' }, '', '/login');
    }
  }, [isAuthLoading, isResolvingRoute, isAuthenticated, user, route.page]);

  // Dynamically update document title based on active route
  useEffect(() => {
    let title = 'Money Me Out - Direct-to-Bank Monetization for YouTube Creators';
    switch (route.page) {
      case 'dashboard':
        title = 'Dashboard | Money Me Out';
        break;
      case 'login':
        title = 'Log In | Money Me Out';
        break;
      case 'signup':
        title = 'Sign Up | Money Me Out';
        break;
      case 'profile':
        title = route.creatorProfile?.name ? `${route.creatorProfile.name} | Money Me Out` : 'Creator Profile | Money Me Out';
        break;
      case 'payment':
        title = route.creatorProfile?.name ? `Support ${route.creatorProfile.name} | Money Me Out` : 'Support Creator | Money Me Out';
        break;
      case 'paymentSuccess':
        title = 'Payment Successful | Money Me Out';
        break;
      case 'contact':
        title = 'Contact | Money Me Out';
        break;
      case 'terms':
        title = 'Terms & Conditions | Money Me Out';
        break;
      case 'privacy':
        title = 'Privacy Policy | Money Me Out';
        break;
      case 'search':
      default:
        title = 'Money Me Out - Direct-to-Bank Monetization for YouTube Creators';
        break;
    }
    document.title = title;
  }, [route]);

  const navigateTo = (
    page: Page,
    creatorProfile?: CreatorProfile,
    options?: {
      donationAmount?: number;
      donationMessage?: string;
      paymentIntentId?: string;
      clientSecret?: string;
    }
  ) => {
    const newRoute: Route = { page, creatorProfile, ...options };
    setRoute(newRoute);

    // Strip clientSecret from browser history URL & state persistence
    const historyState: Route = {
      page,
      creatorProfile,
      donationAmount: options?.donationAmount,
      donationMessage: options?.donationMessage,
      paymentIntentId: options?.paymentIntentId,
    };
    const newUrl = buildUrlForRoute(page, creatorProfile, options);
    window.history.pushState(historyState, '', newUrl);
    window.scrollTo(0, 0);
  };

  const handleSelectCreator = (creator: CreatorProfile) => {
    navigateTo('profile', creator);
  };

  const renderPage = () => {
    if (isAuthLoading || isResolvingRoute) {
      return (
        <div className="flex items-center justify-center min-h-screen bg-[#090d16]">
          <Spinner />
        </div>
      );
    }

    switch (route.page) {
      case 'login':
        return <LoginPage navigateTo={navigateTo} />;
      case 'signup':
        return <SignUpPage navigateTo={navigateTo} />;
      case 'dashboard':
        if (!isAuthenticated || !user) {
          return <LoginPage navigateTo={navigateTo} />;
        }
        return <DashboardPage navigateTo={navigateTo} onSelectCreator={handleSelectCreator} />;
      case 'contact':
        return <ContactPage navigateTo={navigateTo} />;
      case 'terms':
        return <TermsPage navigateTo={navigateTo} />;
      case 'privacy':
        return <PrivacyPage navigateTo={navigateTo} />;
      case 'payment':
        // Frictionless guest checkout — NO forced login wall!
        if (route.creatorProfile) {
          return (
            <PaymentPage
              creator={route.creatorProfile}
              amount={route.donationAmount || 10}
              message={route.donationMessage || ''}
              navigateTo={navigateTo}
              user={user}
            />
          );
        }
        return <SearchPage onSelectCreator={handleSelectCreator} navigateTo={navigateTo} />;
      case 'paymentSuccess':
        if (route.creatorProfile && route.donationAmount) {
          return (
            <PaymentSuccessPage
              creator={route.creatorProfile}
              amount={route.donationAmount}
              message={route.donationMessage}
              paymentIntentId={route.paymentIntentId}
              clientSecret={route.clientSecret}
              navigateTo={navigateTo}
            />
          );
        }
        return <SearchPage onSelectCreator={handleSelectCreator} navigateTo={navigateTo} />;
      case 'profile':
        if (route.creatorProfile) {
          return <CreatorProfilePage creator={route.creatorProfile} navigateTo={navigateTo} />;
        }
        return <SearchPage onSelectCreator={handleSelectCreator} navigateTo={navigateTo} />;
      case 'search':
      default:
        return <SearchPage onSelectCreator={handleSelectCreator} navigateTo={navigateTo} />;
    }
  };

  return (
    <div className="min-h-screen bg-[var(--background-color)]">
      <Toaster />
      {renderPage()}
    </div>
  );
};

export default App;

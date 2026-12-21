import { lazy, Suspense, useState, useEffect, useLayoutEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import OfflineBanner from './components/common/OfflineBanner';
import InstallPrompt from './components/common/InstallPrompt';
import PageLoader from './components/common/PageLoader';
import SplashScreen from './components/common/SplashScreen';
import { DEPARTMENT_STORAGE_KEY, WORKER_CONFIRMED_KEY, WORKER_STORAGE_KEY } from './constants';
import ChunkErrorBoundary, {
  clearChunkReloadAttempt,
  isChunkLoadError,
  recoverFromChunkLoadError,
} from './components/common/ChunkErrorBoundary';

const HomePage = lazy(() => import('./pages/HomePage'));
const WorkerPage = lazy(() => import('./pages/WorkerPage'));
import SalesPage from './pages/SalesPage';
const TabletWorkerPage = lazy(() => import('./pages/TabletWorkerPage'));
const AdminPage = lazy(() => import('./pages/AdminPage'));
const WorkerSearchPage = lazy(() => import('./pages/WorkerSearchPage'));
const WorkerUpdatePage = lazy(() => import('./pages/WorkerUpdatePage'));
const WorkerSelectPage = lazy(() => import('./pages/WorkerSelectPage'));
const WorkerStationPage = lazy(() => import('./pages/WorkerStationPage'));
const WorkerStationViewPage = lazy(() => import('./pages/WorkerStationViewPage'));
const OrderEntryPage = lazy(() => import('./pages/OrderEntryPage'));
const OrderDetailPage = lazy(() => import('./pages/OrderDetailPage'));
const SalesLoginPage = lazy(() => import('./pages/SalesLoginPage'));
const SalesMyPage = lazy(() => import('./pages/SalesMyPage'));
const TrackPage = lazy(() => import('./pages/TrackPage'));
const GuidePage = lazy(() => import('./pages/GuidePage'));
const SmsHistoryPage = lazy(() => import('./pages/SmsHistoryPage'));
const MaterialsPage = lazy(() => import('./pages/MaterialsPage'));

function ScrollToTop() {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

function MobileHeaderBar() {
  const location = useLocation();
  const isWorker = location.pathname.startsWith('/worker');

  if (!isWorker) return null;

  return (
    <div className="mobile-header-bar mobile-header-bar--visible">
      한성쇼케이스 생산 현황
    </div>
  );
}

function AnimatedPage({ children }) {
  const location = useLocation();
  const isPublicGuideRoute = location.pathname === '/guide' || location.pathname.startsWith('/guide/');

  if (isPublicGuideRoute) {
    return children;
  }

  return (
    <div key={location.pathname} className="page-transition-enter-active" style={{
      animation: 'pageEnter 0.3s cubic-bezier(0.32, 0.72, 0, 1) both',
      willChange: 'opacity, transform',
    }}>
      {children}
    </div>
  );
}

function AppRoutes() {
  const location = useLocation();
  const isRetiredWorkerSession = sessionStorage.getItem(WORKER_STORAGE_KEY) === '강종효';
  const isWorkerRoute = location.pathname === '/worker' || location.pathname.startsWith('/worker/');
  const shouldRedirectRetiredWorker = isRetiredWorkerSession && (isWorkerRoute || location.pathname === '/tablet');

  useLayoutEffect(() => {
    if (!shouldRedirectRetiredWorker) return;
    sessionStorage.removeItem(WORKER_STORAGE_KEY);
    sessionStorage.removeItem(DEPARTMENT_STORAGE_KEY);
    sessionStorage.removeItem(WORKER_CONFIRMED_KEY);
  }, [shouldRedirectRetiredWorker]);

  if (shouldRedirectRetiredWorker) {
    return <Navigate to="/worker/select" replace />;
  }

  return (
    <AnimatedPage>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/worker" element={<WorkerPage />} />
        <Route path="/worker/select" element={<WorkerSelectPage />} />
        <Route path="/worker/search" element={<WorkerSearchPage />} />
        <Route path="/worker/update/:id" element={<WorkerUpdatePage />} />
        <Route path="/worker/station" element={<WorkerStationPage />} />
        <Route path="/worker/station/:stepName" element={<WorkerStationViewPage />} />
        <Route path="/tablet" element={<TabletWorkerPage />} />
        <Route path="/orders/new" element={<OrderEntryPage />} />
        <Route path="/orders/:id" element={<OrderDetailPage />} />
        <Route path="/sales" element={<SalesPage />} />
        <Route path="/sales/login" element={<SalesLoginPage />} />
        <Route path="/sales/my" element={<SalesMyPage />} />
        <Route path="/admin" element={<AdminPage />} />
        <Route path="/sms-history" element={<SmsHistoryPage />} />
        <Route path="/materials" element={<MaterialsPage />} />
        {/* 고객용 공개 조회·사용안내 페이지 — 인증/로그인 리다이렉트 없음 */}
        <Route path="/track/:token" element={<TrackPage />} />
        <Route path="/guide" element={<GuidePage />} />
        <Route path="/guide/:token" element={<GuidePage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AnimatedPage>
  );
}

function AppShell({ appReady, isOffline }) {
  const { pathname } = useLocation();
  const isPublicGuideRoute = pathname === '/guide' || pathname.startsWith('/guide/');
  // 고객 현황 화면(/track/…)에는 직원용 '앱 설치' 안내 창을 띄우지 않는다.
  const isPublicTrackRoute = pathname === '/track' || pathname.startsWith('/track/');

  return (
    <>
      <ScrollToTop />
      {!appReady && !isPublicGuideRoute && <SplashScreen />}
      <MobileHeaderBar />
      <OfflineBanner show={isOffline} />
      {!isPublicGuideRoute && !isPublicTrackRoute && <InstallPrompt />}
      <ChunkErrorBoundary>
        <Suspense fallback={<PageLoader />}>
          <AppRoutes />
        </Suspense>
      </ChunkErrorBoundary>
      {!isPublicGuideRoute && (
        <footer className="app-footer-brand">잘 만든 제품은 고객의 삶을 바꿉니다.</footer>
      )}
    </>
  );
}

export default function App() {
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  const [appReady, setAppReady] = useState(false);

  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    const handleUnhandledRejection = (event) => {
      if (isChunkLoadError(event.reason) && recoverFromChunkLoadError()) {
        event.preventDefault();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    // Signal app ready after mount
    const timer = setTimeout(() => {
      setAppReady(true);
      clearChunkReloadAttempt();
      window.dispatchEvent(new Event('app-ready'));
    }, 100);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
      clearTimeout(timer);
    };
  }, []);

  return (
    <BrowserRouter>
      <AppShell appReady={appReady} isOffline={isOffline} />
    </BrowserRouter>
  );
}

import React, { useState, useEffect, lazy, Suspense } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import Login from './components/Login';
import SkyLoadingScreen from './components/SkyLoadingScreen';
import tokenService from './services/tokenService';
import cacheManager from './utils/cacheManager';
import enhancedApiService from './utils/enhancedApiService';
import dataFreshnessTracker from './utils/dataFreshness';
import assetVersioning from './utils/assetVersioning';
import './App.css';

// Lazy load heavy dashboard components for better performance
const Dashboard = lazy(() => import('./components/Dashboard'));
const TeacherDashboard = lazy(() => import('./components/TeacherDashboard'));
const AdminDashboard = lazy(() => import('./components/AdminDashboard'));
const BatchDetailsPage = lazy(() => import('./components/BatchDetailsPage'));
const TeacherBatchDetailsPage = lazy(() => import('./components/TeacherBatchDetailsPage'));
const OneToOneBatchManagement = lazy(() => import('./components/OneToOneBatchManagement'));
const StudentAnalyticsDashboard = lazy(() => import('./components/StudentAnalyticsDashboard'));
const ResourcesHome = lazy(() => import('./components/ResourcesHome'));
const StudentAssessmentView = lazy(() => import('./components/StudentAssessmentView'));
const StudentAssessmentResults = lazy(() => import('./components/StudentAssessmentResults'));
const ZoomLiveClassroom = lazy(() => import('./components/ZoomLiveClassroom'));

const LoadingSpinner = () => (
  <SkyLoadingScreen
    message="Loading"
    subtext="Preparing your Sky States workspace"
  />
);

// Service Worker Registration
const registerServiceWorker = async () => {
  if ('serviceWorker' in navigator) {
    try {
      const registration = await navigator.serviceWorker.register('/service-worker.js');
      console.log('Service Worker registered with scope:', registration.scope);
    } catch (error) {
      console.log('Service Worker registration failed:', error);
    }
  }
};

function App() {
  const readStoredUser = () => {
    try {
      const token = localStorage.getItem('token');
      const userData = localStorage.getItem('user');

      if (!token || !userData) return null;

      const parsedUser = JSON.parse(userData);
      if (parsedUser.role === 'mentor') {
        parsedUser.role = 'teacher';
      }

      return parsedUser;
    } catch (error) {
      console.error('Failed to restore session from storage:', error);
      return null;
    }
  };

  const [user, setUser] = useState(() => readStoredUser());
  const [isAuthenticated, setIsAuthenticated] = useState(() => Boolean(readStoredUser()));
  const [sessionWarning, setSessionWarning] = useState(null);

  useEffect(() => {
    if (isAuthenticated && user) {
      // Setup token monitoring for authenticated users
      setupTokenMonitoring();
    }
    
    // Register service worker for performance caching
    registerServiceWorker();
    
    // Initialize cache management utilities
    initializeCacheManagement();
    
    return () => {
      tokenService.stopTokenValidation();
      tokenService.clearAxiosInterceptor();
    };
  }, []);

  useEffect(() => {
    if (isAuthenticated && user?.role === 'student') {
      document.body.classList.add('dark-mode');
    } else {
      document.body.classList.remove('dark-mode');
    }
  }, [user, isAuthenticated]);
  const initializeCacheManagement = () => {
  try {
    // Setup automatic cache clearing on navigation and auth changes
    cacheManager.setupAutoClear();
    
    // Register common data trackers for freshness monitoring
    if (isAuthenticated && user) {
      // Dashboard data tracker
      dataFreshnessTracker.registerTracker('dashboard', {
        url: '/api/dashboard/stats',
        type: 'dashboard',
        autoRefresh: true,
        refetchCallback: async () => {
          // This would be implemented in the dashboard component
          console.log('Refreshing dashboard data');
        }
      });
      
      // Activity data tracker
      dataFreshnessTracker.registerTracker('activity', {
        url: '/api/activity/recent',
        type: 'activity',
        autoRefresh: true,
        refetchCallback: async () => {
          // This would be implemented in the activity component
          console.log('Refreshing activity data');
        }
      });
    }
    
    console.log('Cache management initialized successfully');
  } catch (error) {
    console.error('Error initializing cache management:', error);
  }
};

const setupTokenMonitoring = () => {
  try {
    // Setup axios interceptor for 401 handling
    tokenService.setupAxiosInterceptor((message) => {
      console.log('Auto-logout triggered:', message);
      handleAutoLogout(message);
    });

    // Admin dashboard uses fetch heavily — catch revoked sessions without toasts/alerts
    if (typeof window !== 'undefined' && !window.__ssFetchSessionGuard) {
      window.__ssFetchSessionGuard = true;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const res = await originalFetch(...args);
        const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
        if (
          (res.status === 401 || res.status === 403) &&
          !window.__ssAutoLogoutInProgress &&
          !/\/api\/auth\/(login|forgot-password|reset-password|register)/i.test(reqUrl)
        ) {
          try {
            const data = await res.clone().json();
            const msg = String(data?.message || '');
            const revoked =
              data?.code === 'SESSION_REVOKED' ||
              data?.code === 'ACCOUNT_INACTIVE' ||
              /session revoked/i.test(msg) ||
              /account is deactivated/i.test(msg) ||
              (res.status === 401 && /token is not valid|no token/i.test(msg));
            if (revoked) {
              handleAutoLogout(data?.message || 'Session expired. Please sign in again.');
            }
          } catch (_) {
            /* ignore non-JSON 401 bodies */
          }
        }
        return res;
      };
    }

    // Start periodic token validation
    tokenService.startTokenValidation(
      // onTokenExpired callback
      (message) => {
        console.log('Token expired:', message);
        handleAutoLogout(message);
      },
      // onTokenWarning callback
      (timeUntilExpiry, expiresAt) => {
        const formattedTime = tokenService.formatTimeUntilExpiry(timeUntilExpiry);
        setSessionWarning({
          message: `Session expires in ${formattedTime}`,
          expiresAt: expiresAt,
          timeUntilExpiry: timeUntilExpiry
        });
        
        // Clear warning after 10 seconds
        setTimeout(() => setSessionWarning(null), 10000);
      }
    );
  } catch (error) {
    console.error('Error setting up token monitoring:', error);
    // Don't let token monitoring errors crash the app
  }
};

  const handleAutoLogout = (reason) => {
    // Avoid stacking alerts/toasts when many API calls fail at once after session revoke
    if (typeof window !== 'undefined' && window.__ssAutoLogoutInProgress) {
      return;
    }
    if (typeof window !== 'undefined') {
      window.__ssAutoLogoutInProgress = true;
    }

    console.log('Performing auto-logout:', reason);
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setIsAuthenticated(false);
    setUser(null);
    setSessionWarning(null);
    tokenService.stopTokenValidation();
    tokenService.clearAxiosInterceptor();

    cacheManager.clearAllCaches();
    enhancedApiService.clearCache();
    dataFreshnessTracker.clearAll();
    assetVersioning.clearCache();

    // Silent redirect to login (landing) — no error alerts
    window.location.assign('/login');
  };

  // Role-aware home redirect (teachers must never bounce via /mentor)
  const homeForRole = (role) => {
    if (role === 'admin') return '/admin';
    if (role === 'teacher' || role === 'mentor') return '/teacher';
    return '/dashboard';
  };

  const handleLogin = (token, userData) => {
    // Debug: Log the actual user data received
    console.log('🔍 Login user data:', userData);
    console.log('🔍 User role:', userData.role);
    
    // Fix role mapping: treat 'mentor' as 'teacher' for proper routing
    if (userData.role === 'mentor') {
      userData.role = 'teacher';
    }
    
    localStorage.setItem('token', token);
    localStorage.setItem('user', JSON.stringify(userData));
    setIsAuthenticated(true);
    setUser(userData);
    
    // Setup token monitoring after successful login
    setupTokenMonitoring();
    
    // Debug: Log final user state
    console.log('🔍 Final user role after mapping:', userData.role);
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setIsAuthenticated(false);
    setUser(null);
    setSessionWarning(null);
    tokenService.stopTokenValidation();
    tokenService.clearAxiosInterceptor();
    
    // Clear all caches on logout
    cacheManager.clearAllCaches();
    enhancedApiService.clearCache();
    dataFreshnessTracker.clearAll();
    assetVersioning.clearCache();
  };

  return (
    <Router>
      <div className="App">
        {/* Session Warning Banner */}
        {sessionWarning && isAuthenticated && (
          <div style={{
            position: 'fixed',
            top: '0',
            left: '0',
            right: '0',
            backgroundColor: '#ff9800',
            color: 'white',
            padding: '12px',
            textAlign: 'center',
            zIndex: 9999,
            fontSize: '14px',
            boxShadow: '0 2px 4px rgba(0,0,0,0.2)'
          }}>
            ⚠️ {sessionWarning.message}
            <button 
              onClick={() => setSessionWarning(null)}
              style={{
                marginLeft: '20px',
                background: 'none',
                border: '1px solid white',
                color: 'white',
                padding: '4px 8px',
                borderRadius: '4px',
                cursor: 'pointer',
                fontSize: '12px'
              }}
            >
              Dismiss
            </button>
          </div>
        )}
        
        <Routes>
          <Route 
            path="/login" 
            element={
              !isAuthenticated ? 
              <Login onLogin={handleLogin} /> :
              <Navigate to={homeForRole(user?.role)} replace />
            } 
          />
          <Route 
            path="/live/:meetingId" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated ? 
                <ZoomLiveClassroom user={user} /> : 
                <Navigate to="/login" replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/dashboard" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'student' ? 
                <Dashboard user={user} onLogout={handleLogout} /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/resources" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated ? 
                <ResourcesHome user={user} onLogout={handleLogout} /> : 
                <Navigate to="/login" replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/mentor" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {!isAuthenticated ?
                <Navigate to="/login" replace /> :
                // Mentors are remapped to teacher; keep /mentor as alias to teacher home
                <Navigate to={homeForRole(user?.role === 'mentor' ? 'teacher' : user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/teacher" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'teacher' ? 
                <TeacherDashboard user={user} onLogout={handleLogout} /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/teacher/batch/:batchId" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'teacher' ? 
                <TeacherBatchDetailsPage /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/admin" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'admin' ? 
                <AdminDashboard user={user} onLogout={handleLogout} /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/admin/batch/:batchId" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'admin' ? 
                <BatchDetailsPage /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/admin/one-to-one-batch/:batchId" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'admin' ? 
                <OneToOneBatchManagement /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/student/assessment/:assessmentId" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'student' ? 
                <StudentAssessmentView /> : 
                <Navigate to="/login" replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/student/assessment/results/:attemptId" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'student' ? 
                <StudentAssessmentResults /> : 
                <Navigate to="/login" replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/analytics" 
            element={
              <Suspense fallback={<LoadingSpinner />}>
                {isAuthenticated && user?.role === 'student' ? 
                <StudentAnalyticsDashboard /> : 
                !isAuthenticated ?
                <Navigate to="/login" replace /> :
                <Navigate to={homeForRole(user?.role)} replace />}
              </Suspense>
            } 
          />
          <Route 
            path="/" 
            element={
              !isAuthenticated ? 
              <Navigate to="/login" replace /> :
              <Navigate to={homeForRole(user?.role)} replace />
            } 
          />
        </Routes>
      </div>
    </Router>
  );
}

export default App;

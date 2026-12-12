import React, { useCallback, useEffect, useRef, useState } from 'react';
import ReactDOM, { createPortal } from 'react-dom';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { getApiBaseUrl } from '../utils/apiBase';
import { consumeLiveJoinPayload } from '../utils/liveClassSessionCache';
import { openZoomWorkspace } from '../utils/openZoomWorkspace';
import './ZoomLiveClassroom.css';

const ZOOM_SDK_VERSION = '6.10.5';
const ZOOM_SDK_CDN_BASE = `https://source.zoom.us/${ZOOM_SDK_VERSION}`;
let zoomMtgLoaderPromise = null;

function getLoadedZoomMtg() {
  if (typeof window === 'undefined') return null;
  return window.ZoomMtg || window['@zoom/meetingsdk']?.ZoomMtg || null;
}

function loadZoomMtg() {
  if (typeof window === 'undefined') return Promise.resolve(null);
  const existing = getLoadedZoomMtg();
  if (existing) return Promise.resolve(existing);
  if (zoomMtgLoaderPromise) return zoomMtgLoaderPromise;

  // Expose React globals expected by Zoom Meeting SDK UMD bundle and point UI static assets to CDN.
  if (!window.React) window.React = React;
  if (!window.ReactDOM) window.ReactDOM = ReactDOM;
  if (!window.__ZOOM_MEETINGSDK_UI_STATIC_BASE__) {
    window.__ZOOM_MEETINGSDK_UI_STATIC_BASE__ = `${ZOOM_SDK_CDN_BASE}/ui/`;
  }

  zoomMtgLoaderPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${ZOOM_SDK_CDN_BASE}/zoom-meeting-${ZOOM_SDK_VERSION}.min.js`;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      const sdk = getLoadedZoomMtg();
      if (sdk) {
        resolve(sdk);
      } else {
        zoomMtgLoaderPromise = null;
        reject(new Error('Zoom Meeting SDK loaded without ZoomMtg global'));
      }
    };
    script.onerror = () => {
      zoomMtgLoaderPromise = null;
      script.remove();
      reject(new Error('Failed to load Zoom Meeting SDK script. Please check your connection or use Open in Zoom app.'));
    };
    document.head.appendChild(script);
  });

  return zoomMtgLoaderPromise;
}

function formatZoomError(err) {
  if (!err) return 'Couldn’t connect to the classroom';
  if (typeof err === 'string') return err;
  const code = err.errorCode ?? err.code;
  const raw = String(err.reason || err.errorMessage || err.message || '');
  // Common Meeting SDK / Zoom client codes for host not present / meeting ended / SDK auth
  if (code === 3000 || /meeting.*not.*start|not started|waiting for host/i.test(raw)) {
    return 'Your trainer is not in the classroom yet. Wait a moment, then tap Try again.';
  }
  if (code === 3001 || /meeting.*not.*exist|has ended|meeting is over/i.test(raw)) {
    return 'This Zoom room was closed. Ask your trainer to open the class again from LMS.';
  }
  if (code === 10000 || /sdk.*version.*not.*support|upgrade/i.test(raw)) {
    return 'Classroom player needs a page refresh (Ctrl+Shift+R) to load the latest Zoom update, or use Open in Zoom app.';
  }
  if (err.reason) return String(err.reason);
  if (err.errorMessage) return String(err.errorMessage);
  if (err.message) return String(err.message);
  if (code != null && err.errorMessage) {
    return `${err.errorMessage} (${code})`;
  }
  try {
    return JSON.stringify(err);
  } catch (_) {
    return 'Couldn’t connect to the classroom';
  }
}

function homePathForRole(role) {
  if (role === 'teacher') return '/teacher';
  if (role === 'admin') return '/admin';
  return '/dashboard';
}

function ensureZoomDomRoots() {
  if (!document.getElementById('zmmtg-root')) {
    const root = document.createElement('div');
    root.id = 'zmmtg-root';
    document.body.prepend(root);
  }
  if (!document.getElementById('aria-notify-area')) {
    const aria = document.createElement('div');
    aria.id = 'aria-notify-area';
    document.body.appendChild(aria);
  }
}

async function leaveEmbeddedZoom() {
  try {
    const ZoomMtg = getLoadedZoomMtg();
    if (!ZoomMtg) return;
    await new Promise((resolve) => {
      try {
        // leaveMeeting may navigate to leaveUrl — callers must open Zoom app BEFORE this.
        ZoomMtg.leaveMeeting({
          success: () => resolve(),
          error: () => resolve()
        });
      } catch (_) {
        resolve();
      }
      window.setTimeout(resolve, 800);
    });
  } catch (_) {
    /* ignore */
  }
  try {
    const root = document.getElementById('zmmtg-root');
    if (root) root.innerHTML = '';
  } catch (_) {
    /* ignore */
  }
}

/**
 * In-LMS Zoom classroom using Meeting SDK Client View.
 * Floating control lets trainers/students switch to Zoom Workspace (remote control, etc.).
 */
export default function ZoomLiveClassroom({ user }) {
  const { meetingId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const bootGenRef = useRef(0);
  const joinedRef = useRef(false);
  const sdkMetaRef = useRef({ meetingNumber: '', password: '' });
  const [phase, setPhase] = useState('loading');
  const [status, setStatus] = useState('Preparing classroom…');
  const [error, setError] = useState('');
  const [title, setTitle] = useState('Live class');
  const [trainerName, setTrainerName] = useState('');
  const [fallbackUrl, setFallbackUrl] = useState('');
  const [isHost, setIsHost] = useState(false);
  const [markedPresent, setMarkedPresent] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switchNote, setSwitchNote] = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const asHost = searchParams.get('host') === '1';
  const isStudent = user?.role === 'student';

  const goBack = useCallback(() => {
    document.body.classList.remove('zoom-client-active');
    navigate(homePathForRole(user?.role));
  }, [navigate, user?.role]);

  const switchToZoomApp = useCallback(async () => {
    if (!fallbackUrl || switching) return;
    setSwitching(true);
    setSwitchNote('Opening Zoom Workspace…');
    try {
      // CRITICAL: open the desktop app BEFORE leaveMeeting — Zoom's leaveUrl
      // full-page redirect would otherwise cancel the protocol launch.
      const opened = openZoomWorkspace(fallbackUrl, {
        userName: user?.name || '',
        meetingNumber: sdkMetaRef.current.meetingNumber,
        password: sdkMetaRef.current.password,
        httpsFallback: fallbackUrl,
        // Host start URLs are already https (zak); don't open a second tab.
        openHttpsFallback: !/[?&]zak=/i.test(fallbackUrl) && !/\/s\//i.test(fallbackUrl)
      });
      if (!opened.opened) {
        throw new Error('No Zoom join link available for this class.');
      }
      setSwitchNote(
        isHost
          ? 'Zoom Workspace launch sent. Allow the browser prompt if shown, then use remote control from the desktop Share menu.'
          : 'Zoom Workspace launch sent. Allow the browser prompt if shown.'
      );

      // Give the OS a moment to hand off to Zoom.app before tearing down the web client.
      await new Promise((r) => window.setTimeout(r, 600));

      if (joinedRef.current) {
        await leaveEmbeddedZoom();
        joinedRef.current = false;
      }
      document.body.classList.remove('zoom-client-active');
      // leaveMeeting often already redirected via leaveUrl; navigate as backup.
      window.setTimeout(() => {
        try {
          navigate(homePathForRole(user?.role));
        } catch (_) {
          /* ignore */
        }
      }, 400);
    } catch (err) {
      console.error('[ZoomLiveClassroom] switch to workspace', err);
      setSwitchNote(err.message || 'Could not open Zoom Workspace. Install Zoom and try again.');
      setSwitching(false);
    }
  }, [fallbackUrl, switching, user?.name, user?.role, isHost, navigate]);

  useEffect(() => {
    const bootGen = ++bootGenRef.current;
    let cancelled = false;

    async function fetchJoinPayload() {
      const cached = consumeLiveJoinPayload(meetingId);
      if (cached?.sdk?.signature) return cached;

      const token = localStorage.getItem('token');
      const apiUrl = getApiBaseUrl();
      const res = await fetch(`${apiUrl}/api/meetings/${meetingId}/join`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ host: asHost })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'Failed to join class');
      return data;
    }

    async function boot() {
      setPhase('loading');
      setError('');
      setStatus('Preparing classroom…');
      joinedRef.current = false;
      document.body.classList.add('zoom-client-active');

      try {
        const data = await fetchJoinPayload();
        if (cancelled || bootGen !== bootGenRef.current) return;

        if (data.meeting?.title) setTitle(data.meeting.title);
        if (data.meeting?.teacherName) setTrainerName(data.meeting.teacherName);
        if (data.markedPresent) setMarkedPresent(true);
        const appUrl = data.joinUrl || data.meetLink || data.startUrl || '';
        setFallbackUrl(appUrl);
        sdkMetaRef.current = {
          meetingNumber: String(data.sdk?.meetingNumber || '').replace(/\s/g, ''),
          password: data.sdk?.password || ''
        };

        if (data.message && data.zoomRoomStatus === 'waiting' && isStudent) {
          setStatus(data.message);
        }

        if (!data.embedded || !data.sdk?.signature) {
          if (appUrl) {
            setStatus(
              data.markedPresent
                ? 'Attendance recorded. Opening Zoom…'
                : 'Opening Zoom…'
            );
            openZoomWorkspace(appUrl, {
              userName: user?.name || '',
              meetingNumber: sdkMetaRef.current.meetingNumber,
              password: sdkMetaRef.current.password,
              httpsFallback: appUrl,
              openHttpsFallback: false
            });
            window.setTimeout(() => {
              if (cancelled || bootGen !== bootGenRef.current) return;
              if (document.visibilityState === 'visible') {
                document.body.classList.remove('zoom-client-active');
                window.location.assign(appUrl);
              }
            }, 1200);
            return;
          }
          setError(data.sdkError || data.message || 'Embedded Zoom is not available for this class yet.');
          setPhase('error');
          setStatus('');
          return;
        }

        const hostSession = Number(data.sdk.role) === 1 && Boolean(data.sdk.zak);
        setIsHost(hostSession);

        setStatus(
          data.zoomRoomStatus === 'waiting' && !hostSession
            ? 'Waiting for your trainer to enter Zoom…'
            : data.markedPresent
              ? 'Attendance recorded. Connecting…'
              : hostSession
                ? 'Starting as host…'
                : 'Connecting to class…'
        );

        ensureZoomDomRoots();

        const ZoomMtg = await loadZoomMtg();
        if (cancelled || bootGen !== bootGenRef.current) return;
        if (!ZoomMtg) throw new Error('Failed to load Zoom Meeting SDK');

        ZoomMtg.setZoomJSLib(`${ZOOM_SDK_CDN_BASE}/lib`, '/av');
        ZoomMtg.preLoadWasm();
        ZoomMtg.prepareWebSDK();

        const leaveUrl = `${window.location.origin}${homePathForRole(user?.role)}`;

        await new Promise((resolve, reject) => {
          ZoomMtg.init({
            leaveUrl,
            patchJsMedia: true,
            isSupportAV: true,
            isSupportChat: true,
            isLockBottom: true,
            showMeetingHeader: true,
            disableInvite: false,
            disableRecord: false,
            screenShare: true,
            success: () => resolve(),
            error: (err) => reject(err || new Error('Zoom init failed'))
          });
        });

        if (cancelled || bootGen !== bootGenRef.current) return;

        const joinPayload = {
          signature: data.sdk.signature,
          meetingNumber: String(data.sdk.meetingNumber || '').replace(/\s/g, ''),
          passWord: data.sdk.password || '',
          userName: data.sdk.userName || user?.name || 'Participant',
          userEmail: data.sdk.userEmail || user?.email || ''
        };
        if (data.sdk.zak) joinPayload.zak = data.sdk.zak;

        await new Promise((resolve, reject) => {
          ZoomMtg.join({
            ...joinPayload,
            success: () => resolve(),
            error: (err) => reject(err || new Error('Zoom join failed'))
          });
        });

        if (cancelled || bootGen !== bootGenRef.current) return;
        joinedRef.current = true;
        setPhase('joined');
        setStatus('');
      } catch (err) {
        console.error('[ZoomLiveClassroom]', err);
        if (!cancelled && bootGen === bootGenRef.current) {
          setError(formatZoomError(err));
          setPhase('error');
          setStatus('');
          document.body.classList.remove('zoom-client-active');
        }
      }
    }

    boot();

    return () => {
      cancelled = true;
      document.body.classList.remove('zoom-client-active');
      if (!joinedRef.current) {
        try {
          const root = document.getElementById('zmmtg-root');
          if (root) root.innerHTML = '';
        } catch (_) {
          /* ignore */
        }
      }
    };
  }, [meetingId, asHost, user?.name, user?.email, user?.role, retryKey, isStudent]);

  const roleLabel = isHost ? 'Host' : isStudent ? 'Student' : 'Participant';
  const retryJoin = useCallback(() => {
    setError('');
    setPhase('loading');
    setStatus('Reconnecting…');
    setRetryKey((k) => k + 1);
  }, []);

  const workspaceSwitcher =
    fallbackUrl && typeof document !== 'undefined'
      ? createPortal(
          <div className="zoom-workspace-switch" role="region" aria-label="Zoom Workspace">
            <div className="zoom-workspace-switch__copy">
              <strong>Need remote control?</strong>
              <span>
                {isHost
                  ? 'Open Zoom Workspace for remote screen control. Recording Pause/Resume stays under More → Record in either view.'
                  : 'Switch to Zoom Workspace if your trainer needs remote screen control.'}
              </span>
            </div>
            <button
              type="button"
              className="zoom-workspace-switch__btn"
              disabled={switching || !fallbackUrl}
              onClick={switchToZoomApp}
            >
              {switching ? 'Opening…' : 'Open in Zoom app'}
            </button>
            {switchNote ? <p className="zoom-workspace-switch__note">{switchNote}</p> : null}
          </div>,
          document.body
        )
      : null;

  // Client View owns the page after join — keep only the workspace switcher overlay.
  if (phase === 'joined') {
    return workspaceSwitcher;
  }

  return (
    <>
      <div className={`zoom-live zoom-live--${phase}${isHost ? ' is-host' : ' is-participant'}`}>
        <header className="zoom-live__bar">
          <div className="zoom-live__brand">
            <div className="zoom-live__brand-text">
              <span className="zoom-live__logo">Sky States</span>
              <span className="zoom-live__product">Classroom</span>
            </div>
            <span className="zoom-live__sep" aria-hidden="true" />
            <div className="zoom-live__meta">
              <strong className="zoom-live__title">{title}</strong>
              {trainerName ? (
                <span className="zoom-live__trainer">Trainer · {trainerName}</span>
              ) : null}
              <div className="zoom-live__chips">
                <span className={`zoom-live__chip zoom-live__chip--role${isHost ? ' is-host' : ''}`}>
                  {roleLabel}
                </span>
                <span className="zoom-live__chip zoom-live__chip--zoom">Zoom</span>
                {markedPresent && isStudent ? (
                  <span className="zoom-live__chip zoom-live__chip--present">Present</span>
                ) : null}
              </div>
            </div>
          </div>
          <div className="zoom-live__bar-actions">
            {fallbackUrl ? (
              <button
                type="button"
                className="zoom-live__workspace"
                disabled={switching}
                onClick={switchToZoomApp}
              >
                {switching ? 'Opening…' : 'Open in Zoom app'}
              </button>
            ) : null}
            <button type="button" className="zoom-live__leave" onClick={goBack}>
              Cancel
            </button>
          </div>
        </header>

        {phase === 'loading' && status ? (
          <div className="zoom-live__banner" role="status">
            <span className="zoom-live__spinner" aria-hidden="true" />
            <p>{status}</p>
          </div>
        ) : null}

        {phase === 'error' && error ? (
          <div className="zoom-live__error" role="alert">
            <h2>Couldn’t open classroom</h2>
            <p>{error}</p>
            <div className="zoom-live__error-actions">
              <button type="button" className="zoom-live__fallback" onClick={retryJoin}>
                Try again
              </button>
              <button type="button" className="zoom-live__leave" onClick={goBack}>
                Back to LMS
              </button>
              {fallbackUrl ? (
                <button
                  type="button"
                  className="zoom-live__fallback"
                  disabled={switching}
                  onClick={switchToZoomApp}
                >
                  Open in Zoom app
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {phase === 'loading' ? (
          <div className="zoom-live__stage">
            <div className="zoom-live__placeholder">
              <p className="zoom-live__loading-brand">Sky States Classroom</p>
              <h1>{title}</h1>
            <p className="zoom-live__loading-sub">
              Loading full Zoom classroom — mic, camera, share, chat, and cloud recording. As host,
              use <strong>More → Record</strong> for Pause / Resume / Stop.
            </p>
              <div className="zoom-live__loading-bar" />
            </div>
          </div>
        ) : null}
      </div>
      {phase === 'loading' || phase === 'error' ? workspaceSwitcher : null}
    </>
  );
}

import { stashLiveJoinPayload } from './liveClassSessionCache';
import { openZoomWorkspace } from './openZoomWorkspace';

const WORKSPACE_TRY_MS = 1800;

/**
 * Open Zoom from LMS.
 * - Trainers (host): Zoom Workspace by default (ZAK start URL = always host).
 * - Students: try Workspace deep-link, then embedded classroom or web join in the same tab.
 */
export function openLiveClassSession({
  meetingId,
  joinUrl,
  embedded,
  conferenceProvider,
  host = false,
  joinPayload = null,
  preferWorkspace = undefined,
  userName = ''
}) {
  const isZoom = conferenceProvider === 'zoom';

  if (!isZoom) {
    if (joinUrl) window.open(joinUrl, '_blank', 'noopener,noreferrer');
    return { mode: 'external' };
  }

  const sdkMeetingNumber = joinPayload?.sdk?.meetingNumber || '';
  const sdkPassword = joinPayload?.sdk?.password || '';
  const workspaceOpts = {
    userName,
    meetingNumber: sdkMeetingNumber,
    password: sdkPassword,
    httpsFallback: joinUrl,
    openHttpsFallback: !host
  };

  // Trainers: Zoom Workspace first (remote control, full host features).
  const wantWorkspace = preferWorkspace !== undefined ? preferWorkspace : host;

  if (wantWorkspace && joinUrl) {
    openZoomWorkspace(joinUrl, workspaceOpts);
    return { mode: 'workspace' };
  }

  // Students: embedded LMS Zoom classroom when available (avoids protocol-dialog stalls).
  if (embedded && meetingId) {
    if (joinPayload) stashLiveJoinPayload(meetingId, joinPayload);
    const qs = host ? '?host=1' : '';
    window.location.assign(`/live/${encodeURIComponent(meetingId)}${qs}`);
    return { mode: 'embedded' };
  }

  // Fallback when embedded SDK is disabled/unavailable: try Zoom app, then web join URL.
  if (!host && joinUrl) {
    openZoomWorkspace(joinUrl, { ...workspaceOpts, openHttpsFallback: false });

    window.setTimeout(() => {
      if (document.visibilityState !== 'visible') return;
      window.location.assign(joinUrl);
    }, WORKSPACE_TRY_MS);

    return { mode: 'workspace-or-web' };
  }

  if (joinUrl) {
    window.location.assign(joinUrl);
    return { mode: 'web-same-tab' };
  }

  return { mode: 'none' };
}

export default openLiveClassSession;

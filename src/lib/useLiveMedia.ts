import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import type { MediaStatePayload, WebRtcSignalPayload } from '../../shared/types';

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

interface UseLiveMediaOptions {
  socket: Socket | null;
  enabled: boolean;
  userId: string;
  partnerId: string | null;
  remoteCameraOn: boolean;
  remoteMicOn: boolean;
}

export interface LiveMediaState {
  cameraOn: boolean;
  micOn: boolean;
  remoteCameraOn: boolean;
  remoteMicOn: boolean;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  error: string | null;
  toggleCamera: () => Promise<void>;
  toggleMic: () => Promise<void>;
  stopAll: () => void;
  clearError: () => void;
}

export function useLiveMedia({
  socket,
  enabled,
  userId,
  partnerId,
  remoteCameraOn,
  remoteMicOn,
}: UseLiveMediaOptions): LiveMediaState {
  const [cameraOn, setCameraOn] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const makingOfferRef = useRef(false);
  const ignoreOfferRef = useRef(false);
  const cameraOnRef = useRef(false);
  const micOnRef = useRef(false);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);

  // Deterministic polite peer for collision-free renegotiation
  const isPolite = partnerId ? userId > partnerId : true;

  const emitMediaState = useCallback(
    (cam: boolean, mic: boolean) => {
      socket?.emit('media:state', { cameraOn: cam, micOn: mic });
    },
    [socket]
  );

  const closePeer = useCallback(() => {
    if (pcRef.current) {
      pcRef.current.onicecandidate = null;
      pcRef.current.ontrack = null;
      pcRef.current.onnegotiationneeded = null;
      pcRef.current.onconnectionstatechange = null;
      pcRef.current.close();
      pcRef.current = null;
    }
    remoteStreamRef.current = null;
    pendingCandidatesRef.current = [];
    setRemoteStream(null);
  }, []);

  const stopAll = useCallback(() => {
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
    setLocalStream(null);
    cameraOnRef.current = false;
    micOnRef.current = false;
    setCameraOn(false);
    setMicOn(false);
    closePeer();
    emitMediaState(false, false);
  }, [closePeer, emitMediaState]);

  const ensurePeerConnection = useCallback((): RTCPeerConnection => {
    if (pcRef.current) return pcRef.current;

    const pc = new RTCPeerConnection(RTC_CONFIG);
    pcRef.current = pc;

    pc.onicecandidate = (event) => {
      if (event.candidate && socket) {
        socket.emit('webrtc:ice-candidate', {
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.ontrack = (event) => {
      let stream = remoteStreamRef.current;
      if (!stream) {
        stream = new MediaStream();
        remoteStreamRef.current = stream;
      }
      // Avoid adding duplicate track IDs
      if (!stream.getTracks().some((t) => t.id === event.track.id)) {
        stream.addTrack(event.track);
      }
      setRemoteStream(new MediaStream(stream.getTracks()));

      event.track.onended = () => {
        if (remoteStreamRef.current) {
          remoteStreamRef.current.removeTrack(event.track);
          setRemoteStream(new MediaStream(remoteStreamRef.current.getTracks()));
        }
      };
    };

    pc.onnegotiationneeded = async () => {
      if (!socket || !pcRef.current) return;
      try {
        makingOfferRef.current = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          socket.emit('webrtc:offer', { sdp: pc.localDescription.toJSON() });
        }
      } catch {
        // Ignore negotiation aborts
      } finally {
        makingOfferRef.current = false;
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        pc.restartIce?.();
      }
    };

    // Attach any currently live local tracks
    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) {
        pc.addTrack(track, localStreamRef.current);
      }
    }

    return pc;
  }, [socket]);

  const flushCandidates = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingCandidatesRef.current;
    pendingCandidatesRef.current = [];
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE candidates
      }
    }
  }, []);

  // Wire Socket.IO WebRTC signaling listeners
  useEffect(() => {
    if (!socket || !enabled) return;

    const handleOffer = async (payload: WebRtcSignalPayload) => {
      if (!payload.sdp || payload.fromUserId === userId) return;
      const pc = ensurePeerConnection();
      const offerCollision = makingOfferRef.current || pc.signalingState !== 'stable';
      ignoreOfferRef.current = !isPolite && offerCollision;
      if (ignoreOfferRef.current) return;

      try {
        await pc.setRemoteDescription(payload.sdp);
        await flushCandidates(pc);
        await pc.setLocalDescription();
        if (pc.localDescription) {
          socket.emit('webrtc:answer', { sdp: pc.localDescription.toJSON() });
        }
      } catch {
        // Ignore transient signaling errors
      }
    };

    const handleAnswer = async (payload: WebRtcSignalPayload) => {
      if (!payload.sdp || payload.fromUserId === userId) return;
      const pc = pcRef.current;
      if (!pc) return;
      try {
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(payload.sdp);
          await flushCandidates(pc);
        }
      } catch {
        // Ignore stale answer
      }
    };

    const handleIce = async (payload: WebRtcSignalPayload) => {
      if (!payload.candidate || payload.fromUserId === userId) return;
      const pc = pcRef.current;
      if (!pc || !pc.remoteDescription) {
        pendingCandidatesRef.current.push(payload.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(payload.candidate);
      } catch {
        if (!ignoreOfferRef.current) {
          // Ignore invalid candidate
        }
      }
    };

    const handleMediaState = (payload: MediaStatePayload) => {
      if (payload.userId !== userId && !payload.cameraOn && !payload.micOn) {
        remoteStreamRef.current = null;
        setRemoteStream(null);
      }
    };

    socket.on('webrtc:offer', handleOffer);
    socket.on('webrtc:answer', handleAnswer);
    socket.on('webrtc:ice-candidate', handleIce);
    socket.on('media:state', handleMediaState);

    return () => {
      socket.off('webrtc:offer', handleOffer);
      socket.off('webrtc:answer', handleAnswer);
      socket.off('webrtc:ice-candidate', handleIce);
      socket.off('media:state', handleMediaState);
    };
  }, [socket, enabled, userId, isPolite, ensurePeerConnection, flushCandidates]);

  // If leaving the room, release camera/mic cleanly
  useEffect(() => {
    if (!enabled) {
      stopAll();
    }
    return () => {
      if (localStreamRef.current) {
        localStreamRef.current.getTracks().forEach((t) => t.stop());
        localStreamRef.current = null;
      }
      closePeer();
    };
  }, [enabled, stopAll, closePeer]);

  // Helper to attach/replace track cleanly on RTCPeerConnection
  const attachTrackToPeer = useCallback(
    (track: MediaStreamTrack) => {
      const pc = ensurePeerConnection();
      let stream = localStreamRef.current;
      if (!stream) {
        stream = new MediaStream();
        localStreamRef.current = stream;
      }
      // Remove any existing track of the same kind
      stream
        .getTracks()
        .filter((t) => t.kind === track.kind)
        .forEach((old) => {
          old.stop();
          stream!.removeTrack(old);
        });
      stream.addTrack(track);

      const sender = pc.getSenders().find((s) => s.track?.kind === track.kind);
      if (sender) {
        void sender.replaceTrack(track);
      } else {
        pc.addTrack(track, stream);
      }
      setLocalStream(new MediaStream(stream.getTracks()));
    },
    [ensurePeerConnection]
  );

  const removeKindFromPeer = useCallback((kind: 'video' | 'audio') => {
    const stream = localStreamRef.current;
    if (stream) {
      stream
        .getTracks()
        .filter((t) => t.kind === kind)
        .forEach((t) => {
          t.stop();
          stream.removeTrack(t);
        });
      setLocalStream(stream.getTracks().length > 0 ? new MediaStream(stream.getTracks()) : null);
      if (stream.getTracks().length === 0) {
        localStreamRef.current = null;
      }
    }
    const pc = pcRef.current;
    if (pc) {
      const sender = pc.getSenders().find((s) => s.track?.kind === kind);
      if (sender) {
        try {
          pc.removeTrack(sender);
        } catch {
          void sender.replaceTrack(null);
        }
      }
    }
  }, []);

  const describeMediaError = useCallback(
    async (kind: 'camera' | 'microphone', err: unknown): Promise<string> => {
      const label = kind === 'camera' ? 'Camera' : 'Microphone';
      if (err instanceof DOMException) {
        const lowerMsg = (err.message || '').toLowerCase();
        if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
          if (lowerMsg.includes('permissions policy') || lowerMsg.includes('feature policy') || lowerMsg.includes('disallowed')) {
            return `${label} access is blocked by this embedded preview frame. Reload after permissions update, or open the app in a separate browser tab.`;
          }
          try {
            const permStatus = await navigator.permissions?.query({
              name: kind as PermissionName,
            });
            if (permStatus?.state === 'granted') {
              return `${label} is allowed in your browser, but this preview frame is blocking it. Reload the page or open the app in its own tab.`;
            }
            if (permStatus?.state === 'prompt') {
              return `${label} prompt was dismissed or blocked by the frame. Click the ${kind} button again to allow access.`;
            }
          } catch {
            // Permissions API unavailable; fall through to standard message
          }
          return `${label} permission was denied. Check your browser or preview frame settings and try again.`;
        }
        if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
          return `No ${kind} was found on this device.`;
        }
        if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
          return `Your ${kind} is already in use by another app or tab.`;
        }
      }
      return `Could not turn on your ${kind}.`;
    },
    []
  );

  const toggleCamera = useCallback(async () => {
    setError(null);
    if (cameraOnRef.current) {
      removeKindFromPeer('video');
      cameraOnRef.current = false;
      setCameraOn(false);
      emitMediaState(false, micOnRef.current);
      if (!micOnRef.current && !remoteCameraOn && !remoteMicOn) {
        closePeer();
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Camera access requires HTTPS or a supported browser.');
      return;
    }

    try {
      let media: MediaStream;
      try {
        media = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 640 },
            height: { ideal: 360 },
            frameRate: { ideal: 24, max: 30 },
            facingMode: 'user',
          },
          audio: false,
        });
      } catch (constraintErr) {
        if (constraintErr instanceof DOMException && constraintErr.name === 'OverconstrainedError') {
          media = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        } else {
          throw constraintErr;
        }
      }
      const videoTrack = media.getVideoTracks()[0];
      if (!videoTrack) throw new Error('No camera track available.');
      videoTrack.onended = () => {
        removeKindFromPeer('video');
        cameraOnRef.current = false;
        setCameraOn(false);
        emitMediaState(false, micOnRef.current);
      };
      attachTrackToPeer(videoTrack);
      cameraOnRef.current = true;
      setCameraOn(true);
      emitMediaState(true, micOnRef.current);
    } catch (err) {
      setError(await describeMediaError('camera', err));
    }
  }, [attachTrackToPeer, closePeer, describeMediaError, emitMediaState, remoteCameraOn, remoteMicOn, removeKindFromPeer]);

  const toggleMic = useCallback(async () => {
    setError(null);
    if (micOnRef.current) {
      removeKindFromPeer('audio');
      micOnRef.current = false;
      setMicOn(false);
      emitMediaState(cameraOnRef.current, false);
      if (!cameraOnRef.current && !remoteCameraOn && !remoteMicOn) {
        closePeer();
      }
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone access requires HTTPS or a supported browser.');
      return;
    }

    try {
      let media: MediaStream;
      try {
        media = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      } catch (constraintErr) {
        if (constraintErr instanceof DOMException && constraintErr.name === 'OverconstrainedError') {
          media = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } else {
          throw constraintErr;
        }
      }
      const audioTrack = media.getAudioTracks()[0];
      if (!audioTrack) throw new Error('No microphone track available.');
      audioTrack.onended = () => {
        removeKindFromPeer('audio');
        micOnRef.current = false;
        setMicOn(false);
        emitMediaState(cameraOnRef.current, false);
      };
      attachTrackToPeer(audioTrack);
      micOnRef.current = true;
      setMicOn(true);
      emitMediaState(cameraOnRef.current, true);
    } catch (err) {
      setError(await describeMediaError('microphone', err));
    }
  }, [attachTrackToPeer, closePeer, describeMediaError, emitMediaState, remoteCameraOn, remoteMicOn, removeKindFromPeer]);

  return {
    cameraOn,
    micOn,
    remoteCameraOn,
    remoteMicOn,
    localStream,
    remoteStream,
    error,
    toggleCamera,
    toggleMic,
    stopAll,
    clearError: () => setError(null),
  };
}

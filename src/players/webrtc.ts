import type { UserState } from '../../types/rtsp-to-web-player';
import type { PlayerContext, PlayerController } from './types';

export interface WebRtcPlayerOptions {
  user_state?: UserState;
}

export function initWebRtcPlayer(
  ctx: PlayerContext,
  source: string,
  opts?: WebRtcPlayerOptions
): PlayerController {
  const { video, options, debugLogger } = ctx;
  const user_state = opts?.user_state ?? { paused: false };

  const mediaStream = new MediaStream();
  video.srcObject = mediaStream;

  const webrtc = new RTCPeerConnection(options.webrtcconfig as RTCConfiguration);
  let webRtcSocket: WebSocket | null = null;

  function handleNegotiationNeeded(): void {
    debugLogger('handleNegotiationNeeded');
    if (webRtcSocket) {
      webrtc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: true }).then((offer) => {
        webrtc.setLocalDescription(offer);
      });
    }
  }

  const { onDestroy } = ctx;

  function signalingstatechange(): void {
    switch (webrtc.signalingState) {
      case 'have-remote-offer':
        debugLogger('this.webrtc.signalingState====>[have-remote-offer]');
        if (webRtcSocket) {
          webrtc.createAnswer().then((answer) => {
            webrtc.setLocalDescription(answer);
            webRtcSocket!.send(
              JSON.stringify({
                method: 'answer',
                payload: { sdp: answer, user_state },
              })
            );
          });
        }
        break;
      case 'have-local-offer':
        debugLogger('this.webrtc.signalingState====>[have-local-offer]');
        if (!webRtcSocket) {
          const suuid = new URL(source).pathname.split('/').slice(-1);
          const formData = new FormData();
          formData.append('data', btoa(webrtc.localDescription!.sdp));
          formData.append('suuid', suuid[0]);
          fetch(source, { method: 'POST', body: formData }).then((response) => {
            if (response.ok) {
              return response.text().then((remoteDescription) => {
                webrtc.setRemoteDescription(
                  new RTCSessionDescription({
                    type: 'answer',
                    sdp: atob(remoteDescription),
                  })
                );
              });
            }
          });
        } else {
          webRtcSocket.send(
            JSON.stringify({
              method: 'offer',
              payload: { user_state, sdp: webrtc.localDescription },
            })
          );
        }
        break;
      case 'stable':
        debugLogger('this.webrtc.signalingState====>[stable]');
        break;
      case 'closed':
        debugLogger('this.webrtc.signalingState====>[closed]');
        onDestroy?.();
        break;
      default:
        console.log(`unhandled signalingState is ${webrtc.signalingState}`);
    }
  }

  function icecandidate(event: RTCPeerConnectionIceEvent): void {
    debugLogger('icecandidate\n', event);
    if (webRtcSocket && event.candidate && event.candidate.candidate !== '') {
      webRtcSocket.send(
        JSON.stringify({ method: 'ice_candidate', payload: event.candidate })
      );
    }
  }

  function onTrack(event: RTCTrackEvent): void {
    debugLogger('onTrack\n');
    if (event.track.kind === 'video' && mediaStream.getVideoTracks().length > 0) {
      mediaStream.removeTrack(mediaStream.getVideoTracks()[0]);
    }
    if (event.track.kind === 'audio' && mediaStream.getAudioTracks().length > 0) {
      mediaStream.removeTrack(mediaStream.getAudioTracks()[0]);
    }
    mediaStream.addTrack(event.track);
  }

  webrtc.onnegotiationneeded = handleNegotiationNeeded;
  webrtc.onsignalingstatechange = signalingstatechange;
  webrtc.onicegatheringstatechange = () => {
    debugLogger(
      webrtc.iceGatheringState === 'gathering'
        ? 'collection of candidates has begun'
        : 'collection of candidates is finished'
    );
  };
  webrtc.onicecandidate = icecandidate;
  webrtc.onicecandidateerror = (event: Event) => {
    const e = event as RTCPeerConnectionIceErrorEvent & { hostCandidate?: string };
    debugLogger(
      'icecandidateerror\n',
      `hostCandidate: ${e.hostCandidate} CODE: ${e.errorCode} TEXT: ${e.errorText}`
    );
  };
  webrtc.onconnectionstatechange = () => {
    switch (webrtc.connectionState) {
      case 'new':
      case 'connected':
        debugLogger('connected');
        break;
      case 'disconnected':
        debugLogger('disconnected...');
        break;
      case 'closed':
        debugLogger('Offline');
        break;
      case 'failed':
        webrtc.restartIce();
        debugLogger('Error');
        break;
      default:
        debugLogger(`Unhadled state: ${webrtc.connectionState}`);
    }
  };
  webrtc.oniceconnectionstatechange = () => {
    debugLogger('iceconnectionstatechange\n', webrtc.iceConnectionState);
  };
  webrtc.ontrack = onTrack;

  function destroy(): void {
    if (webRtcSocket) {
      webRtcSocket.onerror = null;
      webRtcSocket.onopen = null;
      webRtcSocket.onmessage = null;
      webRtcSocket.onclose = null;
      webRtcSocket.close(1000);
      webRtcSocket = null;
    }
    webrtc.close();
    video.srcObject = null;
  }

  // If source is WebSocket URL, connect and wire signaling; otherwise create offer (HTTP)
  if (source.startsWith('ws:') || source.startsWith('wss:')) {
    webRtcSocket = new WebSocket(source);
    webRtcSocket.onopen = () => {
      webrtc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: true }).then((offer) => {
        webrtc.setLocalDescription(offer);
      });
    };
    webRtcSocket.onclose = (e: CloseEvent) => {
      debugLogger(e);
      webRtcSocket!.onmessage = null;
      if (typeof options.onWsClose === 'function') {
        options.onWsClose(e.code, e.reason);
      }
    };
    webRtcSocket.onerror = (e: Event) => debugLogger(e);
    webRtcSocket.onmessage = ({ data }: MessageEvent) => {
      const parsed = JSON.parse(data as string) as {
        method: string;
        payload: RTCSessionDescriptionInit | RTCIceCandidateInit;
      };
      switch (parsed.method) {
        case 'offer':
          webrtc.setRemoteDescription(new RTCSessionDescription(parsed.payload as RTCSessionDescriptionInit));
          break;
        case 'ice_candidate':
          webrtc.addIceCandidate(parsed.payload as RTCIceCandidateInit);
          break;
        case 'answer':
          webrtc.setRemoteDescription(new RTCSessionDescription(parsed.payload as RTCSessionDescriptionInit));
          break;
        default:
          console.warn('unsupported method', parsed.method);
      }
    };
  } else {
    webrtc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: true }).then((offer) => {
      webrtc.setLocalDescription(offer);
    });
  }

  return { destroy };
}

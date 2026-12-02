// Generic lock-screen artwork (a waveform glyph). A data URL keeps image requests out of the
// Now Playing path, and the CSP allows `img-src data:`.
const ARTWORK_URL =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#08130b"/>' +
      '<g fill="none" stroke="#a7ff4f" stroke-width="28" stroke-linecap="round">' +
      '<path d="M136 216v80M196 176v160M256 136v240M316 176v160M376 216v80"/></g></svg>',
  );

// The host decides whether to show Now Playing. Unsupported APIs must never
// affect the call, and platform actions only change the microphone track.
export function createTalkMediaSession({ title = "Assistant", isCallActive, setMicrophoneMuted }) {
  let session;
  let active = false;
  let currentTitle = title;

  function safely(run) {
    try {
      run();
    } catch {}
  }

  function syncMuted(muted) {
    if (!active) return;
    safely(() => {
      session.playbackState = muted ? "paused" : "playing";
    });
    safely(() => {
      if (session.metadata) session.metadata.artist = muted ? "Microphone muted" : "Microphone on";
    });
  }

  function start(muted) {
    if (active) return;
    let supported = false;
    safely(() => {
      session = navigator.mediaSession;
      supported = typeof session?.setActionHandler === "function";
    });
    if (!supported) return;
    active = true;
    safely(() => {
      session.metadata = new MediaMetadata({
        title: currentTitle,
        artist: muted ? "Microphone muted" : "Microphone on",
        album: "Telegram Talk",
        artwork: [{ src: ARTWORK_URL, sizes: "512x512", type: "image/svg+xml" }],
      });
    });
    for (const [action, muted] of [
      ["play", false],
      ["pause", true],
    ]) {
      safely(() => {
        session.setActionHandler(action, () => {
          if (active && isCallActive()) setMicrophoneMuted(muted);
        });
      });
    }
    syncMuted(muted);
  }

  function dispose() {
    if (!active) return;
    active = false;
    for (const action of ["play", "pause"]) safely(() => session.setActionHandler(action, null));
    safely(() => {
      session.playbackState = "none";
    });
    safely(() => {
      session.metadata = null;
    });
    session = undefined;
  }

  function setTitle(nextTitle) {
    if (typeof nextTitle !== "string" || !nextTitle) return;
    currentTitle = nextTitle;
    if (!active) return;
    safely(() => {
      if (session.metadata) session.metadata.title = currentTitle;
    });
  }

  return { start, syncMuted, setTitle, dispose };
}

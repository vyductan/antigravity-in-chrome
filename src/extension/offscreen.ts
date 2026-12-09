// Offscreen document strictly communicates via chrome.runtime messaging only.
function sendHeartbeat(): void {
  try {
    void chrome.runtime.sendMessage({ type: 'offscreen.heartbeat' }).catch(() => {});
  } catch {
    // ignore if service worker is waking up
  }
}

sendHeartbeat();
setInterval(sendHeartbeat, 20_000);

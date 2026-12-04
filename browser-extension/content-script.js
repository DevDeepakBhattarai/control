const MESSAGE_TARGET = "local-codex-control-overlay";
const PAGE_TARGET = "local-codex-page-control";
const pageControl = createLocalCodexPageControl();
let controlPort = null;
function connectControl() {
  if (controlPort) return;
  const port = chrome.runtime.connect({ name: PAGE_TARGET });
  controlPort = port;
  port.onDisconnect.addListener(() => {
    if (controlPort !== port) return;
    controlPort = null;
    pageControl.cancel();
    overlay.hide();
  });
}
const overlay = createLocalCodexControlOverlay({
  cursorUrl: chrome.runtime.getURL("cursor.svg"),
  emptyFaviconUrl: chrome.runtime.getURL("empty.svg"),
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target === PAGE_TARGET) {
    if (_sender.id !== chrome.runtime.id) return;
    if (!controlPort) { sendResponse({ ok: false, error: 'Page control is inactive. Take a fresh snapshot to reconnect.' }); return; }
    void pageControl(message.command, message.params ?? {}).then(
      result => sendResponse({ ok: true, result }),
      error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  }
  if (message?.target !== MESSAGE_TARGET) return;
  try {
    switch (message.command) {
      case "show":
        connectControl();
        overlay.show();
        break;
      case "hide":
        pageControl.cancel();
        const port = controlPort;
        controlPort = null;
        port?.disconnect();
        overlay.hide();
        break;
      case "move":
        overlay.move(message.x, message.y);
        break;
      case "click":
        overlay.click();
        break;
      default:
        throw new Error(`Unknown control overlay command: ${message.command}`);
    }
    sendResponse({ ok: true });
  } catch (error) {
    sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

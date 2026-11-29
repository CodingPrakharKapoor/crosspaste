// CrossPaste offscreen document - clipboard writer.
//
// Runs inside the offscreen document created by background.js. The service
// worker can't call navigator.clipboard.writeText (no document), so it sends
// a 'write-clipboard' message here; this document has a real browsing context
// and can write the clipboard. Text is forwarded verbatim, preserving \n and
// leading whitespace so multi-line code keeps its indentation.

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type !== 'write-clipboard' || typeof msg.text !== 'string') {
        sendResponse({ ok: false, error: 'bad message' });
        return false;
    }
    // navigator.clipboard.writeText resolves/rejects on the offscreen
    // document's own context. Return true to keep the message channel open
    // for the async response.
    navigator.clipboard.writeText(msg.text).then(
        () => sendResponse({ ok: true }),
        (e) => sendResponse({ ok: false, error: String(e) })
    );
    return true;
});

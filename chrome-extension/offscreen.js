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
    // The offscreen document is never focused and there is no user gesture, so
    // navigator.clipboard.writeText() can reject with NotAllowedError on some
    // Chrome versions. Try it first (works when the clipboardWrite permission +
    // the CLIPBOARD offscreen reason grant access); on failure fall back to a
    // hidden <textarea> + document.execCommand('copy'), which uses a different
    // code path and often succeeds where the async Clipboard API does not.
    // Report exactly which path won (method) or the combined error so the
    // background can surface it in the popup for diagnosis.
    navigator.clipboard.writeText(msg.text).then(
        () => sendResponse({ ok: true, method: 'navigator.clipboard' }),
        (navErr) => {
            try {
                const ta = document.createElement('textarea');
                ta.value = msg.text;
                ta.style.position = 'fixed';
                ta.style.top = '0';
                ta.style.left = '0';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                const ok = document.execCommand('copy');
                document.body.removeChild(ta);
                if (ok) {
                    sendResponse({ ok: true, method: 'execCommand' });
                } else {
                    sendResponse({
                        ok: false,
                        error: 'navigator.clipboard: ' + String(navErr) + ' | execCommand returned false'
                    });
                }
            } catch (execErr) {
                sendResponse({
                    ok: false,
                    error: 'navigator.clipboard: ' + String(navErr) + ' | execCommand threw: ' + String(execErr)
                });
            }
        }
    );
    return true;
});

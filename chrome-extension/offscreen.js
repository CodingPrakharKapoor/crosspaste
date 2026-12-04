// CrossPaste offscreen document - clipboard writer (text + image).
//
// Runs inside the offscreen document created by background.js. The service
// worker can't call navigator.clipboard.writeText (no document), so it sends
// a 'write-clipboard' message here; this document has a real browsing context
// and can write the clipboard. Text is forwarded verbatim, preserving \n and
// leading whitespace so multi-line code keeps its indentation.
//
// IMAGE support: 'write-clipboard-image' messages carry a data URL
// (data:image/png;base64,...). We fetch it as a blob and write it via the
// async ClipboardItem API. If that fails (some Chrome versions reject
// offscreen ClipboardItem writes), we fall back to a contenteditable
// <img> + execCommand('copy').

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'write-clipboard' && typeof msg.text === 'string') {
    writeText(msg.text).then(
      (r) => sendResponse(r),
      (e) => sendResponse({ ok: false, method: '', error: String(e) })
    );
    return true; // keep channel open for async response
  }

  if (msg.type === 'write-clipboard-image' && typeof msg.dataUrl === 'string') {
    writeImage(msg.dataUrl).then(
      (r) => sendResponse(r),
      (e) => sendResponse({ ok: false, method: '', error: String(e) })
    );
    return true;
  }

  // Not our message — let other listeners handle it.
  return false;
});

// ---------- TEXT ----------

async function writeText(text) {
  // Primary: async Clipboard API
  try {
    await navigator.clipboard.writeText(text);
    return { ok: true, method: 'navigator.clipboard', error: '' };
  } catch (navErr) {
    // Fallback: hidden textarea + execCommand('copy')
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) return { ok: true, method: 'execCommand', error: '' };
      return {
        ok: false, method: '',
        error: 'navigator.clipboard: ' + String(navErr) + ' | execCommand returned false'
      };
    } catch (execErr) {
      return {
        ok: false, method: '',
        error: 'navigator.clipboard: ' + String(navErr) + ' | execCommand threw: ' + String(execErr)
      };
    }
  }
}

// ---------- IMAGE ----------

async function writeImage(dataUrl) {
  // Convert data URL -> Blob
  const res = await fetch(dataUrl);
  const blob = await res.blob();

  // Primary: async ClipboardItem API
  if (navigator.clipboard && window.ClipboardItem) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return { ok: true, method: 'ClipboardItem', error: '' };
    } catch (ciErr) {
      console.warn('[crosspaste] ClipboardItem failed, trying execCommand fallback', ciErr);
    }
  }

  // Fallback: render <img> in a contenteditable div, select it, execCommand('copy')
  try {
    const img = document.createElement('img');
    img.src = dataUrl;

    const box = document.createElement('div');
    box.contentEditable = 'true';
    box.style.position = 'fixed';
    box.style.top = '0';
    box.style.left = '0';
    box.style.width = 'auto';
    box.style.height = 'auto';
    box.style.opacity = '1'; // must be visible for execCommand copy to work
    box.style.zIndex = '-1';
    box.appendChild(img);
    document.body.appendChild(box);

    // Wait for the image to load before selecting
    await new Promise((resolve) => {
      if (img.complete) resolve();
      else img.onload = () => resolve();
    });

    const range = document.createRange();
    range.selectNode(img);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    const ok = document.execCommand('copy');
    sel.removeAllRanges();
    document.body.removeChild(box);

    if (ok) return { ok: true, method: 'execCommand(image)', error: '' };
    return { ok: false, method: '', error: 'ClipboardItem failed + execCommand(image) returned false' };
  } catch (execErr) {
    return { ok: false, method: '', error: 'image copy failed: ' + String(execErr) };
  }
}

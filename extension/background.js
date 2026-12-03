// background.js — MV3 service worker

const RELAY = "wss://crosspaste-relay.onrender.com";
let ws = null;
let roomCode = null;

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(["room"], (r) => {
    if (r.room) { roomCode = r.room; connect(); }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "set-room") {
    roomCode = msg.code;
    chrome.storage.local.set({ room: roomCode });
    connect();
    sendResponse({ ok: true });
  }
  if (msg?.type === "get-room") {
    sendResponse({ room: roomCode });
  }
  return true;
});

async function ensureOffscreen() {
  const existing = await chrome.offscreen.hasDocument?.();
  if (!existing) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["CLIPBOARD"],
      justification: "CrossPaste clipboard write"
    });
  }
}

function connect() {
  if (ws) { try { ws.close(); } catch {} }
  if (!roomCode) return;
  ws = new WebSocket(`${RELAY}/?room=${roomCode}`);

  ws.onmessage = async (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type !== "clip-encrypted") return;

    const keyB64 = await new Promise(r =>
      chrome.storage.local.get(["sharedKey"], x => r(x.sharedKey)));
    if (!keyB64) return;
    const keyBytes = Uint8Array.from(atob(keyB64), c => c.charCodeAt(0));
    const ctBytes = Uint8Array.from(atob(m.ciphertext), c => c.charCodeAt(0));
    const nonceBytes = Uint8Array.from(atob(m.nonce), c => c.charCodeAt(0));
    const plain = await aesGcmDecrypt(keyBytes, nonceBytes, ctBytes);
    if (!plain) return;

    await ensureOffscreen();

    if (m.kind === "image") {
      let bin = "";
      for (let i = 0; i < plain.length; i++) bin += String.fromCharCode(plain[i]);
      const dataUrl = "data:image/png;base64," + btoa(bin);
      chrome.runtime.sendMessage({ type: "write-clipboard-image", dataUrl });
      console.log("[crosspaste] image received bytes=" + plain.length);
    } else {
      const text = new TextDecoder().decode(plain);
      chrome.runtime.sendMessage({ type: "write-clipboard", text });
    }
  };

  ws.onclose = () => setTimeout(connect, 3000);
}

async function aesGcmDecrypt(key, nonce, ct) {
  try {
    const cryptoKey = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
    const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, cryptoKey, ct);
    return new Uint8Array(buf);
  } catch (e) { console.warn("[crosspaste] decrypt failed", e); return null; }
}

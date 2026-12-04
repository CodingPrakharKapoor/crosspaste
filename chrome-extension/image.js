// image.js — image upload + encrypt + send to phone via the background SW.
//
// Flow:
//   1. User picks / drops an image file.
//   2. We load it into a <canvas>, downscale until ≤ 2 MB as PNG.
//   3. We encrypt the PNG bytes with AES-GCM (using the activeKey from
//      chrome.storage.local, same key the text path uses).
//   4. We send { type: 'send-image', mime, w, h, nonceB64, ciphertextB64 }
//      to the background SW, which forwards it as a clip-encrypted envelope
//      over the WebSocket to the phone.

const dropZone   = document.getElementById('dropZone');
const fileInput  = document.getElementById('fileInput');
const preview    = document.getElementById('preview');
const sendBtn    = document.getElementById('sendBtn');
const cancelBtn  = document.getElementById('cancelBtn');
const statusDiv  = document.getElementById('status');

let currentDataUrl = null;
let currentPngBytes = null;   // Uint8Array
let currentDims = { w: 0, h: 0 };

// ---------- File picking ----------

dropZone.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) handleFile(f);
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag');
  const f = e.dataTransfer.files[0];
  if (f && f.type.startsWith('image/')) handleFile(f);
});

cancelBtn.addEventListener('click', () => window.close());

// ---------- Image processing ----------

async function handleFile(file) {
  showStatus('Loading image…', '');
  try {
    const dataUrl = await fileToDataUrl(file);
    const img = await loadImage(dataUrl);
    currentDims = { w: img.naturalWidth, h: img.naturalHeight };

    // Downscale to ≤ 2 MB PNG
    currentPngBytes = await downscaleToPng(img, 2_000_000);
    currentDataUrl = 'data:image/png;base64,' + base64FromBytes(currentPngBytes);

    preview.src = currentDataUrl;
    preview.style.display = 'block';
    sendBtn.disabled = false;
    showStatus(
      'Ready: ' + currentDims.w + '×' + currentDims.h +
      'px, ' + (currentPngBytes.length / 1024).toFixed(0) + ' KB PNG',
      'ok'
    );
  } catch (e) {
    showStatus('Failed to load image: ' + String(e), 'err');
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image decode failed'));
    img.src = src;
  });
}

// Draw the image to a canvas at progressively smaller scales until the PNG
// output is ≤ maxBytes. Returns a Uint8Array of PNG bytes.
async function downscaleToPng(img, maxBytes) {
  let scale = 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const buf = new Uint8Array(await blob.arrayBuffer());
    if (buf.length <= maxBytes || scale <= 0.125) {
      // Update dims to the actual scaled size
      currentDims = { w, h };
      return buf;
    }
    scale *= 0.7; // shrink 30% each pass
  }
  throw new Error('could not fit image in ' + maxBytes + ' bytes');
}

// ---------- Encryption ----------

async function getKey() {
  const { activeKeyB64 } = await chrome.storage.local.get('activeKeyB64');
  if (!activeKeyB64) throw new Error('not paired — no encryption key');
  const raw = base64ToBytes(activeKeyB64);
  return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
}

async function encryptBytes(key, bytes) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    key,
    bytes
  );
  return {
    nonceB64: base64FromBytes(nonce),
    ciphertextB64: base64FromBytes(new Uint8Array(ct))
  };
}

// ---------- Send ----------

sendBtn.addEventListener('click', async () => {
  if (!currentPngBytes) return;
  sendBtn.disabled = true;
  showStatus('Encrypting…', '');

  try {
    const key = await getKey();
    const { nonceB64, ciphertextB64 } = await encryptBytes(key, currentPngBytes);

    const resp = await chrome.runtime.sendMessage({
      type: 'send-image',
      mime: 'image/png',
      w: currentDims.w,
      h: currentDims.h,
      nonceB64,
      ciphertextB64
    });

    if (resp && resp.ok) {
      showStatus('✓ Sent! Paste on your phone in any image-aware app.', 'ok');
    } else {
      throw new Error((resp && resp.error) || 'background SW did not confirm send');
    }
  } catch (e) {
    showStatus('Send failed: ' + String(e), 'err');
    sendBtn.disabled = false;
  }
});

// ---------- Helpers ----------

function showStatus(text, cls) {
  statusDiv.textContent = text;
  statusDiv.className = 'status ' + (cls || '');
  statusDiv.style.display = 'block';
}

function base64FromBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

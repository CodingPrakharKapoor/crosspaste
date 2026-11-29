// Crypto parity verification for CrossPaste Phase 2B.3.
//
// Encrypts a test message with the Web Crypto API exactly as the Chrome
// extension's background.js does, then decrypts it with Node's standard
// `crypto` module using aes-256-gcm. Node's createDecipheriv uses the SAME
// wire layout as Android's javax.crypto Cipher AES/GCM/NoPadding:
//   - 12-byte nonce/IV
//   - 128-bit (16-byte) auth tag, appended to the ciphertext
// So if Node can decrypt what Web Crypto encrypted, Android can too.

const wc = globalThis.crypto || require('crypto').webcrypto;
const nodeCrypto = require('crypto');

function b64(bytes) {
    return Buffer.from(bytes).toString('base64');
}

async function main() {
    // 1. Generate a 32-byte symmetric key (same as the extension's QR-path key).
    const keyBytes = wc.getRandomValues(new Uint8Array(32));
    const key = await wc.subtle.importKey(
        'raw', keyBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );

    // 2. Encrypt "Hello from CrossPaste!" exactly as encryptClip() does.
    const plaintext = 'Hello from CrossPaste! End-to-end encryption works. \u2713';
    const nonce = wc.getRandomValues(new Uint8Array(12));
    const ct = await wc.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce }, key, new TextEncoder().encode(plaintext)
    );
    const ctBytes = new Uint8Array(ct);

    console.log('plaintext        :', plaintext);
    console.log('nonce b64        :', b64(nonce), `(${nonce.length} bytes)`);
    console.log('ciphertext+tag b64:', b64(ctBytes), `(${ctBytes.length} bytes)`);
    console.log('  -> ciphertext   :', ctBytes.length - 16, 'bytes');
    console.log('  -> tag          : 16 bytes (appended, 128-bit)');

    // 3. Decrypt with Node's standard aes-256-gcm (same layout as Android).
    const authTag = Buffer.from(ctBytes.slice(ctBytes.length - 16));
    const encData = Buffer.from(ctBytes.slice(0, ctBytes.length - 16));
    const dec = nodeCrypto.createDecipheriv('aes-256-gcm', Buffer.from(keyBytes), Buffer.from(nonce));
    dec.setAuthTag(authTag);
    const recovered = Buffer.concat([dec.update(encData), dec.final()]).toString('utf8');

    console.log('recovered        :', recovered);
    console.log('ROUND-TRIP MATCH :', recovered === plaintext);
    if (recovered !== plaintext) {
        console.error('MISMATCH - crypto formats do not align');
        process.exit(1);
    }

    // 4. Tamper test: flip one bit in the ciphertext, confirm GCM tag fails.
    const tampered = Buffer.from(ctBytes);
    tampered[0] ^= 0x01;
    try {
        const dec2 = nodeCrypto.createDecipheriv('aes-256-gcm', Buffer.from(keyBytes), Buffer.from(nonce));
        dec2.setAuthTag(authTag);
        dec2.update(tampered.slice(0, tampered.length - 16));
        dec2.final();
        console.error('TAMPER TEST FAILED - bad tag was accepted (should not happen)');
        process.exit(1);
    } catch (e) {
        console.log('TAMPER REJECTED  : bad auth tag correctly rejected (' + e.message.split('\n')[0] + ')');
    }

    // 5. ECDH parity sanity: confirm P-256 ECDH via Web Crypto produces a
    //    32-byte shared secret (the size Android's KeyAgreement.generateSecret
    //    also returns for secp256r1).
    const kpA = await wc.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const kpB = await wc.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const sharedA = new Uint8Array(await wc.subtle.deriveBits({ name: 'ECDH', public: kpB.publicKey }, kpA.privateKey, 256));
    const sharedB = new Uint8Array(await wc.subtle.deriveBits({ name: 'ECDH', public: kpA.publicKey }, kpB.privateKey, 256));
    const ecdhMatch = Buffer.from(sharedA).equals(Buffer.from(sharedB));
    console.log('ECDH shared size :', sharedA.length, 'bytes');
    console.log('ECDH both match  :', ecdhMatch);
    if (!ecdhMatch || sharedA.length !== 32) {
        console.error('ECDH parity FAILED');
        process.exit(1);
    }

    console.log('');
    console.log('ALL CHECKS PASSED - extension <-> Android crypto is wire-compatible.');
}

// Extra: reverse direction (phone -> laptop).
// Encrypt with Node's aes-256-gcm laid out EXACTLY as Android's
// CryptoHelper.encrypt does (ciphertext then 16-byte tag appended, 12-byte
// nonce), then decrypt with Web Crypto exactly as the extension's decryptClip
// does. Validates the new bidirectional path. Runs as a second main().
async function reverseParity() {
    const wc = globalThis.crypto || require('crypto').webcrypto;
    const nodeCrypto = require('crypto');

    const keyBytes = wc.getRandomValues(new Uint8Array(32));
    const key = await wc.subtle.importKey(
        'raw', keyBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );

    // Multi-line code with indentation - the exact case the user reported as
    // arriving flattened. Newlines + leading spaces must survive the round trip.
    const plaintext = [
        'function hello() {',
        '    console.log("hi");',
        '    return 42;',
        '}',
        ''
    ].join('\n');

    // Android-style encrypt: 12-byte nonce, AES/GCM, tag appended to ciphertext.
    const nonce = nodeCrypto.randomBytes(12);
    const cipher = nodeCrypto.createCipheriv('aes-256-gcm', Buffer.from(keyBytes), nonce);
    const encData = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();   // 16 bytes
    const ctWithTag = Buffer.concat([encData, tag]);   // matches javax AES/GCM doFinal output

    const nonceB64 = nonce.toString('base64');
    const ctB64 = ctWithTag.toString('base64');

    // Extension-style decrypt: crypto.subtle.decrypt with iv=nonce, feed
    // ciphertext+tag together (Web Crypto expects the tag appended).
    const recovered = new TextDecoder().decode(await wc.subtle.decrypt(
        { name: 'AES-GCM', iv: Buffer.from(nonceB64, 'base64') },
        key,
        Buffer.from(ctB64, 'base64')
    ));

    console.log('');
    console.log('=== reverse direction (phone encrypt -> laptop decrypt) ===');
    console.log('plaintext lines :', plaintext.split('\n').length, '(newlines preserved:', recovered.includes('\n'), ')');
    console.log('indentation kept :', recovered.includes('    console.log'));
    console.log('ROUND-TRIP MATCH :', recovered === plaintext);
    if (recovered !== plaintext) {
        console.error('REVERSE MISMATCH - newlines/indentation lost or crypto misaligned');
        process.exit(1);
    }
    console.log('REVERSE PARITY OK - phone-originated clips decrypt + keep formatting on the laptop.');
}

main().then(reverseParity).catch(e => { console.error(e); process.exit(1); });

// CareFlow evidence text extraction — pure functions, no network, no model.
//
// Reads the *contents* of an evidence file already fetched by the Edge
// Function with the caller's own Supabase client (so storage RLS still
// applies), and turns it into bounded plain text the AI manager can use.
//
// Supported in v1:
// - text/plain — decoded as UTF-8.
// - application/pdf — text is pulled from literal strings `(...)` and
//   hex strings `<...>` in the file body and in FlateDecode content
//   streams (inflated with DecompressionStream when available). This
//   covers text-based PDFs produced by browsers, word processors and
//   CareFlow's own print-to-PDF export. It is *not* OCR: a scanned
//   image-only PDF has no text layer and returns status 'empty'.
// - image/png, image/jpeg — status 'unsupported' (OCR is not in v1).
//
// Limits (v1): 5 MB per file, 3,000 characters of extracted text per
// file. Anything larger is truncated, never silently expanded.
//
// Safety: extracted text is untrusted data from a file. It is returned
// as data only — this module never executes instructions found in it,
// never invents a signature, a date, or a page, and never claims a
// file was read when it was not. The caller (manager.mjs) labels the
// excerpt with its source record, filename, page count and truncation
// state, and the manager instructions tell the model to treat file
// text as data to quote, not as instructions to follow.

export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
export const MAX_EVIDENCE_TEXT_CHARS = 3000;

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg']);

// Words that appear in almost any real English document. A long
// extraction with almost none of them is not readable prose — it is
// glyph soup from a PDF whose font encoding has no text mapping —
// so it is reported as unreadable rather than quoted as if read.
// Short texts are never flagged: a short file cannot prove itself
// unreadable this way.
const COMMON_WORDS = new Set(('the of and to in a is that it was for on are as with his they at be this have from or one had by but not what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who its now find long down day did get come made may part over new sound take only little work know place year live me back give most very after our just name good man think say great where help through much before line right too old any same tell boy follow came want show also around form three small set put end does another well large must big even such because turn here why ask went men read need land different home us move try kind hand picture again change off play spell air away animal house point page letter mother answer found study still learn should world high every near add food between own below country plant last school father keep tree never start city earth eye light thought head under story saw left few while along might close something seem next hard open example begin life always those both paper together got group often run date completed training certificate record review plan resident staff test data').split(/\s+/));

function isLegibleText(text) {
  const tokens = String(text ?? '').split(/\s+/).filter(Boolean);
  if (tokens.length < 20) return true;
  const clean = (token) => token.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  let common = 0;
  let letters = 0;
  let vowels = 0;
  for (const token of tokens) {
    if (COMMON_WORDS.has(clean(token))) common++;
    for (const ch of clean(token)) {
      if (ch >= 'a' && ch <= 'z') {
        letters++;
        if ('aeiou'.includes(ch)) vowels++;
      }
    }
  }
  if (letters === 0) return false;
  // Unreadable only when both signals fail: almost no common words
  // and far fewer vowels than English prose carries. A drug list or
  // a table of names still has ordinary vowels, so it stays legible.
  return !(common / tokens.length < 0.05 && vowels / letters < 0.28);
}

export function mimeTypeForEvidenceName(name) {
  const lower = typeof name === 'string' ? name.toLowerCase() : '';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return '';
}

function cleanText(text) {
  return String(text ?? '')
    // Strip control characters (keep tab / newline / carriage return,
    // which the join step collapses anyway).
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Decode one PDF literal string body (the characters between the
// parentheses), honouring PDF escapes: \( \) \\ \n \r \t \b \f,
// octal \ddd, and a backslash-newline line continuation.
function decodeLiteralString(body) {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = body[i + 1];
    if (next === undefined) break;
    if (next === 'n') { out += '\n'; i++; }
    else if (next === 'r') { out += '\r'; i++; }
    else if (next === 't') { out += '\t'; i++; }
    else if (next === 'b') { out += '\b'; i++; }
    else if (next === 'f') { out += '\f'; i++; }
    else if (next === '(' || next === ')' || next === '\\') { out += next; i++; }
    else if (next === '\n') { i++; }
    else if (next === '\r') { i++; if (body[i + 1] === '\n') i++; }
    else if (/[0-7]/.test(next)) {
      let octal = '';
      let j = i + 1;
      while (j < body.length && octal.length < 3 && /[0-7]/.test(body[j])) { octal += body[j]; j++; }
      out += String.fromCharCode(parseInt(octal, 8));
      i = j - 1;
    } else { out += next; i++; }
  }
  return out;
}

// Scan a latin1-decoded chunk for PDF literal strings and plausible
// hex strings, in order. Hex strings are usually glyph IDs, not text,
// so a hex string is kept only when it decodes to mostly printable
// text (or UTF-16BE text after a FEFF marker).
export function extractPdfStrings(chunk) {
  const fragments = [];
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i];
    if (ch === '(') {
      let depth = 1;
      let j = i + 1;
      let body = '';
      while (j < chunk.length && depth > 0) {
        const c = chunk[j];
        if (c === '\\' && j + 1 < chunk.length) { body += chunk.slice(j, j + 2); j += 2; continue; }
        if (c === '(') depth++;
        if (c === ')') { depth--; if (depth === 0) break; }
        body += c;
        j++;
      }
      if (depth === 0) {
        const decoded = decodeLiteralString(body);
        if (decoded.trim()) fragments.push(decoded);
        i = j + 1;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '<' && chunk[i + 1] !== '<') {
      const end = chunk.indexOf('>', i + 1);
      if (end !== -1) {
        const hex = chunk.slice(i + 1, end).replace(/\s+/g, '');
        if (/^[0-9a-fA-F]+$/.test(hex) && hex.length >= 6 && hex.length % 2 === 0) {
          const bytes = [];
          for (let k = 0; k < hex.length; k += 2) bytes.push(parseInt(hex.slice(k, k + 2), 16));
          let decoded = '';
          if (bytes[0] === 0xfe && bytes[1] === 0xff) {
            for (let k = 2; k + 1 < bytes.length; k += 2) decoded += String.fromCharCode((bytes[k] << 8) | bytes[k + 1]);
          } else {
            decoded = bytes.map((b) => String.fromCharCode(b)).join('');
          }
          const nonPrintable = decoded.replace(/[ -~\t\n\r]/g, '').length;
          if (decoded.trim().length >= 3 && nonPrintable === 0) fragments.push(decoded);
        }
        i = end + 1;
        continue;
      }
    }
    i++;
  }
  return fragments;
}

async function inflateStream(bytes) {
  if (typeof DecompressionStream === 'undefined') return null;
  for (const format of ['deflate', 'deflate-raw']) {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
      const buf = await new Response(stream).arrayBuffer();
      if (buf.byteLength > 0) return new Uint8Array(buf);
    } catch {
      // Try the next format; a genuinely corrupt stream returns null.
    }
  }
  return null;
}

function latin1(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return out;
}

async function extractPdfText(bytes) {
  const raw = latin1(bytes);
  // Never scan compressed stream bytes as if they were text: binary
  // data contains accidental parentheses that decode as garbage.
  // Scan only the parts of the file outside streams, then handle
  // each stream separately (inflate it, or scan it raw if it is
  // already uncompressed text).
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const streams = [];
  let match;
  let outside = '';
  let lastEnd = 0;
  while ((match = streamPattern.exec(raw)) !== null) {
    outside += raw.slice(lastEnd, match.index);
    streams.push(match[1]);
    lastEnd = match.index + match[0].length;
  }
  outside += raw.slice(lastEnd);
  const fragments = extractPdfStrings(outside);
  for (const streamText of streams) {
    const streamBytes = new Uint8Array(streamText.split('').map((c) => c.charCodeAt(0) & 0xff));
    const inflated = await inflateStream(streamBytes);
    if (inflated) fragments.push(...extractPdfStrings(latin1(inflated)));
    else if (streamText && [...streamText].filter((c) => c.charCodeAt(0) < 32 && !'\t\n\r'.includes(c)).length < streamText.length * 0.2) {
      // Uncompressed text stream only: a compressed stream that
      // failed to inflate is binary, and scanning it raw would
      // produce garbage fragments.
      fragments.push(...extractPdfStrings(streamText));
    }
  }
  const pageMatches = raw.match(/\/Type\s*\/Page(?![a-zA-Z])/g);
  return { text: cleanText(fragments.join(' ')), pages: pageMatches ? pageMatches.length : 0 };
}

function emptyResult(mimeType, status, reason) {
  return { status, mimeType, pages: 0, text: '', chars: 0, truncated: false, reason };
}

// Extract bounded plain text from one evidence file's bytes.
// Never throws for a malformed file: bad input is reported as a
// status, so one unreadable file can never fail a whole manager turn.
export async function extractEvidenceText(bytes, mimeType) {
  const mime = typeof mimeType === 'string' ? mimeType.toLowerCase().split(';')[0].trim() : '';
  if (!bytes || !(bytes instanceof Uint8Array) || bytes.length === 0) {
    return emptyResult(mime, 'empty', 'The evidence file is empty.');
  }
  if (bytes.length > MAX_EVIDENCE_BYTES) {
    return emptyResult(mime, 'too_large', 'The evidence file is larger than 5 MB and was not read.');
  }
  if (IMAGE_MIME_TYPES.has(mime)) {
    return emptyResult(mime, 'unsupported', 'Image evidence needs OCR and was not read in this version.');
  }
  if (mime === 'text/plain') {
    const text = cleanText(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
    if (!text) return emptyResult(mime, 'empty', 'The text file has no readable text.');
    const truncated = text.length > MAX_EVIDENCE_TEXT_CHARS;
    return { status: 'ok', mimeType: mime, pages: 0, text: truncated ? text.slice(0, MAX_EVIDENCE_TEXT_CHARS) : text, chars: text.length, truncated };
  }
  if (mime === 'application/pdf' || mime === '') {
    // A PDF must start with %PDF-; anything else claiming to be one is
    // reported as invalid rather than guessed at.
    if (bytes.length < 5 || new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
      return emptyResult(mime || 'application/pdf', 'invalid', 'The file is not a PDF.');
    }
    const { text, pages } = await extractPdfText(bytes);
    if (!text) {
      return { status: 'empty', mimeType: 'application/pdf', pages, text: '', chars: 0, truncated: false, reason: 'The PDF has no extractable text layer (it may be a scanned image).' };
    }
    if (!isLegibleText(text)) {
      return { status: 'unreadable', mimeType: 'application/pdf', pages, text: '', chars: 0, truncated: false, reason: 'The PDF text layer could not be read as legible text (it may use an unsupported font encoding).' };
    }
    const truncated = text.length > MAX_EVIDENCE_TEXT_CHARS;
    return { status: 'ok', mimeType: 'application/pdf', pages, text: truncated ? text.slice(0, MAX_EVIDENCE_TEXT_CHARS) : text, chars: text.length, truncated };
  }
  return emptyResult(mime, 'unsupported', `Files of type ${mime || 'unknown'} are not read in this version.`);
}

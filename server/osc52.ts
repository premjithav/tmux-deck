// Strips OSC 52 clipboard read queries (\x1b]52;<selection>;?\x07 or \x1b]52;<selection>;?\x1b\\)
// while preserving OSC 52 clipboard write sequences (\x1b]52;<selection>;<base64>\x07).
const OSC52_READ_REGEX = /\x1b\]52;[A-Za-z0-9]*;\?(?:\x07|\x1b\\)/g;

export function stripOsc52ReadQueries(chunk: Buffer): Buffer {
  const text = chunk.toString('utf8');
  if (!text.includes('\x1b]52;')) {
    return chunk;
  }
  const cleaned = text.replace(OSC52_READ_REGEX, '');
  if (cleaned.length === text.length) {
    return chunk;
  }
  return Buffer.from(cleaned, 'utf8');
}

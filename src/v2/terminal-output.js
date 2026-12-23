import { StringDecoder } from 'node:string_decoder';

const limit = 64 * 1024;
const marker = '\n[Output truncated — middle omitted]\n';

// Stream normally up to the display limit. On overflow keep the beginning
// and a rolling tail. Neither the native job cursor nor the model is affected.
export class TerminalOutput {
  #chunks = [];
  #size = 0;
  #head;
  #tail;
  #next = 0;

  get truncated() { return !!this.#tail; }
  get size() { return this.#size; }

  append(bytes) {
    if (!bytes.length) return;
    this.#size += bytes.length;
    if (!this.#tail) {
      if (this.#size <= limit) {
        this.#chunks.push(bytes);
        return;
      }
      // StringDecoder holds back any partial character at the cut.
      const first = Buffer.concat([...this.#chunks, bytes], limit / 2);
      this.#head = Buffer.from(new StringDecoder('utf8').write(first) + marker);
      this.#tail = Buffer.alloc(limit - this.#head.length);
      for (const chunk of this.#chunks) this.#roll(chunk);
      this.#chunks = [];
    }
    this.#roll(bytes);
  }

  #roll(bytes) {
    const capacity = this.#tail.length;
    if (bytes.length >= capacity) {
      bytes.copy(this.#tail, 0, bytes.length - capacity);
      this.#next = 0;
      return;
    }
    const copied = bytes.copy(this.#tail, this.#next);
    if (copied < bytes.length) bytes.copy(this.#tail, 0, copied);
    this.#next = (this.#next + bytes.length) % capacity;
  }

  bytes() {
    if (!this.#tail) return Buffer.concat(this.#chunks, this.#size);
    const tail = Buffer.concat([this.#tail.subarray(this.#next), this.#tail.subarray(0, this.#next)]);
    let start = 0;
    while ((tail[start] & 0xc0) === 0x80) start++;
    return Buffer.concat([this.#head, tail.subarray(start)]);
  }
}

export function boundedOutput(text) {
  if (Buffer.byteLength(text) <= limit) return text;
  const output = new TerminalOutput();
  output.append(Buffer.from(text));
  return output.bytes().toString();
}

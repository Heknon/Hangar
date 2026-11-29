/**
 * The last `capacity` bytes of a stream, addressed by absolute offset: a shell's output, kept while no client
 * is attached so a reconnect gets what it missed.
 */
export class Ring {
  readonly capacity: number;
  #buffer: Uint8Array;
  /** Total bytes ever written: the offset one past the newest byte. */
  #end = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.#buffer = new Uint8Array(capacity);
  }

  get end(): number {
    return this.#end;
  }

  /** The oldest offset still held. */
  get start(): number {
    return Math.max(0, this.#end - this.capacity);
  }

  write(data: Uint8Array): void {
    const bytes = data.length > this.capacity ? data.subarray(data.length - this.capacity) : data;
    this.#end += data.length - bytes.length;
    let at = this.#end % this.capacity;
    const first = Math.min(bytes.length, this.capacity - at);
    this.#buffer.set(bytes.subarray(0, first), at);
    if (first < bytes.length) this.#buffer.set(bytes.subarray(first), 0);
    this.#end += bytes.length;
    at = 0;
  }

  /** The bytes from `offset` (clamped to what is held) to the end, at most `max`. */
  read(offset: number, max = this.capacity): { offset: number; data: Uint8Array } {
    const from = Math.min(Math.max(offset, this.start), this.#end);
    const length = Math.min(this.#end - from, max);
    const out = new Uint8Array(length);
    const at = from % this.capacity;
    const first = Math.min(length, this.capacity - at);
    out.set(this.#buffer.subarray(at, at + first), 0);
    if (first < length) out.set(this.#buffer.subarray(0, length - first), first);
    return { offset: from, data: out };
  }
}

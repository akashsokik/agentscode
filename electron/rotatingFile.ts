import fs from 'node:fs';
import path from 'node:path';

/** A log file that starts over (the old one kept as <name>.1) once it would pass `maxBytes`. */
export class RotatingFile {
  private size: number | null = null;
  readonly file: string;
  private readonly maxBytes: number;

  constructor(file: string, maxBytes: number) {
    this.file = file;
    this.maxBytes = maxBytes;
  }

  append(text: string): void {
    if (this.size === null) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      try { this.size = fs.statSync(this.file).size; } catch { this.size = 0; }
    }
    const bytes = Buffer.byteLength(text);
    if (this.size > 0 && this.size + bytes > this.maxBytes) {
      const ext = path.extname(this.file);
      fs.renameSync(this.file, `${this.file.slice(0, this.file.length - ext.length)}.1${ext}`);
      this.size = 0;
    }
    fs.appendFileSync(this.file, text);
    this.size += bytes;
  }
}

const { Readable } = require('stream');

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

/** Endless Opus silence. objectMode keeps each 3-byte frame a separate packet. */
class SilenceStream extends Readable {
  constructor() {
    super({ objectMode: true });
  }

  _read() {
    this.push(SILENCE_FRAME);
  }
}

module.exports = { SilenceStream };

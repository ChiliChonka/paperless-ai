// services/loggerService.js
// Structured console logger that writes to stdout/stderr only.
//
// In a Kubernetes cluster, log aggregation is handled by the infrastructure
// (e.g., Fluentd → Elasticsearch, Loki, CloudWatch). Writing to local files
// would mean each pod has its own isolated log which cannot be aggregated
// without a shared volume or sidecar. Stdout is the correct pattern.
//
// The Logger class retains the same constructor signature as before so that
// existing call-sites in server.js do not need to change.

class Logger {
  constructor(options = {}) {
    this.timestamp = options.timestamp !== false;
    this.format    = options.format || 'txt';
    // logFile / logDir are accepted but ignored – output always goes to stdout.

    this._override();
  }

  _ts() {
    return new Date().toISOString();
  }

  _write(level, args) {
    const prefix = this.timestamp
      ? `[${this._ts()}] [${level.toUpperCase()}]`
      : `[${level.toUpperCase()}]`;
    const msg  = args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
    const line = `${prefix} ${msg}`;

    if (level === 'error') {
      process.stderr.write(line + '\n');
    } else {
      process.stdout.write(line + '\n');
    }
  }

  _override() {
    const self = this;

    // Preserve originals so we do not recurse infinitely.
    this._orig = {
      log:   console.log.bind(console),
      error: console.error.bind(console),
      warn:  console.warn.bind(console),
      info:  console.info.bind(console),
      debug: console.debug.bind(console),
    };

    console.log   = (...a) => { self._orig.log(...a);   self._write('info',  a); };
    console.error = (...a) => { self._orig.error(...a); self._write('error', a); };
    console.warn  = (...a) => { self._orig.warn(...a);  self._write('warn',  a); };
    console.info  = (...a) => { self._orig.info(...a);  self._write('info',  a); };
    console.debug = (...a) => { self._orig.debug(...a); self._write('debug', a); };
  }

  restore() {
    if (this._orig) {
      Object.assign(console, this._orig);
    }
  }

  // Stub – no HTML file to close.
  closeHtmlFile() {}
}

module.exports = Logger;

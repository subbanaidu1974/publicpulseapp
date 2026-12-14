// Where a binary log stops being wanted (S-273): reads one binary log file of MySQL 8.4 and prints the position of the first transaction that
// was committed at or after a moment (never a place inside a transaction), so that mysql/pitr.sh can tell MySQL's replication applier to stop there. MySQL cannot stop at a time by
// itself, and mysqlbinlog is in neither image used here. Nothing but Node is needed, so it runs in the app image:
//   node binlog-cut.mjs <until: ISO time with zone, or "latest"> < binlog.000007
// Output, one line: "cut <position> <last wanted commit> <written>" or "end <size> <last commit> <written>". <written> is the time of the last
// event read, which says how far the file reaches. "-" when there is none.
// A file that is cut short or is not a binary log is an error: replaying part of one would silently lose changes.

/* global process, console, Buffer */
const MAGIC = 0xfe, BIN = "bin";
const GTID = 33, ANONYMOUS_GTID = 34, TAGGED_GTID = 42, HEADER = 19;
// in the body of a (not tagged) GTID event: flags 1, source id 16, number 8, type code 1, last committed 8, sequence number 8, then this
const COMMIT_TIME_AT = 42;

/** @param {Buffer} log @param {number} untilMs  the first moment NOT wanted, in ms since 1970 (Infinity: everything) */
export function cutBinlog(log, untilMs) {
  if (log.length < 4 || log[0] !== MAGIC || log.toString("latin1", 1, 4) !== BIN) throw new Error("not a MySQL binary log");
  let at = 4, last = null, written = null;
  while (at < log.length) {
    if (at + HEADER > log.length) throw new Error(`the binary log is cut short at position ${at}`);
    const type = log[at + 4], size = log.readUInt32LE(at + 9);
    if (size < HEADER || at + size > log.length) throw new Error(`the binary log is cut short at position ${at}`);
    if (type === TAGGED_GTID) throw new Error("tagged GTIDs are not supported: the commit time cannot be read");
    if (type === GTID || type === ANONYMOUS_GTID) {
      // microseconds, 7 bytes; the top bit only says that a second time follows
      const t = at + HEADER + COMMIT_TIME_AT;
      const micros = size >= HEADER + COMMIT_TIME_AT + 7 ? log.readUIntLE(t, 6) + (log[t + 6] & 0x7f) * 2 ** 48 : 0;
      const committed = micros ? micros / 1000 : log.readUInt32LE(at) * 1000;
      if (committed >= untilMs) return { cut: true, position: at, last, written: committed };
      last = committed;
    }
    const stamp = log.readUInt32LE(at) * 1000;
    if (stamp) written = Math.max(written ?? 0, stamp);
    at += size;
  }
  return { cut: false, position: at, last, written };
}

export function parseUntil(text) {
  if (text === "latest") return Infinity;
  const t = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/.test(text) ? Date.parse(text.replace(" ", "T")) : NaN;
  if (Number.isNaN(t)) throw new Error('the moment is "latest" or a time with a zone, e.g. 2026-12-14T10:15:00Z');
  return t;
}

const iso = (ms) => (ms === null ? "-" : new Date(ms).toISOString());
export const report = (r) => `${r.cut ? "cut" : "end"} ${r.position} ${iso(r.last)} ${iso(r.written)}`;

// run as a program: "node binlog-cut.mjs <until>" or, inside a container without the file, "node -e <this text> <until>"
if (process.argv[1]?.endsWith("binlog-cut.mjs") || process.env.PP_BINLOG_CUT === "1") {
  const until = process.argv[process.argv.length - 1];
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => {
    try { console.log(report(cutBinlog(Buffer.concat(chunks), parseUntil(until)))); }
    catch (e) { console.error(`binlog-cut: ${e.message}`); process.exitCode = 1; }
  });
}
